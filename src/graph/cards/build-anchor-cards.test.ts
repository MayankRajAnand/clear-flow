// build-anchor-cards.test.ts verifies card resolution, explanation bullets, and data-file promotion.

import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../flow-types.ts';
import { buildCards } from './build-anchor-cards.ts';

describe('buildCards', () => {
  const codePath = '/work/src/App.ts';
  const symbols = [
    { name: 'App', start: 1, end: 50, symbolKind: 'class' },
    { name: 'App.render', start: 10, end: 20, symbolKind: 'method' },
    { name: 'Other.render', start: 30, end: 40, symbolKind: 'method' },
    { name: 'IApplet', start: 60, end: 66, symbolKind: 'interface' },
  ] as const;

  function workspace() {
    return {
      repoOf: (path: string) => path.startsWith('/work/') ? { repo: 'work', rel: path.slice(6) } : undefined,
      exists: vi.fn((path: string) => [codePath, '/work/config.json', '/work/README.md'].includes(path)),
      symbols: vi.fn((path: string) => path === codePath ? [...symbols] : undefined),
    } satisfies Env;
  }

  function build(answer: string, env: Env = workspace(), intel?: Parameters<typeof buildCards>[2]) {
    return buildCards({ prompt: 'How does it work?', cwd: '/work', answer }, env, intel);
  }

  it('merges phrase and direct citations and looks up each source file once', () => {
    const env = workspace();
    const model = build([
      '## Startup',
      '[IApplet contract](src/App.ts:1) defines the contract.',
      '[`IApplet`](src/../src/App.ts#L60) describes the applet.',
    ].join('\n\n'), env);

    expect(model.nodes).toHaveLength(1);
    expect(model.nodes[0]).toMatchObject({
      id: `${codePath}#60`, title: 'IApplet', status: 'resolved', symbolKind: 'interface', stage: 1,
      loc: { path: codePath, line: 60 }, endLine: 66,
      bullets: [
        { text: [{ kind: 'text', text: 'defines the contract.' }] },
        { text: [{ kind: 'text', text: 'describes the applet.' }] },
      ],
    });
    expect(env.exists).toHaveBeenCalledExactlyOnceWith(codePath);
    expect(env.symbols).toHaveBeenCalledExactlyOnceWith(codePath);
  });

  it('uses the target line for native citations and picks the innermost declaration', () => {
    const model = build([
      '[App.ts:15](src/App.ts#L15) paints the view.',
      '[App.render()](src/App.ts) handles UI output.',
      '[render](src/App.ts#L34) uses another implementation.',
      '[App.ts:1](src/App.ts#L1) declares the class.',
    ].join('\n\n'));

    expect(model.nodes.map(({ title, loc }) => [title, loc.line])).toEqual([
      ['App.render', 10], ['Other.render', 30], ['App', 1],
    ]);
    expect(model.nodes[0].bullets[0]).toMatchObject({
      text: [{ kind: 'text', text: 'paints the view.' }],
      site: { label: 'line 15 · App.ts:15', loc: { path: codePath, line: 15 } },
    });
  });

  it('avoids guessing an ambiguous name or treating a file-only link as a line-one symbol', () => {
    const model = build([
      '[render](src/App.ts) has two possible matches.',
      '[App.ts](src/App.ts) is the file overview.',
      '[App](src/App.ts#L1) names a declaration.',
    ].join('\n\n'));
    expect(model.nodes.map(({ title, status }) => [title, status])).toEqual([
      ['render', 'unresolved'], ['App.ts', 'site'], ['App', 'resolved'],
    ]);
    expect(new Set(model.nodes.map(({ id }) => id)).size).toBe(3);
  });

  it('keeps heading citations and distinct declarations that share a source line', () => {
    const env = {
      ...workspace(),
      symbols: () => [{ name: 'App', start: 1, end: 1 }, { name: 'createApp', start: 1, end: 1 }],
    };
    const model = build('## [App](src/App.ts)\n[createApp](src/App.ts) creates it.', env);
    expect(model.nodes.map(({ title, stage, status }) => [title, stage, status])).toEqual([
      ['App', 1, 'resolved'], ['createApp', 1, 'resolved'],
    ]);
    expect(new Set(model.nodes.map(({ id }) => id)).size).toBe(2);
  });

  it('keeps trusted missing code as unresolved and never looks up external or traversing citations', () => {
    const env = workspace();
    const model = build([
      '[outside](%2e%2e/private.ts). [web](https://example.com/test.ts).',
      '[missing](src/missing.ts:6) would have started the flow.',
    ].join('\n\n'), env);
    expect(model.nodes).toMatchObject([{ title: 'missing', status: 'unresolved', loc: { line: 6 } }]);
    expect(model.caption.flat().filter(({ kind }) => kind === 'link')).toEqual([
      { kind: 'link', text: 'outside', loc: undefined }, { kind: 'link', text: 'web', loc: undefined },
    ]);
    expect(env.exists).toHaveBeenCalledExactlyOnceWith('/work/src/missing.ts');
    expect(env.symbols).not.toHaveBeenCalled();
  });

  it('keeps docs-only turns as summaries with clickable data citations', () => {
    const env = workspace();
    const model = build('Start with [README](README.md). See [details](README.md#L9).', env);
    expect(model.nodes).toEqual([]);
    expect(model.notCode).toEqual([{ label: 'README', loc: { path: '/work/README.md', line: 1 } }]);
    expect(model.caption[1]).toContainEqual({ kind: 'link', text: 'details', loc: { path: '/work/README.md', line: 9 } });
    expect(env.symbols).not.toHaveBeenCalled();
  });

  it.each([
    ['[settings](config.json) → [App.render](src/App.ts)', ['settings', 'App.render']],
    ['[App.render](src/App.ts) uses [settings](config.json).', ['App.render', 'settings']],
    ['[App.render](src/App.ts) reads:\n- [settings](config.json)', ['App.render', 'settings']],
  ])('promotes connected data in citation order for %s', (answer, titles) => {
    const env = workspace();
    const model = build(`${answer}\n\nSeparately see [README](README.md).`, env);
    expect(model.nodes.map(({ title }) => title)).toEqual(titles);
    expect(model.nodes.find(({ title }) => title === 'settings')).toMatchObject({ symbolKind: 'data', status: 'resolved' });
    expect(model.notCode.map(({ label }) => label)).toEqual(['README']);
    expect(env.symbols).toHaveBeenCalledExactlyOnceWith(codePath);
  });

  it('requires a reference inside a cited declaration to promote separately cited data', () => {
    const answer = '[App.render](src/App.ts) paints the view.\n\nSee [settings](config.json) and [README](README.md).';
    const model = build(answer, workspace(), {
      references: (id) => [{ path: codePath, line: id === '/work/config.json#1' ? 15 : 30 }],
    });
    expect(model.nodes.map(({ title }) => title)).toEqual(['App.render', 'settings']);
    expect(model.notCode.map(({ label }) => label)).toEqual(['README']);
  });

  it('recognizes an arrow to a separately cited symbol while leaving unrelated data in the summary', () => {
    const model = build([
      '[App.render](src/App.ts) paints the view.',
      '[settings](config.json) → `App.render()`.',
      '[README](README.md) → [App.render](https://example.com).',
    ].join('\n\n'));
    expect(model.nodes.map(({ title }) => title)).toEqual(['App.render', 'settings']);
    expect(model.notCode.map(({ label }) => label)).toEqual(['README']);
  });

  it('drops short dangling leads, preserves bold and fences, and does not split inline code', () => {
    const model = build([
      '**[App.render](src/App.ts) calls** `api.init()`. [App.render](src/App.ts) during initialization:',
      '- Pass the options.',
      '[App.render](src/App.ts) has this example:',
      '```ts', 'render()', '```',
      '## Other', '- [README](README.md)',
    ].join('\n'));
    expect(model.nodes[0].bullets.map(({ text, code }) => ({ text, code }))).toEqual([
      { text: [{ kind: 'bold', text: 'calls' }, { kind: 'text', text: ' ' }, { kind: 'code', text: 'api.init()' }, { kind: 'text', text: '.' }], code: undefined },
      { text: [{ kind: 'text', text: 'Pass the options.' }], code: undefined },
      { text: [{ kind: 'text', text: 'has this example:' }], code: ['render()'] },
    ]);
    expect(model.notCode.map(({ label }) => label)).toEqual(['README']);
  });

  it('attaches multi-sentence prose to trailing Codex-style file citations and resolves vscode://file links', () => {
    const model = build([
      '1. **View readiness.** HomeView combines content state and notifies the host once ready. [App.ts (line 15)](vscode://file/work/src/App.ts:15), [App.ts (line 34)](/work/src/App.ts#L34).',
    ].join('\n'));
    expect(model.nodes.map(({ title, loc }) => [title, loc.line])).toEqual([
      ['App.render', 10],
      ['Other.render', 30],
    ]);
    expect(model.nodes[0].bullets[0]).toMatchObject({
      site: { label: 'line 15 · App.ts (line 15)', loc: { path: codePath, line: 15 } },
    });
    expect(model.nodes[0].bullets[0].text.map((t) => t.text).join('')).toContain('HomeView combines content state');
  });

  it('resolves file-level links using inline code symbol hints and connects bullets across bold numbered stages', () => {
    const model = build([
      '**1. Bootstrap**',
      '- [App.ts](src/App.ts) defines `IApplet` contract.',
      '- [App.ts](src/App.ts) renders via `App.render()`.',
    ].join('\n'));
    expect(model.nodes.map(({ title, status, loc }) => [title, status, loc.line])).toEqual([
      ['IApplet', 'resolved', 60],
      ['App.render', 'resolved', 10],
    ]);
  });
});
