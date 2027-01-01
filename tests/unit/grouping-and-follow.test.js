import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import { sanitizeBoardObject, validateBoardObject } from '../../src/utils/validation.js';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { AppState } from '../../src/app/app-state.js';
import { Viewport } from '../../src/canvas/viewport.js';
import { InteractionController } from '../../src/tools/interaction-controller.js';
import { AwarenessStore, DEFAULT_VIEWPORT_THROTTLE_MS } from '../../src/collaboration/awareness.js';
import {
  createEnvelope,
  MESSAGE_TYPES,
  validateProtocolMessage,
} from '../../src/collaboration/message-protocol.js';
import {
  FollowController,
  viewportToWorldCenter,
  worldCenterToViewportOffset,
} from '../../src/canvas/follow-controller.js';

function createMockCanvas(width = 1000, height = 700) {
  const listeners = new Map();
  return {
    width,
    height,
    dataset: {},
    parentElement: null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width, height }),
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
    setPointerCapture: () => {},
    releasePointerCapture: () => {},
    hasPointerCapture: () => false,
    _listeners: listeners,
  };
}

describe('Object Grouping & Ungrouping', () => {
  it('validates and preserves optional groupId in schema and sanitizer', () => {
    const grouped = createBoardObject(OBJECT_TYPES.RECT, {
      id: 'rect_grp_1',
      x: 10,
      y: 20,
      width: 100,
      height: 60,
      groupId: 'grp_alpha_1',
    });
    expect(grouped.groupId).toBe('grp_alpha_1');
    expect(validateBoardObject(grouped).valid).toBe(true);
    expect(sanitizeBoardObject({ ...grouped, extraProp: 'drop' }).groupId).toBe('grp_alpha_1');

    const bad = { ...grouped, groupId: 'bad id with spaces!!' };
    expect(validateBoardObject(bad).valid).toBe(false);
    expect(sanitizeBoardObject(bad).groupId).toBeUndefined();
  });

  it('groups and ungroups objects in single Yjs UndoManager transactions', () => {
    const store = new DocStore('group-tx-room');
    const a = createBoardObject(OBJECT_TYPES.RECT, { id: 'obj_a', x: 0, y: 0, width: 80, height: 60 });
    const b = createBoardObject(OBJECT_TYPES.ELLIPSE, { id: 'obj_b', x: 120, y: 0, width: 80, height: 60 });
    const c = createBoardObject(OBJECT_TYPES.RECT, { id: 'obj_c', x: 240, y: 0, width: 80, height: 60, locked: true });
    store.addObjects([a, b, c]);

    // Single object or locked-only cannot be grouped
    expect(store.groupObjects([a.id])).toBeNull();
    expect(store.groupObjects([a.id, c.id])).toBeNull();

    const grouped = store.groupObjects([a.id, b.id]);
    expect(grouped).toBeTruthy();
    expect(grouped.memberIds).toEqual([a.id, b.id]);
    expect(store.getObject(a.id).groupId).toBe(grouped.groupId);
    expect(store.getObject(b.id).groupId).toBe(grouped.groupId);
    expect(store.expandIdsWithGroups([a.id]).sort()).toEqual([a.id, b.id].sort());

    // Single undo reverts grouping on both objects
    store.undo();
    expect(store.getObject(a.id).groupId).toBeUndefined();
    expect(store.getObject(b.id).groupId).toBeUndefined();

    // Redo restores grouping
    store.redo();
    expect(store.getObject(a.id).groupId).toBe(grouped.groupId);
    expect(store.getObject(b.id).groupId).toBe(grouped.groupId);

    // Ungroup removes groupId cleanly (no dangling null)
    const count = store.ungroupObjects([a.id]);
    expect(count).toBe(2);
    expect('groupId' in store.getObject(a.id)).toBe(false);
    expect('groupId' in store.getObject(b.id)).toBe(false);

    // Single undo restores groupId on both
    store.undo();
    expect(store.getObject(a.id).groupId).toBe(grouped.groupId);
    expect(store.getObject(b.id).groupId).toBe(grouped.groupId);

    store.destroy();
  });

  it('selects the whole group on single click and individual child on double-click', () => {
    const canvas = createMockCanvas();
    const viewport = new Viewport();
    const store = new DocStore('group-select-room');
    const a = createBoardObject(OBJECT_TYPES.RECT, { id: 'grp_r1', x: 50, y: 50, width: 100, height: 80, fillColor: '#e2e8f0' });
    const b = createBoardObject(OBJECT_TYPES.RECT, { id: 'grp_r2', x: 200, y: 50, width: 100, height: 80, fillColor: '#e2e8f0' });
    store.addObjects([a, b]);
    const grp = store.groupObjects([a.id, b.id]);
    expect(grp).toBeTruthy();

    const appState = new AppState({ roomId: 'group-select-room' });
    appState.update({ activeTool: 'select', selectedIds: [] });

    const controller = new InteractionController({
      canvas,
      viewport,
      docStore: store,
      appState,
      renderer: {
        setOverlay: () => {},
        requestRender: () => {},
        getVisibleObjects: (list) => list,
      },
      callbacks: {
        onSetPanning: () => {},
        onViewportChanged: () => {},
      },
    });

    // Click member A -> selects BOTH A and B
    const ptA = viewport.worldToScreen(100, 90);
    controller._handlePointerDown({
      button: 0,
      pointerId: 1,
      pointerType: 'mouse',
      clientX: ptA.x,
      clientY: ptA.y,
      shiftKey: false,
    });
    expect(appState.get('selectedIds').sort()).toEqual([a.id, b.id].sort());
    controller._handlePointerUp({ pointerId: 1, clientX: ptA.x, clientY: ptA.y });

    // Double-click member A -> enters group and selects ONLY A
    controller._handleDoubleClick({
      clientX: ptA.x,
      clientY: ptA.y,
    });
    expect(appState.get('selectedIds')).toEqual([a.id]);

    // While inside the group, clicking member B selects ONLY B
    const ptB = viewport.worldToScreen(250, 90);
    controller._handlePointerDown({
      button: 0,
      pointerId: 2,
      pointerType: 'mouse',
      clientX: ptB.x,
      clientY: ptB.y,
      shiftKey: false,
    });
    expect(appState.get('selectedIds')).toEqual([b.id]);
    controller._handlePointerUp({ pointerId: 2, clientX: ptB.x, clientY: ptB.y });

    // Click empty canvas -> exits group focus
    const emptyPt = viewport.worldToScreen(600, 500);
    controller._handlePointerDown({
      button: 0,
      pointerId: 3,
      pointerType: 'mouse',
      clientX: emptyPt.x,
      clientY: emptyPt.y,
      shiftKey: false,
    });
    expect(appState.get('selectedIds')).toEqual([]);
    controller._handlePointerUp({ pointerId: 3, clientX: emptyPt.x, clientY: emptyPt.y });

    // Clicking member A again selects the full group
    controller._handlePointerDown({
      button: 0,
      pointerId: 4,
      pointerType: 'mouse',
      clientX: ptA.x,
      clientY: ptA.y,
      shiftKey: false,
    });
    expect(appState.get('selectedIds').sort()).toEqual([a.id, b.id].sort());
    controller._handlePointerUp({ pointerId: 4, clientX: ptA.x, clientY: ptA.y });

    controller.destroy();
    store.destroy();
  });
});

describe('Follow User (Live Spotlight Mode)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('throttles viewport awareness broadcasts (~100ms) and validates protocol messages', () => {
    const broadcasts = [];
    const awareness = new AwarenessStore({
      profile: { peerId: 'peer_local_1', name: 'Host' },
      viewportThrottleMs: DEFAULT_VIEWPORT_THROTTLE_MS,
      pruneIntervalMs: 0,
      onBroadcast: (payload) => broadcasts.push(payload),
    });

    awareness.setLocalViewport({ x: 100, y: 200, zoom: 1.5 });
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0].viewport).toEqual({ x: 100, y: 200, zoom: 1.5 });

    // Rapid updates within 100ms are coalesced into one trailing broadcast
    awareness.setLocalViewport({ x: 110, y: 210, zoom: 1.6 });
    awareness.setLocalViewport({ x: 140, y: 240, zoom: 1.8 });
    expect(broadcasts).toHaveLength(1);

    vi.advanceTimersByTime(110);
    expect(broadcasts).toHaveLength(2);
    expect(broadcasts[1].viewport).toEqual({ x: 140, y: 240, zoom: 1.8 });

    // Spotlight toggle broadcasts immediately
    awareness.setLocalSpotlight(true);
    expect(broadcasts).toHaveLength(3);
    expect(broadcasts[2].spotlight).toBe(true);

    // Protocol validation accepts valid viewport + spotlight and rejects invalid ones
    const validEnv = createEnvelope(MESSAGE_TYPES.AWARENESS, 'peer_local_1', broadcasts[2]);
    expect(validateProtocolMessage(validEnv).valid).toBe(true);

    const invalidZoomEnv = createEnvelope(MESSAGE_TYPES.AWARENESS, 'peer_local_1', {
      ...broadcasts[2],
      viewport: { x: 0, y: 0, zoom: 99 },
    });
    expect(validateProtocolMessage(invalidZoomEnv).valid).toBe(false);

    const invalidSpotlightEnv = createEnvelope(MESSAGE_TYPES.AWARENESS, 'peer_local_1', {
      ...broadcasts[2],
      spotlight: 'yes',
    });
    expect(validateProtocolMessage(invalidSpotlightEnv).valid).toBe(false);

    awareness.destroy();
  });

  it('maps world center symmetrically across different viewport screen sizes', () => {
    const desktop = new Viewport({ offsetX: 120, offsetY: -40, zoom: 1.4 });
    const center = viewportToWorldCenter(desktop, 1440, 900);

    const mobileTransform = worldCenterToViewportOffset(center, 390, 844);
    const mobile = new Viewport(mobileTransform);
    const mobileCenter = viewportToWorldCenter(mobile, 390, 844);

    expect(mobileCenter.x).toBeCloseTo(center.x, 4);
    expect(mobileCenter.y).toBeCloseTo(center.y, 4);
    expect(mobileCenter.zoom).toBeCloseTo(center.zoom, 4);
  });

  it('smoothly interpolates camera toward followed user and disengages on manual pan/zoom or peer leave', () => {
    const viewport = new Viewport({ offsetX: 0, offsetY: 0, zoom: 1 });
    const frames = [];
    const stateEvents = [];

    const follow = new FollowController({
      viewport,
      getStageSize: () => ({ width: 800, height: 600 }),
      onApplyViewport: () => {},
      onStateChange: (ev) => stateEvents.push(ev),
      lerpFactor: 0.5,
      requestFrame: (cb) => {
        frames.push(cb);
        return frames.length;
      },
      cancelFrame: () => {},
    });

    // Host broadcasts spotlight + target world center (400, 300) at zoom 2
    follow.updateRemotePeers([
      {
        peerId: 'host_peer_1',
        name: 'Alice',
        spotlight: true,
        viewport: { x: 400, y: 300, zoom: 2 },
      },
    ]);

    expect(follow.getFollowingPeerId()).toBe('host_peer_1');
    expect(follow.getFollowingPeerName()).toBe('Alice');

    // Run one interpolation step (desired offsetX = 400 - 400*2 = -400, offsetY = 300 - 300*2 = -300, zoom = 2)
    const firstCb = frames.shift();
    firstCb();
    expect(viewport.zoom).toBeCloseTo(1.5, 4);
    expect(viewport.offsetX).toBeCloseTo(-200, 4);
    expect(viewport.offsetY).toBeCloseTo(-150, 4);

    // Run several steps until converged
    let guard = 0;
    while (frames.length && guard < 40) {
      guard += 1;
      frames.shift()();
    }
    expect(viewport.zoom).toBeCloseTo(2, 2);
    expect(viewport.offsetX).toBeCloseTo(-400, 0);
    expect(viewport.offsetY).toBeCloseTo(-300, 0);

    // Manual pan/zoom immediately disengages follow mode
    expect(follow.handleUserInteraction()).toBe(true);
    expect(follow.getFollowingPeerId()).toBeNull();
    expect(stateEvents[stateEvents.length - 1].reason).toBe('manual');

    // Does NOT re-engage while the same spotlight session remains active
    follow.updateRemotePeers([
      {
        peerId: 'host_peer_1',
        name: 'Alice',
        spotlight: true,
        viewport: { x: 600, y: 400, zoom: 2 },
      },
    ]);
    expect(follow.getFollowingPeerId()).toBeNull();

    // Explicit manual Follow re-engages cleanly
    follow.startFollowing('host_peer_1', { name: 'Alice', viewport: { x: 600, y: 400, zoom: 2 } });
    expect(follow.getFollowingPeerId()).toBe('host_peer_1');

    // Peer leaving automatically disengages follow mode
    follow.updateRemotePeers([]);
    expect(follow.getFollowingPeerId()).toBeNull();
    expect(stateEvents[stateEvents.length - 1].reason).toBe('peer-left');

    follow.destroy();
  });
});
