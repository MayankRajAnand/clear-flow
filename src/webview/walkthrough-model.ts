// Builds the step-by-step guided walkthrough data from a FlowModel.
// Keeps the user's original question separate from answer-section headings ("chapters")
// and picks one primary incoming edge per node so the UI can highlight how each step connects.
import type { FlowEdge, FlowModel, FlowNode, Inline } from '../graph/flow-types.ts';

/** Internal grouping of nodes that belong to the same answer stage/section. */
interface Chapter {
  title: string;
  notes: Inline[][];
  nodeIds: string[];
  firstStepIdx: number;
}

/** One step in the guided walkthrough, focused on a single node and its primary incoming edge. */
export interface WalkthroughStep {
  /** 1-based position in the walkthrough. */
  stepNumber: number;
  /** The original user question shown in the walkthrough's "Answering:" badge. */
  question: string;
  /** The node highlighted during this step. */
  node: FlowNode;
  /** Best incoming edge leading into `node`, if any. */
  edge?: FlowEdge;
  /** Source node of `edge`, used to show where control/data came from. */
  fromNode?: FlowNode;
  /** True when `fromNode` belongs to a different stage/section than `node`. */
  isCrossSection: boolean;
  /** True when this step enters a new stage/section (only when there are 2+ stages). */
  isNewChapter: boolean;
  /** Section-level notes attached to this node's stage. */
  chapterNotes: Inline[][];
}

/** Chapter metadata attached to a node so cards can render section pills and jump to the first step. */
export interface NodeChapterMeta {
  title: string;
  isFirstInChapter: boolean;
  firstStepIdx: number;
}

/** Labels for an edge that crosses between two different stages/chapters. */
export interface BridgeEdgeMeta {
  fromTitle: string;
  toTitle: string;
}

/**
 * Builds the ordered walkthrough steps and lookup maps for chapters and cross-section edges.
 * Keeps answer sections distinct from the user's question and chooses one incoming transition per step.
 */
export function buildWalkthrough(model: FlowModel | undefined) {
  const steps: WalkthroughStep[] = [];
  const edgeStepMap = new Map<string, number>();
  const nodeChapterMap = new Map<string, NodeChapterMeta>();
  const bridgeEdgeMap = new Map<string, BridgeEdgeMeta>();
  if (!model?.nodes.length) return { steps, edgeStepMap, nodeChapterMap, bridgeEdgeMap };

  // Pre-index nodes, their walkthrough order, and their incoming edges for fast lookup.
  const nodeById = new Map(model.nodes.map((n) => [n.id, n]));
  const orderIdx = new Map(model.nodes.map((n, i) => [n.id, i]));
  const incomingByNode = new Map<string, FlowEdge[]>();
  for (const edge of model.edges) {
    const incoming = incomingByNode.get(edge.to);
    if (incoming) incoming.push(edge);
    else incomingByNode.set(edge.to, [edge]);
  }

  // Prefer stronger semantic relationships when multiple edges enter the same node.
  const rankEdgeKind = (k: FlowEdge['kind']) =>
    k === 'call' ? 5 : k === 'path' ? 4 : k === 'implements' ? 3 : k === 'reference' ? 2 : 1;

  /** Picks the single most informative incoming edge for a step. */
  function pickPrimaryIncomingEdge(nodeId: string, stepIdx: number): FlowEdge | undefined {
    const incoming = incomingByNode.get(nodeId);
    if (!incoming?.length) return undefined;

    // Prefer edges from earlier steps and non-'gap' edges:
    // 1. Verified forward edge  2. Any verified edge  3. Any forward edge  4. Any incoming edge
    const forward = incoming.filter((e) => (orderIdx.get(e.from) ?? Infinity) < stepIdx);
    const verifiedForward = forward.filter((e) => e.kind !== 'gap');
    const verified = incoming.filter((e) => e.kind !== 'gap');
    const pool = [verifiedForward, verified, forward, incoming].find((edges) => edges.length) ?? incoming;

    // Within the chosen tier, pick the highest-ranked edge kind, breaking ties by closest preceding node.
    return pool.slice().sort((a, b) => {
      const idxA = orderIdx.get(a.from) ?? -1;
      const idxB = orderIdx.get(b.from) ?? -1;
      return (rankEdgeKind(b.kind) - rankEdgeKind(a.kind)) || (idxB - idxA);
    })[0];
  }

  // Group nodes into chapters by stage; stages without titles (like an intro) fall back to the question.
  const stageToChapter = new Map<number, Chapter>();
  model.stages.forEach((s, sIdx) => {
    const members = model.nodes.filter((n) => n.stage === sIdx).map((n) => n.id);
    if (members.length > 0) {
      const ch: Chapter = {
        title: s.title || model.question,
        notes: s.notes,
        nodeIds: members,
        firstStepIdx: Math.min(...members.map((id) => orderIdx.get(id) ?? 0)),
      };
      stageToChapter.set(sIdx, ch);
    }
  });

  // Only show chapter headers and cross-section bridge labels when there are at least two chapters.
  if (stageToChapter.size >= 2) {
    for (const ch of stageToChapter.values()) {
      ch.nodeIds.forEach((id, i) => {
        nodeChapterMap.set(id, {
          title: ch.title,
          isFirstInChapter: i === 0,
          firstStepIdx: ch.firstStepIdx,
        });
      });
    }
    for (const edge of model.edges) {
      const fromNode = nodeById.get(edge.from);
      const toNode = nodeById.get(edge.to);
      const fromCh = fromNode ? stageToChapter.get(fromNode.stage) : undefined;
      const toCh = toNode ? stageToChapter.get(toNode.stage) : undefined;
      if (fromCh && toCh && fromCh !== toCh) {
        bridgeEdgeMap.set(edge.id, { fromTitle: fromCh.title, toTitle: toCh.title });
      }
    }
  }

  // Build one walkthrough step per node in display order.
  model.nodes.forEach((node, idx) => {
    const edge = pickPrimaryIncomingEdge(node.id, idx);
    if (edge) edgeStepMap.set(edge.id, idx + 1);
    const ch = stageToChapter.get(node.stage);
    const prevNode = idx > 0 ? model.nodes[idx - 1] : undefined;
    const fromNode = edge ? nodeById.get(edge.from) : undefined;
    steps.push({
      stepNumber: idx + 1,
      question: model.question,
      node,
      edge,
      fromNode,
      isCrossSection: Boolean(fromNode && fromNode.stage !== node.stage),
      isNewChapter: stageToChapter.size >= 2 && Boolean(ch && (!prevNode || prevNode.stage !== node.stage)),
      chapterNotes: ch?.notes ?? [],
    });
  });
  return { steps, edgeStepMap, nodeChapterMap, bridgeEdgeMap };
}
