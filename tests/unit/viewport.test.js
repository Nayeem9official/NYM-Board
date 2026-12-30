import { describe, it, expect } from 'vitest';
import { Viewport, MIN_ZOOM, MAX_ZOOM } from '../../src/canvas/viewport.js';

describe('Viewport', () => {
  it('converts between screen and world coordinates accurately', () => {
    const vp = new Viewport({ offsetX: 100, offsetY: 50, zoom: 2 });

    const world = vp.screenToWorld(200, 150);
    expect(world).toEqual({ x: 50, y: 50 });

    const screen = vp.worldToScreen(world.x, world.y);
    expect(screen).toEqual({ x: 200, y: 150 });
  });

  it('pans offsets by deltas and ignores non-finite values', () => {
    const vp = new Viewport({ offsetX: 10, offsetY: 20, zoom: 1 });
    vp.panBy(15, -5);
    vp.panBy(Number.NaN, Number.POSITIVE_INFINITY);

    expect(vp.getTransform()).toEqual({ offsetX: 25, offsetY: 15, zoom: 1 });
  });

  it('preserves world anchor point when zooming', () => {
    const vp = new Viewport({ offsetX: 0, offsetY: 0, zoom: 1 });
    const before = vp.screenToWorld(300, 200);

    vp.zoomAt(300, 200, 2.5);
    const after = vp.screenToWorld(300, 200);

    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);
    expect(vp.zoom).toBe(2.5);
  });

  it('clamps zoom inside supported range', () => {
    const vp = new Viewport();
    vp.zoomAt(0, 0, 99);
    expect(vp.zoom).toBe(MAX_ZOOM);

    vp.zoomAt(0, 0, 0.001);
    expect(vp.zoom).toBe(MIN_ZOOM);
  });

  it('resets zoom and centers origin', () => {
    const vp = new Viewport({ offsetX: -400, offsetY: 300, zoom: 2 });
    vp.reset(1000, 600);

    expect(vp.getTransform()).toEqual({ offsetX: 500, offsetY: 300, zoom: 1 });
  });
});
