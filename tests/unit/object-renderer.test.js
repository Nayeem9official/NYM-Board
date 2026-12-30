import { describe, it, expect, vi } from 'vitest';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import { renderObject, renderSelectionOverlay } from '../../src/canvas/object-renderer.js';

function createMockContext() {
  return {
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    scale: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    arcTo: vi.fn(),
    ellipse: vi.fn(),
    quadraticCurveTo: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    strokeRect: vi.fn(),
    fillRect: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn(() => ({ width: 40 })),
    setLineDash: vi.fn(),
    globalAlpha: 1,
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    font: '',
    textBaseline: 'alphabetic',
    textAlign: 'left',
    shadowColor: '',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
  };
}

describe('object-renderer', () => {
  it('renders every board object type including rotation without errors', () => {
    const ctx = createMockContext();
    const objects = [
      createBoardObject(OBJECT_TYPES.PEN, { x: 0, y: 0, points: [{ x: 0, y: 0 }, { x: 10, y: 5 }, { x: 20, y: 15 }] }),
      createBoardObject(OBJECT_TYPES.RECT, { x: 10, y: 10, width: 80, height: 40, fillColor: '#dbeafe', rotation: 0.3 }),
      createBoardObject(OBJECT_TYPES.ELLIPSE, { x: 20, y: 20, width: 60, height: 60, fillColor: '#d1fae5' }),
      createBoardObject(OBJECT_TYPES.LINE, { x: 0, y: 0, x2: 100, y2: 50 }),
      createBoardObject(OBJECT_TYPES.ARROW, { x: 0, y: 50, x2: 100, y2: 100 }),
      createBoardObject(OBJECT_TYPES.TEXT, { x: 15, y: 15, text: 'Hello\nNYM' }),
      createBoardObject(OBJECT_TYPES.STICKY, { x: 40, y: 40, width: 180, height: 140, text: 'Sticky note wrapping test' }),
    ];

    for (const obj of objects) {
      renderObject(ctx, obj);
    }

    expect(ctx.save).toHaveBeenCalledTimes(objects.length + 2);
    expect(ctx.rotate).toHaveBeenCalledTimes(1);
    expect(ctx.fillText).toHaveBeenCalled();
    expect(ctx.ellipse).toHaveBeenCalledTimes(1);
  });

  it('renders single selection, multi-selection, hover, eraser, and marquee overlays', () => {
    const ctx = createMockContext();
    const r1 = createBoardObject(OBJECT_TYPES.RECT, { x: 0, y: 0, width: 100, height: 50 });
    const r2 = createBoardObject(OBJECT_TYPES.RECT, { x: 120, y: 0, width: 80, height: 50 });

    renderSelectionOverlay(ctx, { selectedObjects: [r1], hoveredObject: r2, eraserMode: true, marquee: null }, 1);
    renderSelectionOverlay(
      ctx,
      { selectedObjects: [r1, r2], hoveredObject: null, eraserMode: false, marquee: { minX: 0, minY: 0, width: 50, height: 50 } },
      2,
    );

    expect(ctx.strokeRect).toHaveBeenCalled();
    expect(ctx.fillRect).toHaveBeenCalled();
    expect(ctx.setLineDash).toHaveBeenCalled();
  });
});
