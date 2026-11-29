// Places cards from flow-types.ts and routes their edges for the horizontal flow canvas.
import type { FlowEdge, FlowModel } from '../flow-types.ts';
import { rankHorizontally } from './horizontal-ranks.ts';
import { roundedPath, type Point } from './rounded-path.ts';

export const CARD_WIDTH = 320;
export const EDGE_LABEL_HEIGHT = 24;

const PADDING = 20;
const CARD_GAP = 38;
const TRACK_GAP = 18;
const LABEL_GAP = 4;
const LABEL_CLEARANCE = 20;

/** Measures the height of a card by its `card:<node id>` key. */
export type Measure = (key: string) => number | undefined;

export interface Box extends Point { w: number; h: number }

/** Waypoints for geometry, a rounded SVG path, and the space reserved for the label. */
export interface Route {
  /** Absolute distance between the source and target columns. */
  columnSpan: number;
  points: Point[];
  path: string;
  label: Point;
  labelWidth: number;
  labelHeight: number;
}

export interface LayoutResult {
  cards: Record<string, Box>;
  routes: Record<string, Route>;
  width: number;
  height: number;
}

interface Track extends Point { edge: FlowEdge }
interface Corridor {
  exits: Track[];
  entries: Track[];
  labelWidth: number;
  x: number;
  width: number;
}
interface EdgePlan {
  edge: FlowEdge;
  columnSpan: number;
  exit: Track;
  entry: Track;
  labelWidth: number;
  labelHeight: number;
  row: number;
}

/** Spreads the ports on each card side in the order of their opposite endpoints. */
function placePorts(plans: EdgePlan[], cards: Record<string, Box>, side: 'exit' | 'entry') {
  const groups = new Map<string, Track[]>();
  const endpoint = side === 'exit' ? 'from' : 'to';
  const opposite = side === 'exit' ? 'to' : 'from';

  for (const plan of plans) {
    const id = plan.edge[endpoint];
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(plan[side]);
  }

  /** Uses the opposite card center to order ports, even when card heights vary. */
  const otherY = ({ edge }: Track) => {
    const box = cards[edge[opposite]];
    return box.y + box.h / 2;
  };

  for (const [id, tracks] of groups) {
    const { y, h } = cards[id];
    tracks.sort((a, b) => otherY(a) - otherY(b));
    // Keep ports away from the card corners, while fitting even very small measured cards.
    const span = h - Math.min(24, h / 2);
    const step = Math.min(TRACK_GAP, span / tracks.length);
    tracks.forEach((track, index) => {
      track.y = y + h / 2 + (index - (tracks.length - 1) / 2) * step;
    });
  }
}

/** Keeps labels on the route and gives each label in a corridor its own row. */
function placeLocalRows(groups: EdgePlan[][], bodyTop: number): number {
  let bottom = bodyTop;
  for (const group of groups) {
    group.sort((a, b) => a.entry.y - b.entry.y);
    let nextRow = bodyTop;
    for (const plan of group) {
      plan.row = Math.max(nextRow + plan.labelHeight / 2, plan.entry.y);
      nextRow = plan.row + plan.labelHeight / 2 + LABEL_GAP;
      bottom = Math.max(bottom, plan.row + plan.labelHeight / 2);
    }
  }
  return bottom;
}

/** Builds a route through the reserved horizontal label row and vertical corridor tracks. */
function buildRoute(plan: EdgePlan, cards: Record<string, Box>, labelX?: number): Route {
  const { edge, columnSpan, exit, entry, row } = plan;
  const source = cards[edge.from];
  const points: Point[] = [{ x: source.x + source.w, y: exit.y }];
  // A port already on the label row needs no bend on that side.
  if (exit.y !== row) points.push({ x: exit.x, y: exit.y }, { x: exit.x, y: row });
  if (entry.y !== row) points.push({ x: entry.x, y: row }, { x: entry.x, y: entry.y });
  points.push({ x: cards[edge.to].x, y: entry.y });
  return {
    columnSpan,
    points,
    path: roundedPath(points),
    label: { x: labelX ?? (exit.x + entry.x) / 2, y: row },
    labelWidth: columnSpan === 1 && cards[edge.to].x > source.x
      ? Math.min(plan.labelWidth, Math.abs(entry.x - exit.x) - LABEL_CLEARANCE)
      : plan.labelWidth,
    labelHeight: plan.labelHeight,
  };
}

/** Lays out a flow model using measured heights or a placeholder for cards awaiting measurement. */
export function layoutHorizontal(model: FlowModel, measure: Measure): LayoutResult {
  const { columns, rank } = rankHorizontally(model);
  // Corridor i sits before column i, with one extra corridor after the last column.
  const corridors = Array.from({ length: columns.length + 1 }, (): Corridor => ({
    exits: [], entries: [], labelWidth: 0, x: 0, width: 0,
  }));
  const adjacentByColumn = columns.map((): EdgePlan[] => []);
  const topRows: EdgePlan[] = [];
  const bottomRows: EdgePlan[] = [];
  const plans: EdgePlan[] = [];

  // Short edges share a corridor. Long edges and loops use rows outside the card area.
  for (const edge of model.edges) {
    const from = rank.get(edge.from);
    const to = rank.get(edge.to);
    if (from === undefined || to === undefined) continue;

    const exit = { edge, x: 0, y: 0 };
    const entry = { edge, x: 0, y: 0 };
    corridors[from + 1].exits.push(exit);
    corridors[to].entries.push(entry);
    // Reserve room for relationship text and a possible walkthrough step badge.
    const measuredWidth = measure(`edge:${edge.id}`);
    const labelWidth = measuredWidth !== undefined && Number.isFinite(measuredWidth) && measuredWidth > 0
      ? measuredWidth
      : Math.min(300, 100 + (edge.label?.length ?? 14) * 8);
    const measuredHeight = measure(`edge-height:${edge.id}`);
    const labelHeight = measuredHeight !== undefined && Number.isFinite(measuredHeight) && measuredHeight > 0
      ? measuredHeight : EDGE_LABEL_HEIGHT;
    const plan = { edge, columnSpan: Math.abs(to - from), exit, entry, labelWidth, labelHeight, row: 0 };
    plans.push(plan);

    if (to === from + 1) {
      corridors[to].labelWidth = Math.max(corridors[to].labelWidth, labelWidth);
      adjacentByColumn[to].push(plan);
    } else {
      corridors[from + 1].labelWidth = Math.max(corridors[from + 1].labelWidth, labelWidth / 2);
      corridors[to].labelWidth = Math.max(corridors[to].labelWidth, labelWidth / 2);
      // Put return edges above the cards and long forward edges below them.
      (to <= from ? topRows : bottomRows).push(plan);
    }
  }

  let width = PADDING;
  for (const [index, corridor] of corridors.entries()) {
    const count = corridor.entries.length + corridor.exits.length;
    const outer = index === 0 || index === columns.length;
    corridor.x = width;
    const base = outer
      ? (count ? Math.max(36, corridor.labelWidth + LABEL_CLEARANCE) : 0)
      : Math.max(92, corridor.labelWidth + LABEL_CLEARANCE);
    corridor.width = base + count * TRACK_GAP;
    width += corridor.width + (index < columns.length ? CARD_WIDTH : 0);
  }
  width += PADDING;

  // Center each stack inside the tallest one and keep the top rows clear of every card.
  const heights = columns.map((column) => column.map(({ id }) => {
    const height = measure(`card:${id}`);
    return height !== undefined && Number.isFinite(height) && height > 0 ? height : 40;
  }));
  const stacks = heights.map((stack) => stack.reduce((sum, height) => sum + height, 0) + (stack.length - 1) * CARD_GAP);
  const tallest = stacks.reduce((max, height) => Math.max(max, height), 0);
  const bodyTop = PADDING + topRows.reduce((sum, plan) => sum + plan.labelHeight + LABEL_GAP, 0);
  const cards: Record<string, Box> = Object.create(null);
  columns.forEach((column, index) => {
    const x = corridors[index].x + corridors[index].width;
    let y = bodyTop + (tallest - stacks[index]) / 2;
    column.forEach(({ id }, row) => {
      const h = heights[index][row];
      cards[id] = { x, y, w: CARD_WIDTH, h };
      y += h + CARD_GAP;
    });
  });

  placePorts(plans, cards, 'exit');
  placePorts(plans, cards, 'entry');

  // Sort each side by port elevation and leave the middle clear for labels.
  for (const { exits, entries, x, width: span } of corridors) {
    exits.sort((a, b) => a.y - b.y);
    entries.sort((a, b) => b.y - a.y);
    exits.forEach((track, index) => { track.x = x + (index + 1) * TRACK_GAP; });
    entries.forEach((track, index) => { track.x = x + span - (index + 1) * TRACK_GAP; });
  }

  const bottomStart = Math.max(bodyTop + tallest, placeLocalRows(adjacentByColumn, bodyTop));
  let top = bodyTop;
  topRows.forEach((plan) => {
    top -= LABEL_GAP + plan.labelHeight / 2;
    plan.row = top;
    top -= plan.labelHeight / 2;
  });
  let bottom = bottomStart;
  bottomRows.forEach((plan) => {
    bottom += LABEL_GAP + plan.labelHeight / 2;
    plan.row = bottom;
    bottom += plan.labelHeight / 2;
  });

  const routes = Object.fromEntries(plans.map((plan) => {
    const from = rank.get(plan.edge.from)!;
    const to = rank.get(plan.edge.to)!;
    // Outside rows can put their label over a card column, clear of vertical corridor tracks.
    const column = to <= from ? from : to > from + 1 ? from + 1 : undefined;
    const corridor = corridors[to];
    const labelX = column !== undefined
      ? plan.labelWidth <= CARD_WIDTH - 4
        ? corridors[column].x + corridors[column].width + CARD_WIDTH / 2 : undefined
      : corridor.x + (corridor.width + (corridor.exits.length - corridor.entries.length) * TRACK_GAP) / 2;
    return [plan.edge.id, buildRoute(plan, cards, labelX)];
  }));
  const height = bottom + PADDING;
  return { cards, routes, width, height };
}
