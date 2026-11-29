// Assembles anchor cards and resolved edges into a graph ordered for the walkthrough.
import { buildCardDraft, isTypeNode, type CardDraft } from './cards/build-anchor-cards.ts';
import { edgeId, resolveEdges } from './edges/resolve-edges.ts';
import type { CodeIntel, Env, FlowEdge, FlowModel, FlowNode, TurnEntry } from './flow-types.ts';

const LANGUAGE: Record<string, string> = {
  js: 'JS/TS', jsx: 'JS/TS', ts: 'JS/TS', tsx: 'JS/TS', mjs: 'JS/TS', cjs: 'JS/TS', mts: 'JS/TS', cts: 'JS/TS',
  vue: 'Vue', svelte: 'Svelte', astro: 'Astro',
  html: 'HTML', htm: 'HTML', css: 'CSS', scss: 'CSS', sass: 'CSS', less: 'CSS',
  c: 'C/C++', cc: 'C/C++', cpp: 'C/C++', cxx: 'C/C++', h: 'C/C++', hh: 'C/C++', hpp: 'C/C++', hxx: 'C/C++',
  m: 'Objective-C', mm: 'Objective-C',
  py: 'Python', pyi: 'Python', pyw: 'Python',
  java: 'Java', kt: 'Kotlin', kts: 'Kotlin', scala: 'Scala', sc: 'Scala',
  swift: 'Swift', dart: 'Dart',
  go: 'Go',
  rs: 'Rust', zig: 'Zig',
  cs: 'C#', csx: 'C#',
  rb: 'Ruby',
  php: 'PHP',
  lua: 'Lua',
  ex: 'Elixir', exs: 'Elixir', erl: 'Erlang', hrl: 'Erlang',
  hs: 'Haskell', lhs: 'Haskell', clj: 'Clojure', cljs: 'Clojure', cljc: 'Clojure',
  r: 'R', jl: 'Julia',
  sh: 'Shell', bash: 'Shell', zsh: 'Shell', ps1: 'PowerShell', psm1: 'PowerShell',
  sql: 'SQL', graphql: 'GraphQL', gql: 'GraphQL', proto: 'Protobuf', tf: 'Terraform', tfvars: 'Terraform',
};

/** Builds the graph from a captured turn, with or without prefetched code intelligence. */
export function build(turn: TurnEntry, env: Env, intel?: CodeIntel): FlowModel {
  return completeGraph(buildCardDraft(turn, env, intel), env, intel);
}

/** Completes a prepared preview without mutating its cards or explanation bullets. */
export function completeGraph(draft: CardDraft, env: Env, intel?: CodeIntel): FlowModel {
  // Facts gathered after a preview can promote previously unconnected data citations.
  const ready = intel?.references && draft.referenceIntel !== intel && draft.model.notCode.length
    ? buildCardDraft(draft.turn, env, intel)
    : draft;
  const { model, sequences } = ready;
  const edges = new Map(resolveEdges(ready, env, intel).map((edge) => [edge.id, edge]));

  const folded = new Set<string>();
  const nested = new Map<string, FlowNode['calls']>();
  const returns = new Map<string, number>();
  // Look for later returns so an earlier mention of a caller cannot trigger a fold.
  const resumed = new Set<number>();
  for (let i = sequences.length - 1; i >= 0; i--) {
    const { from, to } = sequences[i];
    if ((returns.get(edgeId(to.node.id, from.node.id)) ?? 0) > from.line) resumed.add(i);
    const id = edgeId(from.node.id, to.node.id);
    returns.set(id, Math.max(returns.get(id) ?? 0, to.line));
  }
  for (const [index, { from, to }] of sequences.entries()) {
    if (!resumed.has(index)) continue;
    const caller = from.node;
    const helper = to.node;
    const forward = edgeId(caller.id, helper.id);
    const backward = edgeId(helper.id, caller.id);
    const kind = edges.get(forward)?.kind;
    const reverse = edges.get(backward);
    if (kind !== 'call' && kind !== 'path' && kind !== 'gap') continue;
    if (caller.status !== 'resolved' || helper.status !== 'resolved' || caller.symbolKind === 'data'
      || helper.symbolKind === 'data' || isTypeNode(caller) || isTypeNode(helper)
      || caller.stage !== helper.stage || folded.has(caller.id) || nested.has(helper.id)
      || (reverse && reverse.kind !== 'gap')) continue;
    if ([...edges.values()].some((edge) => (edge.from === helper.id || edge.to === helper.id)
      && edge.id !== forward && edge.id !== backward)) continue;
    const calls = nested.get(caller.id) ?? [];
    calls.push({ title: helper.title, loc: helper.loc, bullets: helper.bullets });
    nested.set(caller.id, calls);
    folded.add(helper.id);
    edges.delete(forward);
    edges.delete(backward);
  }

  const remaining = model.nodes.filter(({ id }) => !folded.has(id));
  const resultEdges = [...edges.values()];
  const nodes = orderNodes(remaining, resultEdges).map((node, index) => ({
    ...node,
    step: String(index + 1),
    calls: [...node.calls, ...(nested.get(node.id) ?? [])],
  }));
  return { ...model, nodes, edges: resultEdges, lanes: assignLanes(nodes, env) };
}

/** Orders cards topologically within each stage, preserving citation order unless code supplies an order. */
function orderNodes(nodes: FlowNode[], edges: FlowEdge[]) {
  const groups = new Map<number, FlowNode[]>();
  for (const node of nodes) {
    const group = groups.get(node.stage) ?? [];
    group.push(node);
    groups.set(node.stage, group);
  }

  return [...groups].sort(([a], [b]) => a - b).flatMap(([, group]) => {
    const pending = new Map(group.map((node) => [node.id, node]));
    const incoming = new Map<string, FlowEdge[]>();
    for (const edge of edges) {
      if (!pending.has(edge.from) || !pending.has(edge.to)) continue;
      const list = incoming.get(edge.to) ?? [];
      list.push(edge);
      incoming.set(edge.to, list);
    }
    const ordered: FlowNode[] = [];
    while (pending.size) {
      const ready = [...pending.values()].filter(({ id }) => !incoming.get(id)?.some(({ from }) => pending.has(from)));
      let next = ready[0];
      if (next) {
        // Siblings that share a caller follow call-site order.
        const firstCall = (id: string) => incoming.get(id)?.find(({ kind }) => kind === 'call' || kind === 'path');
        const first = firstCall(next.id);
        if (first) {
          next = ready.reduce((best, node) => {
            const call = firstCall(node.id);
            const bestCall = firstCall(best.id);
            return call?.from === first.from && call.site!.line < bestCall!.site!.line ? node : best;
          }, next);
        }
      } else {
        // Follow pending predecessors until reaching a cycle. Break it before picking its dependents.
        let id = pending.keys().next().value!;
        const seen = new Set<string>();
        while (!seen.has(id)) {
          seen.add(id);
          id = incoming.get(id)!.find(({ from }) => pending.has(from))!.from;
        }
        next = pending.get(id)!;
      }
      ordered.push(next);
      pending.delete(next.id);
    }
    return ordered;
  });
}

/** Groups by repository and configured layer, then falls back to language or a small set of directories. */
function assignLanes(nodes: FlowNode[], env: Env) {
  const locations = nodes.map(({ loc }) => env.repoOf(loc.path));
  const repos = new Set(locations.map((location) => location?.repo ?? ''));
  const layers = locations.map((location) => {
    if (!location) return 'Other';
    const { repo, rel } = location;
    const layer = Object.entries(env.layers?.[repo] ?? {}).sort(([a], [b]) => b.length - a.length)
      .find(([prefix]) => rel.startsWith(prefix))?.[1];
    return layer ?? LANGUAGE[rel.split('.').at(-1)!.toLowerCase()] ?? 'Other';
  });
  const repoLayers = new Map<string, Set<string>>();
  for (const [index, location] of locations.entries()) {
    const repo = location?.repo ?? '';
    const names = repoLayers.get(repo) ?? new Set<string>();
    names.add(layers[index]);
    repoLayers.set(repo, names);
  }

  let labels = locations.map((location, index) => {
    const repo = location?.repo ?? '';
    return [repos.size > 1 ? repo : '', repos.size === 1 || repoLayers.get(repo)!.size > 1 ? layers[index] : '']
      .filter(Boolean).join(' · ');
  });
  if (new Set(labels).size === 1) {
    const dirs = locations.map((location) => location?.rel.split('/').slice(0, -1) ?? []);
    labels = nodes.map(() => '');
    for (let depth = 1; dirs.some((parts) => parts.length >= depth); depth++) {
      const names = dirs.map((parts) => parts.slice(0, depth).join('/') || '.');
      const count = new Set(names).size;
      if (count < 2) continue;
      if (count <= 4) labels = names.map((name) => `${name}/`);
      break;
    }
  }
  const lanes = [...new Set(labels)];
  nodes.forEach((node, index) => { node.lane = lanes.indexOf(labels[index]); });
  return lanes;
}
