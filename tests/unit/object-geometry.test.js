import { describe, it, expect } from 'vitest';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import {
  getObjectBounds,
  getSelectionBounds,
  hitTestObject,
  hitTestTopObject,
  hitTestHandle,
  doesObjectIntersectMarquee,
  translateObjectPatch,
  computeResizedBounds,
  resizeObjectPatch,
  toLocalPoint,
  toWorldPoint,
} from '../../src/objects/object-geometry.js';

describe('object-geometry', () => {
  it('computes accurate bounds for every supported object type', () => {
    const rect = createBoardObject(OBJECT_TYPES.RECT, { x: 10, y: 20, width: 100, height: 50 });
    expect(getObjectBounds(rect)).toMatchObject({ minX: 10, minY: 20, maxX: 110, maxY: 70, width: 100, height: 50 });

    const line = createBoardObject(OBJECT_TYPES.LINE, { x: 50, y: 80, x2: 10, y2: 20 });
    expect(getObjectBounds(line)).toMatchObject({ minX: 10, minY: 20, maxX: 50, maxY: 80, width: 40, height: 60 });

    const pen = createBoardObject(OBJECT_TYPES.PEN, {
      x: 100,
      y: 100,
      strokeWidth: 4,
      points: [{ x: 0, y: 0 }, { x: 30, y: -10 }, { x: 50, y: 20 }],
    });
    const pb = getObjectBounds(pen);
    expect(pb.minX).toBe(98);
    expect(pb.maxX).toBe(152);
    expect(pb.minY).toBe(88);
    expect(pb.maxY).toBe(122);

    const sticky = createBoardObject(OBJECT_TYPES.STICKY, { x: 0, y: 0, width: 180, height: 140, text: 'Note' });
    expect(getObjectBounds(sticky)).toMatchObject({ width: 180, height: 140, cx: 90, cy: 70 });

    const text = createBoardObject(OBJECT_TYPES.TEXT, { x: 10, y: 10, text: 'Hello\nWorld', fontSize: 20 });
    const tb = getObjectBounds(text);
    expect(tb.width).toBeGreaterThan(40);
    expect(tb.height).toBeGreaterThan(40);
  });

  it('transforms local/world points cleanly under rotation', () => {
    const rect = createBoardObject(OBJECT_TYPES.RECT, {
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      rotation: Math.PI / 2,
    });
    const local = { x: 100, y: 50 };
    const world = toWorldPoint(local, rect);
    expect(world.x).toBeCloseTo(50, 5);
    expect(world.y).toBeCloseTo(100, 5);

    const roundTrip = toLocalPoint(world, rect);
    expect(roundTrip.x).toBeCloseTo(local.x, 5);
    expect(roundTrip.y).toBeCloseTo(local.y, 5);
  });

  it('hit tests filled and unfilled shapes accurately across zoom levels', () => {
    const outlineRect = createBoardObject(OBJECT_TYPES.RECT, {
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      fillColor: 'transparent',
    });
    expect(hitTestObject({ x: 50, y: 50 }, outlineRect, 1)).toBe(false);
    expect(hitTestObject({ x: 0, y: 50 }, outlineRect, 1)).toBe(true);
    // At low zoom (0.25x), tolerance scales up in world space so edges remain clickable.
    expect(hitTestObject({ x: 18, y: 50 }, outlineRect, 0.25)).toBe(true);
    expect(hitTestObject({ x: 18, y: 50 }, outlineRect, 2)).toBe(false);

    const filledEllipse = createBoardObject(OBJECT_TYPES.ELLIPSE, {
      x: 0,
      y: 0,
      width: 100,
      height: 60,
      fillColor: '#dbeafe',
    });
    expect(hitTestObject({ x: 50, y: 30 }, filledEllipse, 1)).toBe(true);
    expect(hitTestObject({ x: 2, y: 2 }, filledEllipse, 1)).toBe(false);
  });

  it('hit tests pen strokes, arrows, and topmost z-order object', () => {
    const pen = createBoardObject(OBJECT_TYPES.PEN, {
      id: 'pen_01',
      x: 0,
      y: 0,
      points: [{ x: 0, y: 0 }, { x: 100, y: 0 }],
    });
    const arrow = createBoardObject(OBJECT_TYPES.ARROW, {
      id: 'arrow_01',
      x: 0,
      y: 0,
      x2: 100,
      y2: 0,
    });
    expect(hitTestObject({ x: 50, y: 4 }, pen, 1)).toBe(true);
    expect(hitTestObject({ x: 50, y: 40 }, pen, 1)).toBe(false);
    expect(hitTestTopObject({ x: 50, y: 2 }, [pen, arrow], 1)?.id).toBe('arrow_01');
  });

  it('detects resize and rotate handles for single and multi selection', () => {
    const rect = createBoardObject(OBJECT_TYPES.RECT, { x: 0, y: 0, width: 100, height: 100 });
    expect(hitTestHandle({ x: 100, y: 100 }, [rect], 1)).toBe('se');
    expect(hitTestHandle({ x: 50, y: -28 }, [rect], 1)).toBe('rotate');

    const rect2 = createBoardObject(OBJECT_TYPES.RECT, { x: 120, y: 0, width: 80, height: 100 });
    // Group selections omit rotate handle
    expect(hitTestHandle({ x: 200, y: 100 }, [rect, rect2], 1)).toBe('se');
    expect(hitTestHandle({ x: 100, y: -28 }, [rect, rect2], 1)).toBeNull();
    expect(getSelectionBounds([rect, rect2])).toMatchObject({ minX: 0, maxX: 200, width: 200 });
  });

  it('supports marquee intersection, translate, and aspect-locked resize', () => {
    const rect = createBoardObject(OBJECT_TYPES.RECT, { x: 10, y: 10, width: 100, height: 50 });
    expect(doesObjectIntersectMarquee(rect, { minX: 50, minY: 20, maxX: 200, maxY: 200 })).toBe(true);
    expect(doesObjectIntersectMarquee(rect, { minX: 200, minY: 200, maxX: 300, maxY: 300 })).toBe(false);

    expect(translateObjectPatch(rect, 25, -5)).toEqual({ x: 35, y: 5 });

    const startBounds = getObjectBounds(rect);
    const nextBounds = computeResizedBounds(startBounds, 'se', 100, 10, true);
    expect(nextBounds.width / nextBounds.height).toBeCloseTo(2, 4);

    const patch = resizeObjectPatch(rect, startBounds, nextBounds);
    expect(patch.width).toBeCloseTo(200, 4);
    expect(patch.height).toBeCloseTo(100, 4);
  });
});
