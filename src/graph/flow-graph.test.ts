// Verifies how flow-graph-builder.ts turns anchor cards and code evidence into walkthrough steps.
import { describe, expect, it, vi } from 'vitest';
import { buildCardDraft } from './cards/build-anchor-cards.ts';
import { build, completeGraph } from './flow-graph-builder.ts';
import type { CallableDecl, CodeIntel, Decl, Env, OutgoingCall } from './flow-types.ts';

const source = '/work/src/flow.ts';
const run = { name: 'run', start: 1, end: 9 };
const load = { name: 'load', start: 10, end: 19 };
const save = { name: 'save', start: 20, end: 29 };

/** Makes a prefetched declaration in the test workspace. */
function declaration(name: string, line: number, path = source): CallableDecl {
  return { id: `${path}#${line}`, name, loc: { path, line } };
}

/** Makes a call with a navigable source site. */
function call(to: CallableDecl, line: number, path = source): OutgoingCall {
  return { to, site: { path, line } };
}

/** Creates a workspace whose symbols are known only for the flow fixture. */
function workspace(symbols: Decl[] = [run, load, save]): Env {
  return {
    repoOf: (path) => path.startsWith('/work/') ? { repo: 'work', rel: path.slice(6) } : undefined,
    exists: () => true,
    symbols: (path) => path === source ? symbols : undefined,
  };
}

/** Wraps Markdown in a captured turn. */
function turn(answer: string) {
  return { cwd: '/work', prompt: 'How does the flow work?', answer };
}

/** Renders links as independent bullets so only real evidence can connect them. */
function cards(...names: string[]) {
  return names.map((name) => `- [${name}](src/flow.ts)`).join('\n');
}

describe('code evidence', () => {
  it('prefers direct calls, keeps the earliest call site, and orders siblings by that site', () => {
    const loadDecl = declaration('load', 10);
    const saveDecl = declaration('save', 20);
    const intel: CodeIntel = {
      outgoingCalls: (id) => id === `${source}#1` ? [call(saveDecl, 8), call(loadDecl, 6), call(loadDecl, 2)] : [],
      implementations: (id) => id === `${source}#1` ? [loadDecl] : [],
      references: (id) => id === loadDecl.id ? [{ path: source, line: 1, label: 'uses' }] : [],
    };

    const graph = build(turn(cards('save', 'load', 'run')), workspace(), intel);
    expect(graph.nodes.map(({ title, step }) => [title, step])).toEqual([['run', '1'], ['load', '2'], ['save', '3']]);
    expect(graph.edges).toEqual([
      { id: `${source}#1->${source}#10`, from: `${source}#1`, to: loadDecl.id, kind: 'call', label: 'calls', site: { path: source, line: 2 } },
      { id: `${source}#1->${source}#20`, from: `${source}#1`, to: saveDecl.id, kind: 'call', label: 'calls', site: { path: source, line: 8 } },
    ]);
  });

  it('retains the shortest path, stops at four helpers, and never goes through another anchor', () => {
    const helpers = Array.from({ length: 5 }, (_, i) => declaration(`step${i + 1}`, 30 + i));
    const loadDecl = declaration('load', 10);
    const saveDecl = declaration('save', 20);
    const calls = new Map(helpers.map((helper, index) => [helper.id, [call(helpers[index + 1] ?? saveDecl, 35)]]));
    calls.set(`${source}#1`, [call(helpers[0], 3), call(helpers[0], 2)]);
    calls.set(helpers[3].id, [call(helpers[4], 34), call(loadDecl, 34)]);
    calls.set(loadDecl.id, [call(saveDecl, 12)]);
    const graph = build(turn(cards('run', 'load', 'save')), workspace(), { outgoingCalls: (id) => calls.get(id) ?? [] });

    expect(graph.edges).toMatchObject([
      { kind: 'path', to: loadDecl.id, site: { line: 2 }, hops: helpers.slice(0, 4), label: 'calls via step1 → step2 → step3 → step4' },
      { kind: 'call', from: loadDecl.id, to: saveDecl.id },
    ]);
  });

  it('uses a path in preference to implementation evidence and preserves the helper declaration', () => {
    const helper = declaration('prepare', 30);
    const loadDecl = declaration('load', 10);
    const graph = build(turn(cards('run', 'load')), workspace(), {
      outgoingCalls: (id) => id === `${source}#1` ? [call(helper, 2)] : id === helper.id ? [call(loadDecl, 31)] : [],
      implementations: (id) => id === `${source}#1` ? [loadDecl] : [],
    });
    expect(graph.edges).toMatchObject([{ kind: 'path', label: 'calls via prepare()', hops: [helper] }]);
  });

  it('bounds visits, excludes external helpers, and skips hubs while accepting fan-out of ten', () => {
    const helpers = Array.from({ length: 205 }, (_, i) => declaration(`helper${i}`, 30 + i));
    const outside = declaration('outside', 1, '/external/a.ts');
    const loadDecl = declaration('load', 10);
    const saveDecl = declaration('save', 20);
    const outgoingCalls = vi.fn((id: string) => {
      if (id === `${source}#1`) return [call(outside, 1), ...helpers.map((helper) => call(helper, 2))];
      if (id === helpers[0].id) return [...helpers.slice(1, 11).map((helper) => call(helper, 31)), call(loadDecl, 31)];
      if (id === helpers[1].id) return [...helpers.slice(2, 11).map((helper) => call(helper, 32)), call(saveDecl, 32)];
      if (id === outside.id || id === helpers[200].id) return [call(loadDecl, 35)];
      return [];
    });

    const graph = build(turn(cards('run', 'load', 'save')), workspace(), { outgoingCalls });
    expect(graph.edges).toMatchObject([{ kind: 'path', to: saveDecl.id, hops: [helpers[1]] }]);
    expect(outgoingCalls).not.toHaveBeenCalledWith(outside.id);
    expect(outgoingCalls).not.toHaveBeenCalledWith(helpers[200].id);
  });

  it.each([true, false])('connects implementations when the called contract is cited (%s) or uncited', (cited) => {
    const contract = declaration('Contract', 30);
    const loadDecl = declaration('load', 10);
    const graph = build(turn(cards('run', 'load', ...(cited ? ['Contract'] : []))),
      workspace([run, load, { name: 'Contract', start: 30, symbolKind: 'interface' }]), {
        outgoingCalls: (id) => id === `${source}#1` ? [call(contract, 3)] : [],
        implementations: (id) => id === contract.id ? [loadDecl] : [],
      });

    expect(graph.edges).toContainEqual(expect.objectContaining({
      from: `${source}#1`, to: loadDecl.id, kind: 'implements', site: { path: source, line: 3 },
    }));
    if (cited) expect(graph.edges).toContainEqual(expect.objectContaining({
      from: contract.id, to: loadDecl.id, kind: 'implements', site: loadDecl.loc,
    }));
  });

  it('attributes labeled references to the innermost known span and excludes types on either end', () => {
    const env = workspace([
      { ...run, end: 19 }, load, save,
      { name: 'Alias', start: 12, end: 14, isType: true },
      { name: 'Contract', start: 30, end: 39, symbolKind: 'interface' },
    ]);
    const symbols = env.symbols;
    env.symbols = (path) => path.endsWith('.d.ts')
      ? [{ name: 'Ambient', start: 1, end: 5 }]
      : symbols?.(path);
    const graph = build(turn(cards('run', 'load', 'save', 'Alias', 'Contract') + '\n- [Ambient](ambient.d.ts)'), env, {
      references: (id) => id === `${source}#20`
        ? [{ path: source, line: 13 }, { path: source, line: 15 },
          { path: source, line: 31 }, { path: '/work/ambient.d.ts', line: 2 }, { path: source, line: 40 }]
        : id === `${source}#10` ? [] : [{ path: source, line: 8 }],
    });
    expect(graph.edges).toMatchObject([
      { from: `${source}#10`, to: `${source}#20`, kind: 'reference', label: 'uses', site: { line: 15 } },
    ]);
  });

  it('matches the name when two cited symbols share a provider position', () => {
    const env = workspace([run, { ...load, name: 'A.load' }, { ...load, name: 'B.load' }]);
    const graph = build(turn(cards('run', 'A.load', 'B.load')), env, {
      outgoingCalls: (id) => id === `${source}#1` ? [call(declaration('B.load', load.start), 3)] : [],
    });
    expect(graph.edges).toMatchObject([{ kind: 'call', to: `${source}#10:B.load` }]);
  });

  it('promotes a data citation through late reference evidence at a second cited line', () => {
    const env = workspace();
    const input = turn(cards('run') + '\n\n[Config](cfg.json) and [setting](cfg.json#L9).');
    const draft = buildCardDraft(input, env);
    const intel: CodeIntel = {
      references: (id) => id === '/work/cfg.json#9' ? [{ path: source, line: 5, label: 'reads' }] : [],
    };
    const graph = completeGraph(draft, env, intel);
    expect(graph).toEqual(build(input, env, intel));
    expect(graph.notCode).toEqual([]);
    expect(graph.edges).toMatchObject([{ to: '/work/cfg.json#1', kind: 'reference', label: 'reads' }]);
    expect(draft.model.notCode).toHaveLength(1);
    expect(draft.model.nodes[0].step).toBeUndefined();
  });
});

describe('Markdown flow', () => {
  it('skips gaps for verified forward and reverse relationships and a target with another caller', () => {
    const input = turn('1. [load](src/flow.ts)\n2. [run](src/flow.ts) → [save](src/flow.ts)\n3. [load](src/flow.ts)');
    const graph = build(input, workspace(), {
      outgoingCalls: (id) => id === `${source}#1` ? [call(declaration('load', 10), 3)] :
        id === `${source}#10` ? [call(declaration('save', 20), 11)] : [],
    });
    expect(graph.edges.map(({ kind, from, to }) => [kind, from, to])).toEqual([
      ['call', `${source}#10`, `${source}#20`], ['call', `${source}#1`, `${source}#10`],
    ]);
  });

  it('uses unlabeled gaps for consecutive steps and explicit arrows, leaving unrelated cards independent', () => {
    const env = workspace();
    const graph = build(turn('1. [run](src/flow.ts)\n2. [load](src/flow.ts)\n\n## Other\n' +
      cards('save', 'load')), env);
    expect(graph.edges).toEqual([{ id: `${source}#1->${source}#10`, from: `${source}#1`, to: `${source}#10`, kind: 'gap' }]);
    const explicit = build(turn(cards('save') + '\n\n[run](src/flow.ts) → [load](src/flow.ts) -> `save()`.'), env);
    expect(explicit.edges.map(({ kind, to }) => [kind, to])).toEqual([
      ['gap', `${source}#10`], ['gap', `${source}#20`],
    ]);
  });

  it('connects numbered steps through an explicit arrow with a bare endpoint', () => {
    const env = workspace([run, load, save, { name: 'finish', start: 30 }]);
    const input = turn(cards('save') + '\n\n1. [run](src/flow.ts)\n2. [load](src/flow.ts) → `save()`\n3. [finish](src/flow.ts)');
    expect(build(input, env).edges.map(({ from, to }) => [from, to])).toEqual([
      [`${source}#1`, `${source}#10`], [`${source}#10`, `${source}#20`], [`${source}#20`, `${source}#30`],
    ]);
  });

  it('folds a single-caller helper only when the narrative resumes the caller later', () => {
    const env = workspace();
    const input = turn('1. [run](src/flow.ts#L2) starts.\n2. [load](src/flow.ts) reads.\n3. [run](src/flow.ts#L8) resumes.');
    const outgoingCalls = (id: string) => id === `${source}#1` ? [call(declaration('load', 10), 3)] : [];
    const graph = build(input, env, { outgoingCalls });
    expect(graph.nodes).toMatchObject([{ title: 'run', calls: [{ title: 'load', bullets: [{ text: [{ text: 'reads.' }] }] }] }]);
    expect(graph.edges).toEqual([]);

    const shared = build(turn(input.answer + '\n\n- [save](src/flow.ts)'), env, {
      outgoingCalls: (id) => id === `${source}#20` ? [call(declaration('load', 10), 24)] : outgoingCalls(id),
    });
    expect(shared.nodes.map(({ title }) => title)).toContain('load');

    const realReturn = build(input, env, {
      outgoingCalls: (id) => id === `${source}#10` ? [call(declaration('run', 1), 12)] : outgoingCalls(id),
    });
    expect(realReturn.nodes).toHaveLength(2);
    expect(realReturn.edges).toHaveLength(2);
  });

  it('orders a cycle before its downstream card and chooses the most specific lane prefix', () => {
    const env = { ...workspace(), layers: { work: { 'src/': 'Source', 'src/flow.ts': 'Flow' } } };
    const outgoingCalls = (id: string) => id === `${source}#1` ? [call(declaration('load', 10), 3)] :
      id === `${source}#10` ? [call(declaration('run', 1), 13), call(declaration('save', 20), 14)] : [];
    const graph = build(turn(cards('save', 'load', 'run') + '\n\n## Native\n- [native](src/native.cpp#L2)'), env, { outgoingCalls });

    expect(graph.nodes.map(({ title }) => title).at(2)).toBe('save');
    expect(graph.lanes).toEqual(['Flow', 'Source']);
    expect(graph.nodes.map(({ lane }) => lane)).toEqual([0, 0, 0, 1]);
  });
});
