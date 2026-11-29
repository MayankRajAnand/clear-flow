// Ranks cards from flow-types.ts for the horizontal layout and orders them to reduce crossings.
import type { FlowModel, FlowNode } from '../flow-types.ts';

// Checks whether adding an edge would close a cycle in the current graph.
function canReach(outgoing: Map<string, Set<string>>, start: string, goal: string): boolean {
  const visited = new Set([start]);
  const pending = [start];
  while (pending.length) {
    for (const next of outgoing.get(pending.pop()!)!) {
      if (next === goal) return true;
      if (visited.has(next)) continue;
      visited.add(next);
      pending.push(next);
    }
  }
  return false;
}

// Gives prose-order edges priority when choosing which edges may set ranks.
export function rankHorizontally(model: FlowModel): { columns: FlowNode[][]; rank: Map<string, number> } {
  const order = new Map(model.nodes.map((node, index) => [node.id, index]));
  const outgoing = new Map(model.nodes.map((node) => [node.id, new Set<string>()]));
  const incoming = new Map(model.nodes.map((node) => [node.id, new Set<string>()]));
  const backward: { from: string; to: string }[] = [];

  // Adds each relationship once, even when several edges connect the same cards.
  const connect = (from: string, to: string) => {
    outgoing.get(from)!.add(to);
    incoming.get(to)!.add(from);
  };
  for (const { from, to } of model.edges) {
    const source = order.get(from);
    const target = order.get(to);
    if (source === undefined || target === undefined || source === target) continue;
    if (source < target) connect(from, to);
    else backward.push({ from, to });
  }
  for (const { from, to } of backward) {
    if (!outgoing.get(from)!.has(to) && !canReach(outgoing, to, from)) connect(from, to);
  }

  // Walks the DAG in topological order to find the longest path to each card.
  const rank = new Map(model.nodes.map((node) => [node.id, 0]));
  const remaining = new Map([...incoming].map(([id, parents]) => [id, parents.size]));
  const sorted = model.nodes.filter((node) => remaining.get(node.id) === 0).map((node) => node.id);
  for (let i = 0; i < sorted.length; i++) {
    const id = sorted[i];
    for (const target of outgoing.get(id)!) {
      rank.set(target, Math.max(rank.get(target)!, rank.get(id)! + 1));
      const count = remaining.get(target)! - 1;
      remaining.set(target, count);
      if (count === 0) sorted.push(target);
    }
  }

  // Moves callers one column before their nearest callee when there is slack.
  for (let i = sorted.length - 1; i >= 0; i--) {
    const id = sorted[i];
    let nearestTarget = Infinity;
    for (const target of outgoing.get(id)!) nearestTarget = Math.min(nearestTarget, rank.get(target)!);
    if (nearestTarget < Infinity) rank.set(id, nearestTarget - 1);
  }

  // Preserve the full depth so even long chains keep every accepted edge left to right.
  const columns: FlowNode[][] = [];
  for (const node of model.nodes) (columns[rank.get(node.id)!] ??= []).push(node);

  // Sorts by the average position of callers, with stable ties in prose order.
  const position = new Map<string, number>();
  for (const column of columns) {
    const scores = column.map((node, index) => {
      const parents = incoming.get(node.id)!;
      let sum = 0;
      for (const parent of parents) sum += position.get(parent)!;
      return { node, score: parents.size ? sum / parents.size : (index + 0.5) / column.length };
    });
    scores.sort((a, b) => a.score - b.score || a.node.stage - b.node.stage
      || order.get(a.node.id)! - order.get(b.node.id)!);
    scores.forEach(({ node }, index) => {
      column[index] = node;
      position.set(node.id, (index + 0.5) / column.length);
    });
  }

  return { columns, rank };
}
