// Resolves directed edges between anchor cards from prefetched code facts and Markdown transitions.
import { isTypeNode, referenceHolder, type CardDraft } from '../cards/build-anchor-cards.ts';
import type { CallableDecl, CodeIntel, Env, FlowEdge, FlowNode, Loc } from '../flow-types.ts';

const MAX_HELPERS = 4;
const MAX_VISITED = 200;
const HUB_THRESHOLD = 10;
const PRIORITY = { call: 0, path: 1, implements: 2, reference: 3, gap: 4 };

/** Identifies one directed connection between two cards. */
export function edgeId(from: string, to: string) {
  return `${from}->${to}`;
}

/** Uses the strongest evidence for each pair and fills eligible gaps from Markdown. */
export function resolveEdges({ model, sequences, dataLines }: CardDraft, env: Env, intel?: CodeIntel): FlowEdge[] {
  const code = model.nodes.filter((node) => (node.status === 'resolved' || node.status === 'site') && node.symbolKind !== 'data');
  const anchors = new Map(code.map((node) => [node.id, node]));
  const anchorsByFile = new Map<string, FlowNode[]>();
  for (const node of code) {
    const inFile = anchorsByFile.get(node.loc.path) ?? [];
    inFile.push(node);
    anchorsByFile.set(node.loc.path, inFile);
  }
  const edges = new Map<string, FlowEdge>();

  /** Retains the strongest evidence for a directed pair and the earliest equivalent site. */
  function connect(from: FlowNode, to: FlowNode, evidence: Omit<FlowEdge, 'id' | 'from' | 'to'>) {
    if (from.id === to.id) return;
    const id = edgeId(from.id, to.id);
    const prior = edges.get(id);
    if (prior) {
      const priority = PRIORITY[evidence.kind] - PRIORITY[prior.kind];
      const depth = (evidence.hops?.length ?? 0) - (prior.hops?.length ?? 0);
      if ((priority || depth) > 0) return;
      if (!priority && !depth && (evidence.site?.line ?? Infinity) >= (prior.site?.line ?? Infinity)) return;
    }
    edges.set(id, { id, from: from.id, to: to.id, ...evidence });
  }

  /** Matches a provider declaration by identity, requiring a name match if coordinates are ambiguous. */
  function anchorFor(decl: CallableDecl) {
    const exact = anchors.get(decl.id);
    if (exact) return exact;
    const inFile = anchorsByFile.get(decl.loc.path) ?? [];
    const containing = inFile.filter(({ loc, endLine }) =>
      loc.line <= decl.loc.line && decl.loc.line <= (endLine ?? loc.line));
    const named = containing.filter(({ title }) => title === decl.name);
    const candidates = named.length ? named : containing.filter(({ title }) => shortName(title) === shortName(decl.name));
    if (candidates.length === 1) return candidates[0];
    const fileSite = inFile.filter((n) => n.status === 'site' && n.loc.line === 1 && !n.endLine);
    return containing.length === 0 && fileSite.length === 1 ? fileSite[0] : undefined;
  }

  if (intel) {
    for (const from of code) {
      resolveCalls(from, env, intel, anchorFor, (to, evidence) => connect(from, to, evidence));
    }

    for (const target of model.nodes) {
      if ((target.status !== 'resolved' && target.status !== 'site') || isTypeNode(target)) continue;
      const lines = dataLines.get(target.id);
      const ids = lines ? [...lines].map((line) => `${target.loc.path}#${line}`) : [target.id];
      for (const id of ids) {
        for (const { label, path, line } of intel.references?.(id) ?? []) {
          if (path === target.loc.path && line === target.loc.line) continue;
          const holder = referenceHolder(anchorsByFile.get(path) ?? [], { path, line });
          if (holder) connect(holder, target, { kind: 'reference', label: label ?? 'uses', site: { path, line } });
        }
      }
    }
  }

  // Only Markdown transitions with no code connection in either direction can get a dotted edge.
  const verified = new Set(edges.keys());
  const verifiedTargets = new Set([...edges.values()].map(({ to }) => to));
  for (const { from, to } of sequences) {
    if (verifiedTargets.has(to.node.id) || verified.has(edgeId(to.node.id, from.node.id))) continue;
    connect(from.node, to.node, { kind: 'gap' });
  }

  return [...edges.values()];
}

/** Gets the local name for a provider symbol or a helper label. */
function shortName(name: string) {
  const plain = name.replace(/(?<=.)\s*\(.*$/, '');
  return (plain.split(/::|\.|#/).at(-1) ?? plain).replace(/<.*$/, '');
}

/** Searches breadth-first through uncited helpers, retaining the call site on the source card. */
function resolveCalls(
  from: FlowNode,
  env: Env,
  intel: CodeIntel,
  anchorFor: (decl: CallableDecl) => FlowNode | undefined,
  connect: (to: FlowNode, evidence: Omit<FlowEdge, 'id' | 'from' | 'to'>) => void,
) {
  const queue: { hops: CallableDecl[]; site: Loc }[] = [];
  const visited = new Set<string>();

  /** Adds an uncited workspace helper while the search is within its depth and size limits. */
  function enqueue(decl: CallableDecl, hops: CallableDecl[], site: Loc) {
    if (hops.length >= MAX_HELPERS || visited.size >= MAX_VISITED || visited.has(decl.id)
      || !env.repoOf(decl.loc.path)) return;
    visited.add(decl.id);
    queue.push({ hops: [...hops, decl], site });
  }

  /** Emits a path with its intermediate declarations for source navigation. */
  function path(to: FlowNode, hops: CallableDecl[], site: Loc) {
    const names = hops.map(({ name }) => shortName(name));
    const label = names.length === 1 ? `${names[0]}()` : names.join(' → ');
    connect(to, { kind: 'path', label: `calls via ${label}`, site, hops });
  }

  for (const impl of intel.implementations?.(from.id) ?? []) {
    const target = anchorFor(impl);
    if (target) connect(target, { kind: 'implements', label: 'implements', site: impl.loc });
  }
  const direct = intel.outgoingCalls?.(from.id) ?? [];
  for (const call of [...direct].sort((a, b) => a.site.line - b.site.line)) {
    const target = anchorFor(call.to);
    if (!target) {
      enqueue(call.to, [], call.site);
      continue;
    }
    connect(target, { kind: 'call', label: 'calls', site: call.site });
    if (target.id === from.id) continue;
    for (const impl of intel.implementations?.(target.id) ?? []) {
      const implementation = anchorFor(impl);
      if (implementation) connect(implementation, { kind: 'implements', label: 'implements', site: call.site });
    }
  }

  for (const { hops, site } of queue) {
    const helper = hops.at(-1)!;
    const outgoing = intel.outgoingCalls?.(helper.id) ?? [];
    const impls = intel.implementations?.(helper.id) ?? [];
    // Hubs can connect unrelated parts of the program and blow up the search.
    if (outgoing.length + impls.length > HUB_THRESHOLD) continue;
    for (const call of outgoing) {
      const target = anchorFor(call.to);
      if (target) path(target, hops, site);
      else enqueue(call.to, hops, site);
    }
    for (const impl of impls) {
      const target = anchorFor(impl);
      if (!target) enqueue(impl, hops, site);
      else if (hops.length === 1) connect(target, { kind: 'implements', label: 'implements', site });
      else path(target, hops, site);
    }
  }
}

