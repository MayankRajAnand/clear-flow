// Checks where the walkthrough places the caller and target in the visible canvas.
import { describe, expect, it } from 'vitest';
import { walkthroughViewport } from './walkthrough-viewport.ts';

describe('walkthroughViewport', () => {
  const size = { width: 624, height: 512 };
  const caller = { x: 50, y: 80, w: 320, h: 160 };
  const target = { ...caller, x: 610 };

  it('includes both cards at the exact readability threshold', () => {
    const view = walkthroughViewport({ ...size, width: 688 }, { ...target, x: 730 }, caller);
    expect(view.zoom).toBeCloseTo(0.56);
    expect(caller.x * view.zoom + view.x).toBeCloseTo(64);
    expect((730 + target.w) * view.zoom + view.x).toBeCloseTo(688 - 64);
  });

  it('centers a distant target at readable zoom and scales to fit narrow panels without horizontal clipping', () => {
    const standard = walkthroughViewport(size, { ...target, h: 900 }, caller);
    expect(standard.zoom).toBe(0.68);
    expect((target.x + target.w / 2) * standard.zoom + standard.x).toBeCloseTo(size.width / 2);

    const narrow = walkthroughViewport({ width: 200, height: 512 }, target, caller);
    expect(narrow.zoom).toBe(0.46875);
    expect(target.x * narrow.zoom + narrow.x).toBeCloseTo(25);
    expect((target.x + target.w) * narrow.zoom + narrow.x).toBeCloseTo(200 - 25);
    expect((target.y + target.h / 2) * narrow.zoom + narrow.y).toBeCloseTo(256);
  });

  it('frames an entry card without a caller', () => {
    const view = walkthroughViewport(size, target);
    expect(view.zoom).toBe(0.95);
    expect((target.x + target.w / 2) * view.zoom + view.x).toBeCloseTo(size.width / 2);
  });
});
