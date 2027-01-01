import { describe, it, expect, vi } from 'vitest';
import {
  computeSmartAlignmentGuides,
  getObjectBounds,
  getQuickCreateHandles,
  hitTestQuickCreateHandle,
  buildQuickCreatePlacement,
  isQuickCreateEligible,
  QUICK_CREATE_GAP_PX,
} from '../../src/objects/object-geometry.js';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { AppState } from '../../src/app/app-state.js';
import { Viewport } from '../../src/canvas/viewport.js';
import { CanvasRenderer } from '../../src/canvas/canvas-renderer.js';
import {
  InteractionController,
  createQuickCreatePair,
} from '../../src/tools/interaction-controller.js';

function createMockCanvas(width = 800, height = 600) {
  const listeners = new Map();
  const makeCtx = () => ({
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    rotate: vi.fn(),
    setLineDash: vi.fn(),
    quadraticCurveTo: vi.fn(),
    measureText: () => ({ width: 40 }),
    fillText: vi.fn(),
  });
  return {
    width,
    height,
    dataset: {},
    parentElement: null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width, height }),
    getContext: () => makeCtx(),
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
    setPointerCapture: () => {},
    releasePointerCapture: () => {},
    hasPointerCapture: () => false,
    _listeners: listeners,
  };
}

describe('Smart Alignment & Snap Guides (Move & Resize)', () => {
  it('snaps center-X and center-Y within 6px threshold and returns crisp guide coordinates', () => {
    const target = createBoardObject(OBJECT_TYPES.RECT, {
      id: 'target_1',
      x: 100,
      y: 100,
      width: 120,
      height: 80,
    }); // cx=160, cy=140

    const movingBounds = getObjectBounds(
      createBoardObject(OBJECT_TYPES.RECT, {
        id: 'moving_1',
        x: 124, // cx=164 (+4px from target cx=160); edges 124/204 are far from 100/220
        y: 255, // top=255, cy=295
        width: 80,
        height: 80,
      }),
    );

    const res = computeSmartAlignmentGuides(movingBounds, [target], {
      tolerance: 6,
      excludeIds: new Set(['moving_1']),
    });
    expect(res.dx).toBe(-4);
    expect(res.dy).toBe(0);
    expect(res.guides).toHaveLength(1);
    expect(res.guides[0].orientation).toBe('vertical');
    expect(res.guides[0].pos).toBe(160);

    // Outside 6px threshold -> no snap
    const farBounds = getObjectBounds(
      createBoardObject(OBJECT_TYPES.RECT, {
        id: 'moving_far',
        x: 128, // cx=168 (+8px > 6px)
        y: 255,
        width: 80,
        height: 80,
      }),
    );
    const farRes = computeSmartAlignmentGuides(farBounds, [target], {
      tolerance: 6,
      excludeIds: new Set(['moving_far']),
    });
    expect(farRes.dx).toBe(0);
    expect(farRes.guides).toHaveLength(0);
  });

  it('snaps only the active dragged edge(s) when resizing so anchored opposite edges stay fixed', () => {
    const target = createBoardObject(OBJECT_TYPES.STICKY, {
      id: 'align_target',
      x: 300,
      y: 80,
      width: 140,
      height: 120,
    }); // maxX=440, minY=80, maxY=200

    // Resizing the right edge (maxX=297, 3px from target minX=300), even though minX is also near something
    const resizingBounds = getObjectBounds(
      createBoardObject(OBJECT_TYPES.RECT, {
        id: 'resizing_1',
        x: 50,
        y: 84, // minY=84 (4px from target minY=80), maxY=196 (4px from target maxY=200)
        width: 247, // maxX=297 (3px from target minX=300)
        height: 112,
      }),
    );

    const res = computeSmartAlignmentGuides(resizingBounds, [target], {
      tolerance: 6,
      excludeIds: new Set(['resizing_1']),
      activeEdgesX: ['maxX'],
      activeEdgesY: ['maxY'],
    });

    expect(res.dx).toBe(3); // maxX 297 -> 300
    expect(res.dy).toBe(4); // maxY 196 -> 200
    expect(res.guides).toHaveLength(2);
    expect(res.guides.find((g) => g.orientation === 'vertical')?.pos).toBe(300);
    expect(res.guides.find((g) => g.orientation === 'horizontal')?.pos).toBe(200);
  });

  it('renders alignment guides on the dedicated overlay canvas layer without forcing main board redraws', () => {
    const origWindow = globalThis.window;
    const origRO = globalThis.ResizeObserver;
    const mainCanvas = createMockCanvas(800, 600);
    const overlayCanvas = createMockCanvas(800, 600);
    let rafQueue = [];

    try {
      globalThis.window = {
        devicePixelRatio: 1,
        requestAnimationFrame: (cb) => {
          rafQueue.push(cb);
          return rafQueue.length;
        },
        cancelAnimationFrame: () => {},
      };
      globalThis.ResizeObserver = class {
        observe() {}
        disconnect() {}
      };
      const store = new DocStore('overlay-guides-room');
      const renderer = new CanvasRenderer({
        canvas: mainCanvas,
        overlayCanvas,
        viewport: new Viewport(),
        docStore: store,
      });

      // Flush initial render
      while (rafQueue.length) rafQueue.shift()();
      const baseBoardRenders = renderer.lastRenderStats.boardRenderCount;
      const baseOverlayRenders = renderer.lastRenderStats.cursorRenderCount;

      renderer.setOverlay({
        alignmentGuides: [{ orientation: 'vertical', pos: 120, start: 0, end: 300 }],
      });
      while (rafQueue.length) rafQueue.shift()();

      expect(renderer.lastRenderStats.boardRenderCount).toBe(baseBoardRenders);
      expect(renderer.lastRenderStats.cursorRenderCount).toBe(baseOverlayRenders + 1);

      // Clearing guides updates overlay immediately and leaves board untouched
      renderer.setOverlay({ alignmentGuides: [] });
      while (rafQueue.length) rafQueue.shift()();
      expect(renderer.lastRenderStats.boardRenderCount).toBe(baseBoardRenders);
      expect(renderer.lastRenderStats.cursorRenderCount).toBe(baseOverlayRenders + 2);

      renderer.destroy();
      store.destroy();
    } finally {
      globalThis.window = origWindow;
      globalThis.ResizeObserver = origRO;
    }
  });
});

describe('Quick-Create Connector Handles (+ Buttons)', () => {
  it('places 4 cardinal + handles only on single unlocked shapes/sticky notes and hit-tests accurately', () => {
    const rect = createBoardObject(OBJECT_TYPES.RECT, {
      id: 'node_1',
      x: 100,
      y: 100,
      width: 140,
      height: 80,
    });
    const lockedRect = { ...rect, id: 'locked_1', locked: true };
    const line = createBoardObject(OBJECT_TYPES.LINE, {
      id: 'line_1',
      x: 0,
      y: 0,
      x2: 100,
      y2: 0,
    });

    expect(isQuickCreateEligible(rect)).toBe(true);
    expect(isQuickCreateEligible(lockedRect)).toBe(false);
    expect(isQuickCreateEligible(line)).toBe(false);

    const handles = getQuickCreateHandles(rect, 1);
    expect(handles.map((h) => h.direction)).toEqual(['top', 'right', 'bottom', 'left']);

    for (const h of handles) {
      expect(hitTestQuickCreateHandle({ x: h.x, y: h.y }, [rect], 1)).toBe(h.direction);
    }
    expect(hitTestQuickCreateHandle({ x: handles[1].x, y: handles[1].y }, [rect, lockedRect], 1)).toBeNull();
    expect(hitTestQuickCreateHandle({ x: handles[1].x, y: handles[1].y }, [lockedRect], 1)).toBeNull();
  });

  it('creates a matching node 160px away with a bound arrow in every direction', () => {
    const source = createBoardObject(OBJECT_TYPES.STICKY, {
      id: 'src_sticky',
      x: 200,
      y: 200,
      width: 180,
      height: 140,
      fillColor: '#fef3c7',
      strokeColor: '#1e293b',
      text: 'Parent idea',
    });

    const right = buildQuickCreatePlacement(source, 'right');
    expect(right.x - (source.x + source.width)).toBe(QUICK_CREATE_GAP_PX);
    expect(right.sourceAnchor).toBe('right');
    expect(right.targetAnchor).toBe('left');

    const left = buildQuickCreatePlacement(source, 'left');
    expect(source.x - (left.x + left.width)).toBe(QUICK_CREATE_GAP_PX);
    expect(left.sourceAnchor).toBe('left');
    expect(left.targetAnchor).toBe('right');

    const top = buildQuickCreatePlacement(source, 'top');
    expect(source.y - (top.y + top.height)).toBe(QUICK_CREATE_GAP_PX);
    expect(top.sourceAnchor).toBe('top');
    expect(top.targetAnchor).toBe('bottom');

    const bottom = buildQuickCreatePlacement(source, 'bottom');
    expect(bottom.y - (source.y + source.height)).toBe(QUICK_CREATE_GAP_PX);
    expect(bottom.sourceAnchor).toBe('bottom');
    expect(bottom.targetAnchor).toBe('top');

    const pair = createQuickCreatePair(source, 'right');
    expect(pair.node.type).toBe(OBJECT_TYPES.STICKY);
    expect(pair.node.text).toBe('');
    expect(pair.arrow.type).toBe(OBJECT_TYPES.ARROW);
    expect(pair.arrow.startAnchor).toEqual({ objectId: source.id, anchor: 'right' });
    expect(pair.arrow.endAnchor).toEqual({ objectId: pair.node.id, anchor: 'left' });
  });

  it('clicking a + handle commits both node and arrow in a single Y.UndoManager transaction and selects + edits sticky', () => {
    const canvas = createMockCanvas(1000, 700);
    const viewport = new Viewport();
    const store = new DocStore('qc-room');
    const source = createBoardObject(OBJECT_TYPES.STICKY, {
      id: 's_root',
      x: 100,
      y: 100,
      width: 160,
      height: 120,
      fillColor: '#fef3c7',
      strokeColor: '#1e293b',
      text: 'Start',
    });
    store.addObject(source);

    const appState = new AppState({ roomId: 'qc-room' });
    appState.update({ selectedIds: [source.id], activeTool: 'select' });

    const beginEditSpy = vi.fn();
    const overlayUpdates = [];
    const controller = new InteractionController({
      canvas,
      viewport,
      docStore: store,
      appState,
      renderer: {
        setOverlay: (patch) => overlayUpdates.push(patch),
        requestRender: () => {},
        getVisibleObjects: (list) => list,
      },
      callbacks: {
        onSetPanning: () => {},
        onViewportChanged: () => {},
        onBeginTextEdit: beginEditSpy,
      },
    });

    const rightHandle = getQuickCreateHandles(source, viewport.zoom).find((h) => h.direction === 'right');
    const screenPt = viewport.worldToScreen(rightHandle.x, rightHandle.y);

    controller._handlePointerDown({
      button: 0,
      pointerId: 1,
      pointerType: 'mouse',
      clientX: screenPt.x,
      clientY: screenPt.y,
      shiftKey: false,
    });

    const objs = store.getAllObjects();
    expect(objs).toHaveLength(3); // root + new sticky + bound arrow
    const newSticky = objs.find((o) => o.type === OBJECT_TYPES.STICKY && o.id !== source.id);
    const arrow = objs.find((o) => o.type === OBJECT_TYPES.ARROW);
    expect(newSticky).toBeTruthy();
    expect(arrow).toBeTruthy();
    expect(arrow.startAnchor).toEqual({ objectId: source.id, anchor: 'right' });
    expect(arrow.endAnchor).toEqual({ objectId: newSticky.id, anchor: 'left' });
    expect(newSticky.x - (source.x + source.width)).toBe(160);
    expect(appState.get('selectedIds')).toEqual([newSticky.id]);
    expect(beginEditSpy).toHaveBeenCalledWith(newSticky.id, true);

    // Single undo removes BOTH the newly created node and its connector together
    store.undo();
    expect(store.getAllObjects().map((o) => o.id)).toEqual([source.id]);

    // Single redo restores BOTH together
    store.redo();
    expect(store.getAllObjects()).toHaveLength(3);

    controller.destroy();
    store.destroy();
  });
});
