import type { Box, Route } from '../graph/layout/horizontal-layout.ts';

const READABLE_ZOOM = 0.65;
const MIN_FOCUS_IMPROVEMENT = 1.2;

/** Fit the relationship, or focus just the target when that is substantially more readable. */
export function walkthroughViewport(
  size: { width: number; height: number },
  target: Box,
  caller = target,
  route?: Route,
) {
  const pad = Math.min(64, size.width / 8, size.height / 8);
  let left = Math.min(caller.x, target.x);
  let top = Math.min(caller.y, target.y);
  let right = Math.max(caller.x + caller.w, target.x + target.w);
  let bottom = Math.max(caller.y + caller.h, target.y + target.h);
  if (route) {
    for (const point of route.points) {
      left = Math.min(left, point.x);
      right = Math.max(right, point.x);
      top = Math.min(top, point.y);
      bottom = Math.max(bottom, point.y);
    }
    left = Math.min(left, route.label.x - route.labelWidth / 2);
    right = Math.max(right, route.label.x + route.labelWidth / 2);
    top = Math.min(top, route.label.y - route.labelHeight / 2);
    bottom = Math.max(bottom, route.label.y + route.labelHeight / 2);
  }
  const fit = (left: number, top: number, right: number, bottom: number) => {
    const zoom = Math.min(0.95, (size.width - 2 * pad) / (right - left), (size.height - 2 * pad) / (bottom - top));
    return {
      x: size.width / 2 - (left + right) / 2 * zoom,
      y: size.height / 2 - (top + bottom) / 2 * zoom,
      zoom,
    };
  };
  const relationship = fit(left, top, right, bottom);
  const active = fit(target.x, target.y, target.x + target.w, target.y + target.h);
  if (relationship.zoom < READABLE_ZOOM && active.zoom >= relationship.zoom * MIN_FOCUS_IMPROVEMENT) return active;
  return relationship;
}
