import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WebRTCManager } from '../../src/networking/webrtc-manager.js';
import { CanvasRenderer } from '../../src/canvas/canvas-renderer.js';
import { Viewport } from '../../src/canvas/viewport.js';
import { InteractionController } from '../../src/tools/interaction-controller.js';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { CollabSession } from '../../src/collaboration/collab-session.js';
import { HostKeyStore } from '../../src/collaboration/peer-security.js';
import { MESSAGE_TYPES, createEnvelope, uint8ToBase64 } from '../../src/collaboration/message-protocol.js';
import { OBJECT_TYPES, createBoardObject } from '../../src/objects/document-schema.js';
import { generateRoomAesKey, exportAesKeyRaw } from '../../src/utils/crypto.js';
import { AppState } from '../../src/app/app-state.js';
import workerDefault, { SignalingRoom } from '../../worker/signaling.js';
import { createMockIndexedDB } from '../helpers/mock-indexeddb.js';

class MockDataChannel {
  constructor(label) {
    this.label = label;
    this.readyState = 'connecting';
    this._listeners = new Map();
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }

  close() {
    this.readyState = 'closed';
  }
}

class MockRTCPeerConnection {
  constructor() {
    this.signalingState = 'stable';
    this.connectionState = 'new';
    this.localDescription = null;
    this.remoteDescription = null;
    this.addedCandidates = [];
    this._listeners = new Map();
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }

  emit(type, event = {}) {
    for (const fn of this._listeners.get(type) || []) {
      fn(event);
    }
  }

  createDataChannel(label) {
    return new MockDataChannel(label);
  }

  async createOffer() {
    return { type: 'offer', sdp: 'v=0-mock-offer' };
  }

  async createAnswer() {
    return { type: 'answer', sdp: 'v=0-mock-answer' };
  }

  async setLocalDescription(desc) {
    this.localDescription = desc;
    if (desc.type === 'offer') this.signalingState = 'have-local-offer';
    if (desc.type === 'answer' || desc.type === 'rollback') this.signalingState = 'stable';
  }

  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
    if (desc.type === 'offer') this.signalingState = 'have-remote-offer';
    if (desc.type === 'answer') this.signalingState = 'stable';
  }

  async addIceCandidate(candidate) {
    this.addedCandidates.push(candidate);
  }

  close() {
    this.connectionState = 'closed';
  }
}

function createFakeCanvas(width = 800, height = 600) {
  const noop = vi.fn();
  const ctx = {
    save: noop,
    restore: noop,
    setTransform: noop,
    clearRect: noop,
    fillRect: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    arc: noop,
    arcTo: noop,
    ellipse: noop,
    rect: noop,
    quadraticCurveTo: noop,
    fill: noop,
    stroke: noop,
    clip: noop,
    translate: noop,
    scale: noop,
    rotate: noop,
    drawImage: noop,
    fillText: noop,
    measureText: vi.fn(() => ({ width: 40 })),
    setLineDash: noop,
    roundRect: noop,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'round',
    lineJoin: 'round',
    font: '',
    textBaseline: 'top',
    textAlign: 'left',
    shadowColor: '',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    globalAlpha: 1,
  };
  const listeners = new Map();
  const captured = new Set();
  return {
    width,
    height,
    style: {},
    parentElement: {
      getBoundingClientRect: () => ({ width, height, left: 0, top: 0 }),
    },
    getBoundingClientRect: () => ({ width, height, left: 0, top: 0 }),
    getContext: vi.fn(() => ctx),
    addEventListener: vi.fn((t, fn) => {
      if (!listeners.has(t)) listeners.set(t, new Set());
      listeners.get(t).add(fn);
    }),
    removeEventListener: vi.fn((t, fn) => {
      listeners.get(t)?.delete(fn);
    }),
    emit(t, ev) {
      for (const fn of listeners.get(t) || []) fn(ev);
    },
    setPointerCapture: vi.fn((id) => captured.add(id)),
    hasPointerCapture: vi.fn((id) => captured.has(id)),
    releasePointerCapture: vi.fn((id) => captured.delete(id)),
    ctx,
  };
}

describe('Principal Audit Bugfix Regressions', () => {
  describe('WebRTCManager reconnect placeholder & signal race', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('reconnects when the scheduled timer fires instead of self-blocking on the placeholder entry', async () => {
      const signals = [];
      const mgr = new WebRTCManager({
        peerId: 'peer_aaa_imp', // lexicographically < 'peer_zzz_pol' -> impolite / active reconnector
        PeerConnectionImpl: MockRTCPeerConnection,
        reconnectBaseMs: 100,
        maxReconnectAttempts: 2,
        sendSignal: (target, sig) => signals.push({ target, sig }),
      });

      const first = mgr.ensurePeer('peer_zzz_pol', { initiator: true });
      first.pc.connectionState = 'failed';
      first.pc.emit('connectionstatechange');

      // Reconnect placeholder is present with pc: null
      const placeholder = mgr._peers.get('peer_zzz_pol');
      expect(placeholder).toBeDefined();
      expect(placeholder.pc).toBeNull();
      expect(placeholder.reconnectTimer).not.toBeNull();

      signals.length = 0;
      vi.advanceTimersByTime(150);
      await Promise.resolve();
      await Promise.resolve();

      const live = mgr._peers.get('peer_zzz_pol');
      expect(live.pc).not.toBeNull();
      expect(live.reconnectAttempts).toBe(1);
      expect(signals.some((s) => s.sig.type === 'offer')).toBe(true);

      mgr.destroy();
    });

    it('replaces a pc:null reconnect placeholder cleanly if an offer arrives before the timer fires', async () => {
      const signals = [];
      const mgr = new WebRTCManager({
        peerId: 'peer_aaa_imp',
        PeerConnectionImpl: MockRTCPeerConnection,
        reconnectBaseMs: 1000,
        maxReconnectAttempts: 2,
        sendSignal: (target, sig) => signals.push({ target, sig }),
      });

      const first = mgr.ensurePeer('peer_zzz_pol', { initiator: true });
      first.pc.connectionState = 'failed';
      first.pc.emit('connectionstatechange');

      expect(mgr._peers.get('peer_zzz_pol').pc).toBeNull();

      await expect(
        mgr.handleSignal('peer_zzz_pol', {
          type: 'offer',
          sdp: { type: 'offer', sdp: 'v=0-remote-offer' },
        }),
      ).resolves.toBeUndefined();

      expect(mgr._peers.get('peer_zzz_pol').pc).not.toBeNull();
      expect(signals.some((s) => s.sig.type === 'answer')).toBe(true);

      mgr.destroy();
    });
  });

  describe('CanvasRenderer & InteractionController lifecycle', () => {
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    const origResizeObserver = globalThis.ResizeObserver;
    const origWindow = globalThis.window;

    let rafCallbacks;

    beforeEach(() => {
      rafCallbacks = [];
      globalThis.ResizeObserver = class {
        observe() {}
        disconnect() {}
      };
      globalThis.requestAnimationFrame = (cb) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      };
      globalThis.cancelAnimationFrame = () => {};
      globalThis.window = {
        devicePixelRatio: 1,
        requestAnimationFrame: globalThis.requestAnimationFrame,
        cancelAnimationFrame: globalThis.cancelAnimationFrame,
      };
    });

    afterEach(() => {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
      globalThis.ResizeObserver = origResizeObserver;
      globalThis.window = origWindow;
    });

    it('guards queued rAF callbacks after destroy(), clears laser trails, and keeps high-zoom frame labels unculled', () => {
      const store = new DocStore('render-audit-room');
      // Place a frame 20 world px below the bottom edge so its top title label (at minY - 18..minY - 6) sits in view
      store.addObject(
        createBoardObject(OBJECT_TYPES.FRAME, {
          id: 'frame_edge',
          x: 20,
          y: 320,
          width: 200,
          height: 150,
          label: 'Edge Header',
        }),
      );

      const canvas = createFakeCanvas(800, 600);
      const overlay = createFakeCanvas(800, 600);
      const viewport = new Viewport();
      const renderer = new CanvasRenderer({
        canvas,
        overlayCanvas: overlay,
        viewport,
        docStore: store,
      });

      viewport.offsetX = 0;
      viewport.offsetY = 0;
      viewport.zoom = 2.0; // viewBounds maxY = 300 -> frame minY = 320 (20 world px below edge)
      renderer.render();
      expect(renderer.lastRenderStats.renderedObjects).toBe(1);

      renderer.pushLaserPoint('peer_1', { x: 10, y: 10 });
      expect(renderer._laserTrails.size).toBe(1);

      const boardCountBefore = renderer.lastRenderStats.boardRenderCount;
      renderer.requestRender();
      renderer.destroy();
      expect(renderer._laserTrails.size).toBe(0);

      // Even if a rAF fires post-destroy (before cancel settles), render() must not run
      for (const cb of rafCallbacks) {
        cb(16);
      }
      expect(renderer.lastRenderStats.boardRenderCount).toBe(boardCountBefore);

      store.destroy();
    });

    it('captures 2nd touch pointer on pinch, invokes onViewportChanged during pinch-move, and cleans up on destroy()', () => {
      const store = new DocStore('touch-audit-room');
      const appState = new AppState({ roomId: 'touch-audit-room' });
      const viewport = new Viewport();
      const canvas = createFakeCanvas(800, 600);
      const renderer = new CanvasRenderer({ canvas, viewport, docStore: store });
      const onViewportChanged = vi.fn();
      const onSetPanning = vi.fn();

      const controller = new InteractionController({
        canvas,
        viewport,
        renderer,
        docStore: store,
        appState,
        callbacks: {
          onViewportChanged,
          onSetPanning,
        },
      });

      canvas.emit('pointerdown', { button: 0, pointerId: 1, pointerType: 'touch', clientX: 100, clientY: 100 });
      canvas.emit('pointerdown', { button: 0, pointerId: 2, pointerType: 'touch', clientX: 200, clientY: 100 });

      expect(canvas.setPointerCapture).toHaveBeenCalledWith(1);
      expect(canvas.setPointerCapture).toHaveBeenCalledWith(2);

      canvas.emit('pointermove', { pointerId: 2, pointerType: 'touch', clientX: 260, clientY: 100 });
      expect(onViewportChanged).toHaveBeenCalledTimes(1);

      controller.destroy();
      expect(controller._activePointers.size).toBe(0);
      expect(controller._pinchState).toBeNull();
      expect(controller._hoveredId).toBeNull();

      renderer.destroy();
      store.destroy();
    });
  });

  describe('CollabSession async E2EE room-switch guard & HostKeyStore IDB connection closing', () => {
    it('ignores stale async E2EE sync callbacks when switchDocStore() changes rooms mid-flight and clears asset transfers', async () => {
      const key = await generateRoomAesKey();
      const rawKey = await exportAesKeyRaw(key);

      const store1 = new DocStore('room-one');
      await store1.setEncryptionKey(rawKey);
      const store2 = new DocStore('room-two');

      const remoteSyncEvents = [];
      const securityEvents = [];
      const session = new CollabSession({
        docStore: store1,
        signalingConfig: { signalingUrl: '', isWorkerConfigured: false, iceServers: [], hasTurnServer: false },
        BroadcastChannelImpl: undefined,
        PeerConnectionImpl: undefined,
        onRemoteSync: (ev) => remoteSyncEvents.push(ev),
        onSecurityEvent: (ev) => securityEvents.push(ev),
      });

      // Seed an active asset transfer + pending request in room 1
      session._pendingAssetRequests.add('a'.repeat(64));
      session._assetReassembler.ingestMeta('peer_sender1', {
        transferId: 'tr_01',
        hash: 'a'.repeat(64),
        mimeType: 'image/png',
        byteLength: 16,
        totalChunks: 1,
      });

      // Build valid encrypted update from a peer store for room 1
      const peerStore = new DocStore('room-one');
      await peerStore.setEncryptionKey(rawKey);
      const cipher = await peerStore.encryptUpdate(peerStore.encodeState());
      const envelope = createEnvelope(MESSAGE_TYPES.E2EE_YJS_UPDATE, 'peer_sender1', uint8ToBase64(cipher));

      // Trigger async decrypt on room 1, then immediately switch to room 2 before decrypt settles
      session._handleIncomingMessage('broadcast', 'peer_sender1', envelope);
      session.switchDocStore(store2);

      expect(session._pendingAssetRequests.size).toBe(0);
      expect(session._assetReassembler._transfers.size).toBe(0);

      await new Promise((r) => setTimeout(r, 30));
      expect(remoteSyncEvents).toHaveLength(0);
      expect(securityEvents.filter((e) => e.type === 'e2ee-decrypt-failed')).toHaveLength(0);

      session.destroy();
      peerStore.destroy();
      store1.destroy();
      store2.destroy();
    });

    it('closes IDBDatabase handles opened by HostKeyStore after get/save/delete operations', async () => {
      const mockIdb = createMockIndexedDB();
      const openedDbs = [];
      const trackingIdb = {
        open(name, version) {
          const req = mockIdb.open(name, version);
          queueMicrotask(() => {
            if (req.result && !openedDbs.includes(req.result)) {
              openedDbs.push(req.result);
            }
          });
          return req;
        },
      };

      const store = new HostKeyStore(trackingIdb);
      const fakePair = { publicKey: 'pub_test', privateKey: 'priv_test' };

      await store.saveHostKeypair('close-test-room', fakePair);
      store._memory.clear();
      const loaded = await store.getHostKeypair('close-test-room');
      expect(loaded).toEqual(fakePair);
      await store.deleteHostKeypair('close-test-room');
      await new Promise((r) => setTimeout(r, 10));

      expect(openedDbs.length).toBeGreaterThanOrEqual(3);
      expect(openedDbs.every((db) => db.closed === true)).toBe(true);
    });
  });

  describe('Cloudflare Worker malformed URL decoding & session purge cleanup', () => {
    it('returns HTTP 400 (not 500 URIError) for malformed percent-encoded room IDs', async () => {
      const req = new Request('https://worker.example/api/rooms/%E0%A4%A', {
        method: 'GET',
        headers: { Origin: 'https://nym-board.pages.dev' },
      });
      const res = await workerDefault.fetch(req, { ALLOWED_ORIGINS: 'https://nym-board.pages.dev' });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain('Invalid room ID');
    });

    it('revokes unauthenticated reserved tokens when _purgeAllSessions clears active sessions', async () => {
      const acceptedSockets = [];
      const state = {
        storage: { get: vi.fn(), put: vi.fn(), setAlarm: vi.fn() },
        acceptWebSocket: vi.fn((ws) => acceptedSockets.push(ws)),
        getWebSockets: vi.fn(() => acceptedSockets),
      };
      const room = new SignalingRoom(state, {});
      await room._initPromise;

      const jti = 'jti_purge_1';
      const socketId = 'sock_purge_1';
      expect(room.reserveToken(jti, 'purge-room', 'editor', socketId).success).toBe(true);

      let att = null;
      const ws = {
        send: vi.fn(),
        close: vi.fn(),
        serializeAttachment: vi.fn((v) => {
          att = v;
        }),
        deserializeAttachment: vi.fn(() => att),
      };
      room.attachSocket('peer_unauth', ws, {
        roomId: 'purge-room',
        role: 'editor',
        jti,
        socketId,
        peerPublicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1234567890',
        requirePop: true,
      });

      room._purgeAllSessions(4401, 'Epoch revoked');
      expect(room._memConsumedTokens.get(jti)?.status).toBe('REVOKED');
    });
  });
});
