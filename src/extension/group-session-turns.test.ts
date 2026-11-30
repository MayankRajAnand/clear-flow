// Checks that related turns share a graph without losing session boundaries or source locations.
import { describe, expect, it } from 'vitest';
import { build } from '../graph/flow-graph-builder.ts';
import type { TurnLog } from '../graph/flow-types.ts';
import { areTurnsRelated, combineSessionTurns, groupSessionTurns } from './group-session-turns.ts';

/** Builds the flat turn format emitted by the capture hook. */
function turn(prompt: string, answer: string, details: Partial<TurnLog> = {}): TurnLog {
  return { prompt, answer, cwd: '/repo', sessionId: 'session', provider: 'copilot', ...details };
}

describe('session turn grouping', () => {
  it('keeps one question with multiple answer sections as one original turn', () => {
    const original = turn('How does applet communicate with nest providers.', [
      '[registry](src/registry.ts)',
      '## 1. One registry per app\n[initialize](src/init.ts)',
      '## 2. Typed keys\n[keys](src/keys.ts)',
    ].join('\n\n'));
    expect(combineSessionTurns([original])).toBe(original);
  });

  it('groups file, module, and symbol follow-ups, then starts a new graph for unrelated or reset requests', () => {
    const login = turn('How does login work?', '[login](src/auth/login.ts)');
    const validate = turn('How is the token validated?', '[validate](src/auth/validate.ts)');
    const helper = turn('What did validate call?', '[Token.validate()](src/api/service.ts) and [login](src/auth/login.ts#L2)');
    const remote = turn('Where else is validate used?', '[Auth::validate](src/other/handler.ts)');
    const invoice = turn('What exports the invoice?', '[exportPdf](src/billing/invoice.ts)');
    const reset = turn('Start a fresh graph for invoices', '[generate](src/billing/invoice.ts)');

    expect(groupSessionTurns([login, validate, helper, remote, invoice, reset])).toEqual([[login, validate, helper, remote], [invoice], [reset]]);
    const combined = combineSessionTurns([login, validate])!;
    expect(combined.prompt).toBe('How does login work? · How is the token validated?');
    expect(combined.answer).toContain('## How is the token validated?');
    expect(combineSessionTurns([login, validate, invoice, reset])).toBe(reset);
  });

  it('does not merge unrelated standalone, provider, session, or repository turns', () => {
    const first = turn('First', '[run](src/main.ts)');
    for (const next of [
      { ...first, provider: 'codex' as const }, { ...first, sessionId: 'another' },
      { ...first, sessionId: undefined }, { ...first, cwd: '/other' },
    ]) {
      expect(areTurnsRelated([first], next)).toBe(false);
    }
    const next = { ...first, prompt: 'Next', provider: 'claude' as const };
    expect(combineSessionTurns([first, next])).toBe(next);
    expect(combineSessionTurns([])).toBeUndefined();
  });

  it('ignores external links, data files, examples, and extensions that resemble symbols', () => {
    const first = turn('First', '[main.cpp](src/application/main.cpp) and [schema](schema.json)');
    const next = turn('Next', '[other.cpp](src/other/other.cpp) and [schema](schema.json) and [site](https://example.com)\n\n'
      + '```markdown\n[main.cpp](src/application/main.cpp)\n```\n\n`[main.cpp](src/application/main.cpp)`');
    expect(areTurnsRelated([first], next)).toBe(false);
  });

  it('restores pruned history in time order and deduplicates copies already present', () => {
    const first = { prompt: '1. Find login', answer: '[login](src/auth.ts)', cwd: '/repo', timestamp: 10 };
    const second = turn('2. Follow login', '[login](src/auth.ts)', { timestamp: 20, history: [first] });
    const third = turn('3. Check login', '[login](src/auth.ts#L3)', { timestamp: 30, history: [first, second] });
    const result = combineSessionTurns([second, third])!;
    expect(result.prompt).toBe('1. Find login · 2. Follow login · 3. Check login');
    expect(result.answer.match(/^## /gm)).toHaveLength(3);
    expect(result.timestamp).toBe(third.timestamp);
  });

  it('keeps each turn’s relative citations and protects question boundaries from code fences', () => {
    const first = turn('First', '# One\n> ## Quoted heading\n- [`run`](src/run.ts#L3 "Title") and [shared](../common/shared.ts).\n\n```md\n## sample\n[code](src/run.ts)', { cwd: '/repo/service' });
    const second = turn('Second', '## Two\n- [next](src/next.ts) and [shared](../common/shared.ts).', { cwd: '/repo/worker' });
    const result = combineSessionTurns([first, second])!;
    expect(result.answer).toContain('[`run`](</repo/service/src/run.ts#L3> "Title")');
    expect(result.answer).toContain('```md\n## sample\n[code](src/run.ts)\n```');
    const graph = build(result, { exists: () => true, repoOf: (path) => ({ repo: 'repo', rel: path.slice(6) }) });
    expect(graph.nodes.map(({ loc }) => loc.path)).toEqual([
      '/repo/service/src/run.ts', '/repo/common/shared.ts', '/repo/worker/src/next.ts',
    ]);
    expect(graph.stages.map(({ title }) => title).filter(Boolean)).toEqual(['First', 'Second']);
  });

  it('merges Windows turns across mixed drive-letter casing and backslash paths without duplicating cards', () => {
    const recovered = { prompt: '1. Entry', answer: '[login](src\\auth.ts)', cwd: 'C:\\Repo\\', timestamp: 10 };
    const second = turn('2. Follow-up', '[login](file:///c%3A/Repo/src/auth.ts#L10)', {
      cwd: 'c:\\Repo', timestamp: 20, history: [{ ...recovered, cwd: 'c:/Repo' }, recovered],
    });
    const third = turn('3. Subfolder', '[helper](..\\src\\auth.ts:10)', {
      cwd: 'C:\\Repo\\worker', timestamp: 30, history: [recovered],
    });

    const combined = combineSessionTurns([second, third])!;
    expect(combined.prompt).toBe('1. Entry · 2. Follow-up · 3. Subfolder');
    // Q1 and Q2 share the same Windows directory as Q2, while Q1/Q2 differ from Q3's subfolder cwd.
    const graph = build(combined, {
      exists: () => true,
      repoOf: (path) => path.startsWith('C:/Repo/') ? { repo: 'Repo', rel: path.slice(8) } : undefined,
      symbols: () => [{ name: 'login', start: 10, end: 25, symbolKind: 'function' }],
    });
    expect(graph.nodes).toHaveLength(1);
    expect(graph.nodes[0].id).toBe('C:/Repo/src/auth.ts#10');
  });
});
