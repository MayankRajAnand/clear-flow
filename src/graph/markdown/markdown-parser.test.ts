// markdown-parser.test.ts verifies answer segmentation, inline Markdown, and file citations.

import { describe, expect, it } from 'vitest';
import { inlines, mask, nestSessionAnswer, normalizeFsPath, parseTarget, segment, splitFlowArrows } from './markdown-parser.ts';

describe('splitFlowArrows', () => {
  it('splits flow arrows in prose and keeps operators and masked Markdown intact', () => {
    const { text } = mask('[left -> right](src/a->b.ts) with `a → b` and ptr->member ⇒ result');

    expect(splitFlowArrows(text)).toEqual([text]);
    expect(splitFlowArrows('A→B -> C').map((part) => part.trim())).toEqual(['A', 'B', 'C']);
  });
});

describe('segment', () => {
  it('splits prose, headings and lists and attaches fenced code to the preceding block', () => {
    const result = segment([
      'Intro.', '', '## 1. Load', 'Run these:', '- Read config', '  from disk', '+ Validate it',
      '', '```js', '  load()', '    .then(validate)', '```', '## C#', '1) Start',
    ].join('\r\n'));

    expect(result.stages).toEqual([
      { title: '', numbered: false }, { title: '1. Load', numbered: true }, { title: 'C#', numbered: false },
    ]);
    expect(result.blocks).toEqual([
      { stage: 0, kind: 'para', text: 'Intro.', code: [], introColon: false },
      { stage: 1, kind: 'para', text: 'Run these:', code: [], introColon: false },
      { stage: 1, kind: 'unordered', text: 'Read config from disk', code: [], introColon: true },
      { stage: 1, kind: 'unordered', text: 'Validate it', code: ['load()\n  .then(validate)'], introColon: true },
      { stage: 2, kind: 'ordered', text: 'Start', code: [], introColon: false },
    ]);
  });

  it.each([
    ['Startup', 'Recovery'],
    ['1. Load', '2. Start'],
    ['Q1 Load', 'Q2 Start'],
    ['How does it load?', 'When does it start?'],
  ])('keeps subheadings within the %s and %s stages', (first, second) => {
    const result = segment(`# ${first}\n### Inspect \`a*b\`\n- Read\n## ${second}\n#### Details\nStart.`);
    expect(result.stages.map(({ title }) => title)).toEqual(['', first, second]);
    expect(result.blocks.map(({ stage, text }) => [stage, text])).toEqual([
      [1, '**Inspect `a*b`**'], [1, 'Read'], [2, '**Details**'], [2, 'Start.'],
    ]);
  });

  it('uses deeper heading levels as stages when the answer starts its hierarchy at ###', () => {
    const result = segment('### Startup\nInit.\n### Recovery\n#### Retry logic\nRetry.');
    expect(result.stages.map(({ title }) => title)).toEqual(['', 'Startup', 'Recovery']);
    expect(result.blocks.map(({ stage, text }) => [stage, text])).toEqual([
      [1, 'Init.'], [2, '**Retry logic**'], [2, 'Retry.'],
    ]);
  });

  it('keeps a subheading inside a single top-level section', () => {
    const result = segment('## Recovery\n### Retry logic\nRetry.');
    expect(result.stages.map(({ title }) => title)).toEqual(['', 'Recovery']);
    expect(result.blocks.map(({ stage, text }) => [stage, text])).toEqual([
      [1, '**Retry logic**'], [1, 'Retry.'],
    ]);
  });

  it('ignores question-like lines inside fences and preserves shorter fences and quote markers in code', () => {
    const result = segment([
      'Example', '````md', '```', '## 1. Mock', '## 2. Mock', '> example', '````',
      '### Real stage', 'Text', '~~~', '## 3. Also mock',
    ].join('\n'));
    expect(result.stages.map(({ title }) => title)).toEqual(['', 'Real stage']);
    expect(result.blocks.map(({ code }) => code)).toEqual([
      ['```\n## 1. Mock\n## 2. Mock\n> example'], ['## 3. Also mock'],
    ]);
  });

  it('classifies table rows by their first column and skips headers and separators', () => {
    const result = segment('| Step | Action |\n| --- | --- |\n| 1 | Load |\n| | Optional |\n\n| Other |');
    expect(result.blocks.map(({ kind, text }) => [kind, text])).toEqual([
      ['ordered', '1 — Load'], ['unordered', 'Optional'],
    ]);
  });

  it('promotes standalone bold section headings into stages when no ATX headings are present', () => {
    const result = segment([
      'Intro overview.',
      '',
      '**1. Bootstrap**',
      '- [main.jsx](src/main.jsx) starts the app.',
      '',
      '**2. Message plane**',
      '- [bridge.js](src/bridge.js) sends messages.',
    ].join('\n'));
    expect(result.stages).toEqual([
      { title: '', numbered: false },
      { title: '1. Bootstrap', numbered: true },
      { title: '2. Message plane', numbered: true },
    ]);
    expect(result.blocks.map(({ stage, kind }) => [stage, kind])).toEqual([
      [0, 'para'],
      [1, 'unordered'],
      [2, 'unordered'],
    ]);
  });
});

describe('mask and inlines', () => {
  it('masks code before links and restores bold text, code, and indexed citations', () => {
    const masked = mask('**Calls** `` `[fake](ignored.ts)` `` then [\`run\`](src/run.ts:3).');
    expect(masked.text).toBe('**Calls** \u00010\u0001 then \u00020\u0002.');
    expect(masked.links).toEqual([{ label: 'run', target: 'src/run.ts:3' }]);
    expect(inlines(masked.text, masked, (i) => parseTarget(masked.links[i].target, '/work'))).toEqual([
      { kind: 'bold', text: 'Calls' }, { kind: 'text', text: ' ' },
      { kind: 'code', text: '`[fake](ignored.ts)`' }, { kind: 'text', text: ' then ' },
      { kind: 'link', text: 'run', loc: { path: '/work/src/run.ts', line: 3 } }, { kind: 'text', text: '.' },
    ]);
  });

  it('keeps parentheses, spaces, and literal backticks in citation targets', () => {
    const masked = mask('Unmatched [ before [route](src/(app)/page.ts#L4) [file](<src/my `draft`.ts:5> "Source")');
    expect(masked.links.map(({ label }) => label)).toEqual(['route', 'file']);
    expect(masked.links.map(({ target }) => target)).toEqual(['src/(app)/page.ts#L4', '<src/my `draft`.ts:5>']);
  });

  it('retains unresolved link labels and leaves escaped links and images unindexed', () => {
    const masked = mask(String.raw`\[literal](a.ts) ![diagram](a.svg) [website](https://example.com)`);
    expect(inlines(masked.text, masked, () => undefined)).toEqual([
      { kind: 'text', text: String.raw`\[literal](a.ts) ![diagram](a.svg) ` },
      { kind: 'link', text: 'website', loc: undefined },
    ]);
  });
});

describe('parseTarget', () => {
  it.each([
    ['/work/src/a.ts:12:3', '/work/src/a.ts', 12],
    ['./src/a.ts#L7-L9', '/work/src/a.ts', 7],
    ['<src/my file.ts>', '/work/src/my file.ts', 1],
    ['file:///work/my%20file.ts#L4', '/work/my file.ts', 4],
    ['file:///C:/work/a.ts:9', 'C:/work/a.ts', 9],
    ['file:///c%3A/work/my%20file.ts#L10', 'C:/work/my file.ts', 10],
    ['file://localhost/c%3a/work/a.ts:9', 'C:/work/a.ts', 9],
    ['vscode://file/work/src/a.ts:15', '/work/src/a.ts', 15],
    ['vscode-insiders://file/c:/work/a.ts:3', 'C:/work/a.ts', 3],
    ['file://server/share/src/../a.ts#L1', '//server/share/a.ts', 1],
    [String.raw`C:\work\a.ts:7`, 'C:/work/a.ts', 7],
    [String.raw`c:\work\a.ts:7`, 'C:/work/a.ts', 7],
    ['docs/50%.md', '/work/docs/50%.md', 1],
    ['src/a%23L5.ts', '/work/src/a#L5.ts', 1],
  ])('reads %s as a local citation', (target, path, line) => {
    expect(parseTarget(target, '/work/')).toEqual({ path, line });
  });

  it.each(['', '#section', 'https://example.com/a.ts:1', 'mailto:person@example.com', 'src/a.ts:0', 'src/a.ts#L9007199254740992', 'src/%00.ts'])(
    'rejects %j as a local citation', (target) => {
      expect(parseTarget(target, '/work')).toBeUndefined();
    },
  );

  it('normalizes Windows cwd separators and drive casing for a relative citation', () => {
    expect(parseTarget(String.raw`src\a.ts`, 'C:\\work\\')).toEqual({ path: 'C:/work/src/a.ts', line: 1 });
    expect(parseTarget(String.raw`src\a.ts`, 'c:\\work\\')).toEqual({ path: 'C:/work/src/a.ts', line: 1 });
    expect(normalizeFsPath('c:\\work\\repo\\')).toBe('C:/work/repo');
    expect(normalizeFsPath('c:\\')).toBe('C:/');
  });
});

describe('nestSessionAnswer', () => {
  it('demotes headings, rewrites Windows citations with spaces and #, and closes incomplete fences', () => {
    const nested = nestSessionAnswer([
      '# Overview',
      '> ## Note',
      'See [`run`](<src\\my file#1.ts:12> "Entry"), [win](src\\other.ts), `[ignored](src/fake.ts)`, and [docs](https://example.com).',
      '```ts',
      '# not a heading',
    ].join('\r\n'), 'c:\\My Repo\\service\\');

    expect(nested).toContain('### Overview\n> #### Note');
    expect(nested).toContain('`[ignored](src/fake.ts)`');
    expect(nested).toContain('[docs](https://example.com)');
    expect(nested.endsWith('```ts\n# not a heading\n```')).toBe(true);
    const links = mask(nested).links;
    expect(parseTarget(links[0].target, 'D:\\other')).toEqual({
      path: 'C:/My Repo/service/src/my file#1.ts',
      line: 12,
    });
    expect(parseTarget(links[1].target, 'D:\\other')).toEqual({
      path: 'C:/My Repo/service/src/other.ts',
      line: 1,
    });
  });
});
