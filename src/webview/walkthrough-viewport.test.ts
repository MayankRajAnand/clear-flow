import { describe, expect, it } from 'vitest';
import type { Route } from '../graph/layout/horizontal-layout.ts';
import { walkthroughViewport } from './walkthrough-viewport.ts';

describe('walkthroughViewport', () => {
  const size = { width: 624, height: 512 };
  const caller = { x: 50, y: 80, w: 320, h: 160 };
  const target = { x: 1610, y: 80, w: 320, h: 900 };
  const route: Route = {
    columnSpan: 3,
    points: [{ x: 370, y: 160 }, { x: 400, y: 1200 }, { x: 1610, y: 1200 }],
    label: { x: 1000, y: 1200 },
    labelWidth: 250,
    path: '',
  };

  it('fits distant endpoints and the entire routed edge, including its label', () => {
    const view = walkthroughViewport(size, target, caller, route);
    const pad = 64;
    expect(view.zoom).toBeLessThan(0.56);
    for (const point of [
      caller, { x: caller.x + caller.w, y: caller.y + caller.h },
      target, { x: target.x + target.w, y: target.y + target.h },
      ...route.points,
      { x: route.label.x - route.labelWidth / 2, y: route.label.y - 12 },
      { x: route.label.x + route.labelWidth / 2, y: route.label.y + 12 },
    ]) {
      expect(point.x * view.zoom + view.x).toBeGreaterThanOrEqual(pad - 0.001);
      expect(point.x * view.zoom + view.x).toBeLessThanOrEqual(size.width - pad + 0.001);
      expect(point.y * view.zoom + view.y).toBeGreaterThanOrEqual(pad - 0.001);
      expect(point.y * view.zoom + view.y).toBeLessThanOrEqual(size.height - pad + 0.001);
    }
  });

  it('fits a tall entry card without a caller', () => {
    const view = walkthroughViewport({ width: 200, height: 512 }, target);
    expect(view.zoom).toBeLessThan(0.56);
    expect(target.y * view.zoom + view.y).toBeGreaterThanOrEqual(25);
    expect((target.y + target.h) * view.zoom + view.y).toBeLessThanOrEqual(487);
    expect((target.x + target.w / 2) * view.zoom + view.x).toBeCloseTo(100);
  });
});
