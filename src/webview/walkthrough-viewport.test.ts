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
    labelHeight: 180,
    path: '',
  };

  it('fits nearby endpoints and the entire routed edge, including its label', () => {
    const nearTarget = { x: 550, y: 80, w: 320, h: 160 };
    const nearRoute: Route = {
      ...route, points: [{ x: 370, y: 160 }, { x: 550, y: 160 }],
      label: { x: 460, y: 160 }, labelWidth: 150, labelHeight: 40,
    };
    const view = walkthroughViewport({ width: 1400, height: 800 }, nearTarget, caller, nearRoute);
    const pad = 64;
    expect(view.zoom).toBeGreaterThanOrEqual(0.65);
    for (const point of [
      caller, { x: caller.x + caller.w, y: caller.y + caller.h },
      nearTarget, { x: nearTarget.x + nearTarget.w, y: nearTarget.y + nearTarget.h },
      ...nearRoute.points,
      { x: nearRoute.label.x - nearRoute.labelWidth / 2, y: nearRoute.label.y - nearRoute.labelHeight / 2 },
      { x: nearRoute.label.x + nearRoute.labelWidth / 2, y: nearRoute.label.y + nearRoute.labelHeight / 2 },
    ]) {
      expect(point.x * view.zoom + view.x).toBeGreaterThanOrEqual(pad - 0.001);
      expect(point.x * view.zoom + view.x).toBeLessThanOrEqual(1400 - pad + 0.001);
      expect(point.y * view.zoom + view.y).toBeGreaterThanOrEqual(pad - 0.001);
      expect(point.y * view.zoom + view.y).toBeLessThanOrEqual(800 - pad + 0.001);
    }
  });

  it('focuses a distant active card instead of zooming the entire relationship to unreadable size', () => {
    const view = walkthroughViewport(size, target, caller, route);
    const targetOnly = walkthroughViewport(size, target);
    expect(view).toEqual(targetOnly);
    expect(view.zoom).toBeGreaterThan(0.4);
    expect((target.x + target.w / 2) * view.zoom + view.x).toBeCloseTo(size.width / 2);
  });

  it('keeps the relationship visible when focusing the target would barely improve the zoom', () => {
    const tallTarget = { x: 410, y: 80, w: 320, h: 800 };
    const nearbyCaller = { x: 50, y: 80, w: 320, h: 800 };
    const view = walkthroughViewport(size, tallTarget, nearbyCaller);
    expect(nearbyCaller.x * view.zoom + view.x).toBeGreaterThanOrEqual(64);
    expect((tallTarget.x + tallTarget.w) * view.zoom + view.x).toBeLessThanOrEqual(size.width - 64);
  });

  it('fits a tall entry card without a caller', () => {
    const view = walkthroughViewport({ width: 200, height: 512 }, target);
    expect(view.zoom).toBeLessThan(0.56);
    expect(target.y * view.zoom + view.y).toBeGreaterThanOrEqual(25);
    expect((target.y + target.h) * view.zoom + view.y).toBeLessThanOrEqual(487);
    expect((target.x + target.w / 2) * view.zoom + view.x).toBeCloseTo(100);
  });
});
