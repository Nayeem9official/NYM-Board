import { describe, expect, it, vi } from 'vitest';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { AppState } from '../../src/app/app-state.js';
import { Viewport } from '../../src/canvas/viewport.js';
import { InteractionController } from '../../src/tools/interaction-controller.js';
import { TOOLS } from '../../src/tools/tool-constants.js';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import {
  computeCascadedInsertCenter,
  getObjectBounds,
  getQuickCreateHandles,
  getTransformHandles,
  hitTestHandle,
  hitTestQuickCreateHandle,
} from '../../src/objects/object-geometry.js';
import { instantiateTemplate } from '../../src/templates/presets.js';
import { mermaidToBoardObjects } from '../../src/templates/mermaid-importer.js';
import workerEntry, { handleGenerateDiagram } from '../../worker/signaling.js';
import { AI_MAX_TOKENS } from '../../worker/constants.js';

function createMockCanvas() {
  const listeners = new Map();
  return {
    dataset: {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0;
    },
    totalListenerCount() {
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 1280, height: 720 };
    },
    setPointerCapture() {},
    hasPointerCapture() {
      return false;
    },
    releasePointerCapture() {},
  };
}

function createMockRenderer(docStore) {
  let lastOverlay = {};
  return {
    width: 1280,
    height: 720,
    overlayCtx: {},
    get lastOverlay() {
      return lastOverlay;
    },
    setOverlay(patch) {
      lastOverlay = { ...lastOverlay, ...patch };
    },
    getVisibleObjects(list) {
      return list || docStore.getAllObjects();
    },
    requestRender() {},
  };
}

describe('Post-feature integration audit edge cases', () => {
  it('mobile touch quick-create (+) hit targets are generous (22px) without overlapping resize or rotate handles', () => {
    const rect = createBoardObject(OBJECT_TYPES.RECT, {
      id: 'rect_touch_1',
      x: 100,
      y: 100,
      width: 160,
      height: 100,
      fillColor: '#ffffff',
      strokeColor: '#1e293b',
    });

    const zoom = 1;
    const qcHandles = getQuickCreateHandles(rect, zoom);
    const bounds = getObjectBounds(rect);
    const tfHandles = getTransformHandles(bounds, zoom, true);

    const rightQc = qcHandles.find((h) => h.direction === 'right');
    const topQc = qcHandles.find((h) => h.direction === 'top');

    // Touch hit-target accepts taps 20px away from '+' center (40px+ finger target)
    expect(hitTestQuickCreateHandle({ x: rightQc.x + 20, y: rightQc.y }, [rect], zoom, { touch: true })).toBe('right');
    // Mouse hit-target remains crisp and rejects 20px miss
    expect(hitTestQuickCreateHandle({ x: rightQc.x + 20, y: rightQc.y }, [rect], zoom, { touch: false })).toBe(null);

    // Zero overlap between resize handle 'e' (10px radius) and touch '+' handle 'right' (22px radius)
    expect(Math.hypot(rightQc.x - tfHandles.e.x, rightQc.y - tfHandles.e.y)).toBeGreaterThan(32);
    // Zero overlap between rotate handle (10px radius) and touch '+' handle 'top' (22px radius)
    expect(Math.hypot(topQc.x - tfHandles.rotate.x, topQc.y - tfHandles.rotate.y)).toBeGreaterThan(32);

    // Tapping exactly on the 'e' resize handle hits resize, NOT quick-create
    expect(hitTestHandle(tfHandles.e, [rect], zoom)).toBe('e');
    expect(hitTestQuickCreateHandle(tfHandles.e, [rect], zoom, { touch: true })).toBe(null);
  });

  it('hides quick-create (+) handles and alignment guides during Follow-User Spotlight Mode, pan, and pinch-zoom', () => {
    const docStore = new DocStore('audit-follow');
    const node = createBoardObject(OBJECT_TYPES.RECT, {
      id: 'node_1',
      x: 200,
      y: 200,
      width: 140,
      height: 80,
      fillColor: '#eff6ff',
      strokeColor: '#2563eb',
    });
    docStore.addObject(node);

    const appState = new AppState({ roomId: 'audit-follow' });
    appState.update({ activeTool: TOOLS.SELECT, selectedIds: [node.id] });
    const viewport = new Viewport();
    const canvas = createMockCanvas();
    const renderer = createMockRenderer(docStore);

    const controller = new InteractionController({
      canvas,
      viewport,
      renderer,
      docStore,
      appState,
      callbacks: {
        onSetPanning: () => {},
        onBeginTextEdit: () => {},
        onCommitTextEdit: () => {},
        onViewportChanged: () => {},
      },
    });

    // Normal edit mode: quick-create visible
    controller.syncSelectionOverlay();
    expect(renderer.lastOverlay.showQuickCreate).toBe(true);
    expect(renderer.lastOverlay.isFollowing).toBe(false);

    // Enter Follow-User mode: quick-create must hide and taps on '+' must NOT create objects
    appState.update({ followingPeerId: 'peer_host_1', followingPeerName: 'Host' });
    controller.syncSelectionOverlay();
    expect(renderer.lastOverlay.showQuickCreate).toBe(false);
    expect(renderer.lastOverlay.isFollowing).toBe(true);

    const rightQc = getQuickCreateHandles(node, viewport.zoom).find((h) => h.direction === 'right');
    const screenPt = viewport.worldToScreen(rightQc.x, rightQc.y);
    controller._handlePointerDown({ button: 0, pointerId: 1, pointerType: 'touch', clientX: screenPt.x, clientY: screenPt.y });
    controller._handlePointerUp({ pointerId: 1 });
    expect(docStore.getObjectCount()).toBe(1);

    // Exit follow mode and verify pan / two-finger pinch hide overlays and clear cleanly on release
    appState.update({ followingPeerId: null, followingPeerName: '' });
    controller.syncSelectionOverlay();
    expect(renderer.lastOverlay.showQuickCreate).toBe(true);

    controller._handlePointerDown({ button: 0, pointerId: 10, pointerType: 'touch', clientX: 100, clientY: 100 });
    controller._handlePointerDown({ button: 0, pointerId: 11, pointerType: 'touch', clientX: 220, clientY: 100 });
    expect(renderer.lastOverlay.isDragging).toBe(true);
    expect(renderer.lastOverlay.alignmentGuides).toEqual([]);
    controller._handlePointerUp({ pointerId: 11 });
    expect(renderer.lastOverlay.isDragging).toBe(false);
    controller._handlePointerUp({ pointerId: 10 });

    // Clean listener teardown on destroy()
    controller.destroy();
    expect(canvas.totalListenerCount()).toBe(0);
    docStore.destroy();
  });

  it('prevents resizing/rotating an unlocked shape from mutating a locked connected arrow', () => {
    const docStore = new DocStore('audit-locked-arrow');
    const box = createBoardObject(OBJECT_TYPES.RECT, {
      id: 'box_free',
      x: 100,
      y: 100,
      width: 140,
      height: 80,
      fillColor: '#ffffff',
      strokeColor: '#1e293b',
    });
    const lockedArrow = createBoardObject(OBJECT_TYPES.ARROW, {
      id: 'arrow_locked',
      x: 240,
      y: 140,
      x2: 420,
      y2: 140,
      strokeColor: '#475569',
      fillColor: 'transparent',
      strokeWidth: 2,
      locked: true,
      startAnchor: { objectId: 'box_free', anchor: 'right' },
    });
    docStore.addObjects([box, lockedArrow]);

    const appState = new AppState({ roomId: 'audit-locked-arrow' });
    appState.update({ activeTool: TOOLS.SELECT, selectedIds: [box.id] });
    const viewport = new Viewport();
    const canvas = createMockCanvas();
    const renderer = createMockRenderer(docStore);
    const controller = new InteractionController({
      canvas,
      viewport,
      renderer,
      docStore,
      appState,
      callbacks: {
        onSetPanning: () => {},
        onBeginTextEdit: () => {},
        onCommitTextEdit: () => {},
        onViewportChanged: () => {},
      },
    });

    const tf = getTransformHandles(getObjectBounds(box), 1, true);
    controller._handlePointerDown({ button: 0, pointerId: 1, pointerType: 'mouse', clientX: tf.e.x, clientY: tf.e.y });
    controller._handlePointerMove({ pointerId: 1, clientX: tf.e.x + 60, clientY: tf.e.y, shiftKey: true });
    controller._handlePointerUp({ pointerId: 1 });

    // Box resized, locked arrow stayed completely untouched
    expect(docStore.getObject('box_free').width).toBeCloseTo(200, 0);
    expect(docStore.getObject('arrow_locked').x).toBe(240);
    expect(docStore.getObject('arrow_locked').y).toBe(140);

    controller.destroy();
    docStore.destroy();
  });

  it('cascades repeated template and Mermaid insertions so they never stack invisibly and respects locked objects', () => {
    const docStore = new DocStore('audit-cascade');
    const lockedNote = createBoardObject(OBJECT_TYPES.STICKY, {
      id: 'locked_note_1',
      x: 50,
      y: 50,
      text: 'Do not overwrite',
      locked: true,
    });
    docStore.addObject(lockedNote);

    const firstTpl = instantiateTemplate('kanban-board', { centerX: 0, centerY: 0 });
    docStore.addObjects(firstTpl.objects);

    const secondCenter = computeCascadedInsertCenter({ x: 0, y: 0 }, docStore.getAllObjects());
    expect(secondCenter.x).toBe(36);
    expect(secondCenter.y).toBe(36);

    const secondTpl = instantiateTemplate('kanban-board', {
      centerX: secondCenter.x,
      centerY: secondCenter.y,
    });
    docStore.addObjects(secondTpl.objects);

    // Single undo removes only the second template while keeping first template + locked note intact
    docStore.undo();
    expect(docStore.getObjectCount()).toBe(1 + firstTpl.objects.length);
    expect(docStore.getObject('locked_note_1').locked).toBe(true);
    expect(docStore.getObject('locked_note_1').text).toBe('Do not overwrite');

    // Mermaid insertion also inserts cleanly in one undo transaction without touching locked note
    const mermaidRes = mermaidToBoardObjects('flowchart LR\nA[In] --> B[Out]', { centerX: 100, centerY: 100 });
    docStore.addObjects(mermaidRes.objects);
    expect(docStore.getObjectCount()).toBe(1 + firstTpl.objects.length + mermaidRes.objects.length);
    docStore.undo();
    expect(docStore.getObjectCount()).toBe(1 + firstTpl.objects.length);

    docStore.destroy();
  });

  it('caps Workers AI max_tokens at 350 and returns friendly 429/503 responses advising manual Mermaid paste without affecting DO signaling', async () => {
    expect(AI_MAX_TOKENS).toBeLessThanOrEqual(350);

    const quotaRun = vi.fn().mockRejectedValue(Object.assign(new Error('Daily free neuron quota exceeded (3036)'), { code: '3036' }));
    const quotaRes = await handleGenerateDiagram(
      new Request('https://worker.test/api/generate-diagram', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Checkout flow' }),
      }),
      { AI: { run: quotaRun } },
    );
    expect(quotaRes.status).toBe(429);
    expect(Number(quotaRes.headers.get('Retry-After'))).toBeGreaterThan(0);
    const quotaBody = await quotaRes.json();
    expect(quotaBody.error).toContain('Import Mermaid');
    expect(quotaBody.error).not.toContain('3036');

    const unavailableRun = vi.fn().mockRejectedValue(Object.assign(new Error('Upstream capacity unavailable'), { status: 503 }));
    const unavailableRes = await handleGenerateDiagram(
      new Request('https://worker.test/api/generate-diagram', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Auth flow' }),
      }),
      { AI: { run: unavailableRun } },
    );
    expect(unavailableRes.status).toBe(503);
    const unavailableBody = await unavailableRes.json();
    expect(unavailableBody.error).toContain('Import Mermaid');

    // Verify /api/generate-diagram never invokes SIGNALING_ROOM Durable Object binding
    const doGet = vi.fn();
    const res = await workerEntry.fetch(
      new Request('https://worker.test/api/generate-diagram', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://nym-board.pages.dev',
          'CF-Connecting-IP': '198.51.100.99',
        },
        body: JSON.stringify({ prompt: 'Cache layer' }),
      }),
      {
        ALLOWED_ORIGINS: 'https://nym-board.pages.dev',
        AI: { run: vi.fn().mockResolvedValue({ response: 'flowchart TD\nA[App] --> B[Cache]' }) },
        SIGNALING_ROOM: { get: doGet, idFromName: vi.fn() },
      },
    );
    expect(res.status).toBe(200);
    expect(doGet).not.toHaveBeenCalled();
  });
});
