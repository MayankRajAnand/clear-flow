// flow-canvas.tsx chooses the active walkthrough step and passes in the panel size
// and the positions and sizes of the target card and its caller, when available.
// This file returns the pan position and zoom for that step. It frames both cards
// when they fit at a readable zoom, or centers the target card on its own.
import type { Box } from '../graph/layout/horizontal-layout.ts';

/** Fit both cards when readable, otherwise center the target at a readable zoom. */
export function walkthroughViewport(size: { width: number; height: number }, target: Box, caller = target) {
  const pad = Math.min(64, size.width / 8, size.height / 8);
  const width = size.width - 2 * pad;
  const height = size.height - 2 * pad;
  const left = Math.min(caller.x, target.x);
  const top = Math.min(caller.y, target.y);
  const right = Math.max(caller.x + caller.w, target.x + target.w);
  const bottom = Math.max(caller.y + caller.h, target.y + target.h);
  const pairZoom = Math.min(0.95, width / (right - left), height / (bottom - top));
  const fitsPair = pairZoom >= 0.56;
  const targetZoom = Math.min(0.92, width / target.w, Math.max(0.68, height / target.h));
  const zoom = fitsPair ? pairZoom : targetZoom;
  const centerX = fitsPair ? (left + right) / 2 : target.x + target.w / 2;
  const centerY = fitsPair ? (top + bottom) / 2 : target.y + target.h / 2;
  return { x: size.width / 2 - centerX * zoom, y: size.height / 2 - centerY * zoom, zoom };
}
