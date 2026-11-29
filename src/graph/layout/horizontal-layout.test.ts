// Checks that horizontal-layout.ts places and routes both synthetic and built flow graphs.
import { describe, expect, it } from 'vitest';
import { build } from '../flow-graph-builder.ts';
import type { FlowModel } from '../flow-types.ts';
import { CARD_WIDTH, layoutHorizontal, type LayoutResult } from './horizontal-layout.ts';

/** Makes a model with explicit edges so ranking can be tested independently of graph construction. */
function graph(ids: string[], links: [string, string][]): FlowModel {
  return {
    question: '', caption: [], lanes: [], stages: [], callouts: [], notCode: [],
    nodes: ids.map((id, index) => ({
      id, title: id, loc: { path: '/work/flow.ts', line: index + 1 },
      lane: 0, stage: 0, status: 'resolved', bullets: [], calls: [],
    })),
    edges: links.map(([from, to], index) => ({
      id: String(index), from, to, kind: index % 2 ? 'call' : 'gap',
      label: index % 2 ? 'calls via prepare → configure → initialize' : undefined,
    })),
  };
}

/** Checks exact segment intersections, label attachment, canvas bounds, and full box overlaps. */
function expectGeometry(model: FlowModel, layout: LayoutResult) {
  const cards = Object.values(layout.cards);
  const boxes = [...cards];
  expect(cards).toHaveLength(model.nodes.length);
  expect(Object.keys(layout.routes).sort()).toEqual(model.edges.map(({ id }) => id).sort());

  for (const { id, from, to } of model.edges) {
    const { points, label, labelWidth, labelHeight, path } = layout.routes[id];
    const start = points[0];
    const end = points.at(-1)!;
    const source = layout.cards[from];
    const target = layout.cards[to];
    expect(start.x).toBe(source.x + source.w);
    expect(start.y > source.y && start.y < source.y + source.h).toBe(true);
    expect(end.x).toBe(target.x);
    expect(end.y > target.y && end.y < target.y + target.h).toBe(true);
    expect(path.startsWith(`M ${start.x} ${start.y}`)).toBe(true);
    expect(path.endsWith(`L ${end.x} ${end.y}`)).toBe(true);
    expect(path.includes(' Q ')).toBe(points.length > 2);
    expect(labelWidth).toBeGreaterThan(0);
    let labelOnRoute = false;

    for (const [index, point] of points.entries()) {
      expect(point.x >= 0 && point.x <= layout.width && point.y >= 0 && point.y <= layout.height).toBe(true);
      if (index === 0) continue;

      const previous = points[index - 1];
      const vertical = previous.x === point.x;
      expect(vertical ? previous.y !== point.y : previous.y === point.y).toBe(true);
      const lowX = Math.min(previous.x, point.x);
      const highX = Math.max(previous.x, point.x);
      if (!vertical && label.y === point.y && label.x > lowX && label.x < highX) labelOnRoute = true;

      for (const card of cards) {
        const crosses = vertical
          ? point.x > card.x && point.x < card.x + card.w
            && Math.min(previous.y, point.y) < card.y + card.h && Math.max(previous.y, point.y) > card.y
          : point.y > card.y && point.y < card.y + card.h && lowX < card.x + card.w && highX > card.x;
        expect(crosses).toBe(false);
      }
    }

    expect(labelOnRoute).toBe(true);
    boxes.push({ x: label.x - labelWidth / 2, y: label.y - labelHeight / 2, w: labelWidth, h: labelHeight });
  }

  for (const [index, a] of boxes.entries()) {
    expect(a.x >= 0 && a.y >= 0 && a.x + a.w <= layout.width && a.y + a.h <= layout.height).toBe(true);
    for (let j = 0; j < index; j++) {
      const b = boxes[j];
      expect(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y).toBe(true);
    }
  }
}

function expectLabelClearance(layout: LayoutResult) {
  for (const [id, label] of Object.entries(layout.routes)) {
    const box = {
      left: label.label.x - label.labelWidth / 2, right: label.label.x + label.labelWidth / 2,
      top: label.label.y - label.labelHeight / 2, bottom: label.label.y + label.labelHeight / 2,
    };
    for (const [otherId, route] of Object.entries(layout.routes)) {
      if (id === otherId) continue;
      for (let i = 1; i < route.points.length; i++) {
        const a = route.points[i - 1];
        const b = route.points[i];
        const intersects = a.x === b.x
          ? a.x > box.left && a.x < box.right && Math.min(a.y, b.y) < box.bottom && Math.max(a.y, b.y) > box.top
          : a.y > box.top && a.y < box.bottom && Math.min(a.x, b.x) < box.right && Math.max(a.x, b.x) > box.left;
        expect(intersects, `edge ${otherId} crosses label ${id}`).toBe(false);
      }
    }
  }
}

describe('horizontal flow layout', () => {
  it.each([60, 150, 250, 301])('keeps %i-pixel labels clear of other edges in dense corridors', (width) => {
    const model = graph(['a', 'b', 'c', 'd'], [
      ['a', 'b'], ['a', 'b'], ['b', 'c'], ['c', 'd'], ['a', 'd'], ['d', 'a'], ['c', 'c'],
    ]);
    const layout = layoutHorizontal(model, (key) => key.startsWith('edge:') ? width : 80);

    expectGeometry(model, layout);
    expectLabelClearance(layout);
  });

  it('keeps a deep cross-stage chain left to right and moves a late caller next to its target', () => {
    const chain = Array.from({ length: 16 }, (_, i) => `step-${i}`);
    const last = chain.at(-1)!;
    const links: [string, string][] = chain.slice(1).map((to, index) => [chain[index], to]);
    const model = graph(['helper', ...chain.slice().reverse()], [...links, ['helper', last], [chain[0], last]]);
    model.nodes.forEach((node, index) => { node.stage = index; });

    const layout = layoutHorizontal(model, () => 80);
    for (const { id, from, to } of model.edges) {
      expect(layout.cards[from].x + CARD_WIDTH).toBeLessThan(layout.cards[to].x);
      const { points } = layout.routes[id];
      expect(points.every((point, index) => index === 0 || point.x >= points[index - 1].x)).toBe(true);
    }
    expect(layout.cards.helper.x).toBe(layout.cards[chain.at(-2)!].x);
    expect(layout.routes['16'].points).toHaveLength(6);
    expectGeometry(model, layout);
  });

  it('orders cards by their callers and centers columns with unequal card heights', () => {
    const model = graph(['left-top', 'left-bottom', 'right-bottom', 'right-top'], [
      ['left-bottom', 'right-bottom'], ['left-top', 'right-top'],
    ]);
    const layout = layoutHorizontal(model, (key) => key.startsWith('card:right') ? 50 : 90);

    expect(layout.cards['right-top'].y).toBeLessThan(layout.cards['right-bottom'].y);
    expect(layout.cards['right-top'].y - layout.cards['left-top'].y).toBe(40);
    expectGeometry(model, layout);
  });

  it('preserves cycle-closing edges and self-loops without affecting forward ranks', () => {
    const model = graph(['a', 'b', 'c'], [['c', 'a'], ['a', 'b'], ['b', 'c'], ['b', 'b']]);
    const layout = layoutHorizontal(model, () => undefined);

    expect(layout.cards.a.x).toBeLessThan(layout.cards.b.x);
    expect(layout.cards.b.x).toBeLessThan(layout.cards.c.x);
    for (const id of ['0', '3']) {
      const { points, label } = layout.routes[id];
      expect(points).toHaveLength(6);
      expect(label.y).toBeLessThan(Math.min(...Object.values(layout.cards).map(({ y }) => y)));
    }
    expectGeometry(model, layout);
  });

  it('reserves measured label widths for adjacent edges, return edges, and self-loops', () => {
    const model = graph(['a', 'b'], [['a', 'b'], ['b', 'a'], ['b', 'b']]);
    const layout = layoutHorizontal(model, (key) => key.startsWith('edge:') ? 800 : 80);

    for (const route of Object.values(layout.routes)) expect(route.labelWidth).toBe(800);
    expectGeometry(model, layout);
  });

  it('reserves measured wrapped label heights for parallel, return and long edges', () => {
    const model = graph(['a', 'b', 'c'], [
      ['a', 'b'], ['a', 'b'], ['b', 'c'], ['a', 'c'], ['c', 'a'], ['b', 'b'],
    ]);
    const layout = layoutHorizontal(model, (key) => {
      if (key.startsWith('edge-height:')) return 70 + Number(key.slice('edge-height:'.length)) * 10;
      if (key.startsWith('edge:')) return 200;
      return 80;
    });

    expect(Object.values(layout.routes).map((route) => route.labelHeight)).toEqual([70, 80, 90, 100, 110, 120]);
    expectGeometry(model, layout);
  });

  it('gives parallel edges separate tracks, ports, and labels on dense fan-out and fan-in', () => {
    const leaves = Array.from({ length: 12 }, (_, index) => `leaf-${index}`);
    const links: [string, string][] = leaves.flatMap((id) => [['start', id], ['start', id], [id, 'end']]);
    const model = graph(['start', ...leaves, 'end'], [...links, ['start', 'end'], ['end', 'start']]);
    const measure = (key: string) => key === 'card:start' ? 18 : 48;
    const layout = layoutHorizontal(model, measure);
    const outgoing = model.edges.filter(({ from, to }) => from === 'start' && to !== 'end')
      .map(({ id }) => layout.routes[id].points);

    expect(new Set(outgoing.map(([start]) => start.y)).size).toBe(outgoing.length);
    expect(new Set(outgoing.filter((points) => points.length > 2).map((points) => points[1].x)).size)
      .toBe(outgoing.filter((points) => points.length > 2).length);
    expectGeometry(model, layout);
    expectLabelClearance(layout);
    expect(layoutHorizontal(model, measure)).toEqual(layout);
  });

  it('reports column span independently of how many bends a route needs', () => {
    const model = graph(['a', 'b', 'c'], [
      ['a', 'b'], ['a', 'b'], ['b', 'c'], ['a', 'c'], ['c', 'a'], ['b', 'b'],
    ]);
    const { routes } = layoutHorizontal(model, () => 40);

    // Port offsets on the parallel adjacent edges can produce the same number of points as a skip.
    const adjacent = [routes['0'], routes['1']].find(({ points }) => points.length === 6);
    expect(adjacent?.columnSpan).toBe(1);
    expect(routes['3']).toMatchObject({ columnSpan: 2 });
    expect(routes['3'].points).toHaveLength(6);
    expect(routes['4'].columnSpan).toBe(2);
    expect(routes['5'].columnSpan).toBe(0);
  });

  it('handles empty and disconnected graphs and falls back when a card has no usable measurement', () => {
    expectGeometry(graph([], []), layoutHorizontal(graph([], []), () => undefined));
    const model = graph(['__proto__', 'constructor', 'normal'], []);
    model.edges.push({ id: 'stale', from: '__proto__', to: 'missing', kind: 'gap' });
    const layout = layoutHorizontal(model, (key) => key.endsWith('normal') ? 0 : NaN);

    expect(new Set(Object.values(layout.cards).map((card) => card.x)).size).toBe(1);
    expect(Object.values(layout.cards).map(({ h }) => h)).toEqual([40, 40, 40]);
    expectGeometry({ ...model, edges: [] }, layout);
  });

  it('lays out the real builder output for a turn with cross-stage evidence and a long direct call', () => {
    const path = '/work/flow.ts';
    const model = build({
      cwd: '/work', prompt: 'How is configuration persisted?',
      answer: '## Persistence\n- [write](flow.ts#L32) persists configuration.\n\n'
        + '## Startup\n- [run](flow.ts#L1) starts the process.\n- [load](flow.ts#L16) reads the configuration.',
    }, {
      exists: () => true,
      repoOf: () => ({ repo: 'work', rel: 'flow.ts' }),
      symbols: () => [{ name: 'run', start: 1, end: 15 }, { name: 'load', start: 16, end: 31 }, { name: 'write', start: 32 }],
    }, {
      // Supply verified calls so ranking can follow evidence across answer sections.
      outgoingCalls: (id) => {
        if (id === `${path}#32`) return [];
        const targets = id === `${path}#1` ? [['load', 16], ['write', 32]] as const : [['write', 32]] as const;
        return targets.map(([name, line]) => ({
          to: { id: `${path}#${line}`, name, loc: { path, line } },
          site: { path, line: id === `${path}#1` ? 4 : 18 },
        }));
      },
    });

    expect(model.nodes.map(({ title }) => title)).toEqual(['write', 'run', 'load']);
    expect(model.edges).toHaveLength(3);
    const layout = layoutHorizontal(model, (key) => key.endsWith('#32') ? 110 : 70);
    for (const { from, to } of model.edges) expect(layout.cards[from].x).toBeLessThan(layout.cards[to].x);
    expectGeometry(model, layout);
  });
});
