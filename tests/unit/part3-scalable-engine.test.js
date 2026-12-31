import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { CollabSession } from '../../src/collaboration/collab-session.js';
import {
  MESSAGE_TYPES,
  AssetTransferReassembler,
  uint8ToBase64,
  validateProtocolMessage,
} from '../../src/collaboration/message-protocol.js';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import { IndexedDBService } from '../../src/storage/indexeddb-service.js';
import { PersistenceAdapter, computeAssetHash } from '../../src/storage/persistence-adapter.js';
import { STORAGE_CONFIG } from '../../src/storage/storage-constants.js';
import { imageCache } from '../../src/canvas/image-cache.js';
import { exportDocumentToSvg } from '../../src/canvas/exporter.js';
import {
  CanvasRenderer,
  boundsIntersect,
  cullObjectsToBounds,
} from '../../src/canvas/canvas-renderer.js';
import { Viewport } from '../../src/canvas/viewport.js';
import { WebRTCManager, waitForChannelDrain } from '../../src/networking/webrtc-manager.js';
import { SignalingRoom } from '../../worker/signaling.js';
import {
  generateSessionKeypair,
  exportPublicKeySpki,
  signEcdsaCanonicalEnvelope,
} from '../../src/utils/crypto.js';
import { createMockIndexedDB } from '../helpers/mock-indexeddb.js';

function createFakePngBytes(seed = 1, size = 64) {
  const bytes = new Uint8Array(Math.max(16, size));
  bytes[0] = 0x89;
  bytes[1] = 0x50;
  bytes[2] = 0x4e;
  bytes[3] = 0x47;
  bytes[4] = 0x0d;
  bytes[5] = 0x0a;
  bytes[6] = 0x1a;
  bytes[7] = 0x0a;
  for (let i = 8; i < bytes.byteLength; i += 1) {
    bytes[i] = (i * 31 + seed * 17) & 0xff;
  }
  return bytes;
}

function createFakeCanvasContext() {
  const noop = vi.fn();
  return {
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
}

function createFakeCanvas(width = 800, height = 600) {
  const ctx = createFakeCanvasContext();
  return {
    width,
    height,
    parentElement: {
      getBoundingClientRect: () => ({ width, height, left: 0, top: 0 }),
    },
    getBoundingClientRect: () => ({ width, height, left: 0, top: 0 }),
    getContext: vi.fn(() => ctx),
    ctx,
  };
}

function createHibernatingMockState() {
  const accepted = [];
  let alarmAt = null;
  const kv = new Map();
  return {
    accepted,
    getAlarm: () => alarmAt,
    storage: {
      get: vi.fn(async (k) => kv.get(k)),
      put: vi.fn(async (k, v) => kv.set(k, v)),
      setAlarm: vi.fn(async (ts) => {
        alarmAt = ts;
      }),
    },
    acceptWebSocket: vi.fn((ws, tags = []) => {
      ws._tags = tags;
      if (!accepted.includes(ws)) {
        accepted.push(ws);
      }
    }),
    getWebSockets: vi.fn(() => accepted.filter((ws) => !ws._closed)),
  };
}

function createHibSocket() {
  let attachment = null;
  const sent = [];
  const ws = {
    sent,
    _closed: false,
    closeInfo: null,
    serializeAttachment: vi.fn((value) => {
      attachment = JSON.parse(JSON.stringify(value));
    }),
    deserializeAttachment: vi.fn(() => (attachment ? JSON.parse(JSON.stringify(attachment)) : null)),
    send: vi.fn((data) => {
      sent.push(JSON.parse(data));
    }),
    close: vi.fn((code, reason = '') => {
      ws._closed = true;
      ws.closeInfo = { code, reason };
    }),
  };
  return ws;
}

describe('Part 3 — Content-Addressed Image Storage & Decoupled Yjs State', () => {
  beforeEach(() => {
    imageCache.clear();
    imageCache.setAssetStore(null);
  });

  afterEach(() => {
    imageCache.clear();
    imageCache.setAssetStore(null);
  });

  it('deduplicates images by SHA-256 hash in IndexedDB v2 assets store and keeps Yjs state tiny', async () => {
    const mockIdb = createMockIndexedDB();
    const dbService = new IndexedDBService({ indexedDB: mockIdb });
    const adapter = new PersistenceAdapter({ dbService, debounceMs: 10 });
    await adapter.initialize();

    const db = await dbService.open();
    expect(db.objectStoreNames.contains(STORAGE_CONFIG.stores.assets)).toBe(true);

    const pngBytes = createFakePngBytes(7, 32 * 1024);
    const first = await adapter.putAsset({ bytes: pngBytes, mimeType: 'image/png' });
    const second = await adapter.putAsset({ bytes: pngBytes, mimeType: 'image/png' });

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.hash).toBe(first.hash);
    expect(await adapter.listAssetHashes()).toEqual([first.hash]);

    // Reject hash poisoning attempt
    const fakeHash = '0'.repeat(64);
    await expect(
      adapter.putAsset({ bytes: pngBytes, mimeType: 'image/png', hash: fakeHash }),
    ).rejects.toThrow(/SHA-256 mismatch/);

    // Reject unsupported MIME
    await expect(
      adapter.putAsset({ bytes: pngBytes, mimeType: 'image/svg+xml' }),
    ).rejects.toThrow(/Unsupported asset MIME/);

    // Image objects stored in DocStore omit inline imageData when assetHash is used
    const store = new DocStore('asset-room-1');
    adapter.attachDocStore(store);
    const imgObj = createBoardObject(OBJECT_TYPES.IMAGE, {
      id: 'img_decoupled_1',
      x: 10,
      y: 20,
      width: 240,
      height: 180,
      mimeType: 'image/png',
      assetHash: first.hash,
      assetByteLength: pngBytes.byteLength,
      naturalWidth: 400,
      naturalHeight: 300,
    });
    store.addObject(imgObj);
    expect(imgObj.imageData).toBeUndefined();

    const yjsBytes = store.encodeState();
    expect(yjsBytes.byteLength).toBeLessThan(1024); // Way smaller than the 32 KB image

    await adapter.flush();
    const loaded = await adapter.loadBoard('asset-room-1');
    expect(loaded.found).toBe(true);
    expect(loaded.record.objects[0].assetHash).toBe(first.hash);
    expect(loaded.record.objects[0].imageData).toBeUndefined();

    store.destroy();
    adapter.destroy();
  });

  it('notifies missing asset listeners and exports cached assetHash images to SVG', async () => {
    const missing = [];
    const unsub = imageCache.onAssetMissing((hash) => missing.push(hash));
    const pngBytes = createFakePngBytes(3, 128);
    const hash = await computeAssetHash(pngBytes);

    const store = new DocStore('svg-asset-room');
    const obj = createBoardObject(OBJECT_TYPES.IMAGE, {
      id: 'img_svg_1',
      x: 0,
      y: 0,
      width: 100,
      height: 80,
      mimeType: 'image/png',
      assetHash: hash,
      assetByteLength: pngBytes.byteLength,
    });
    store.addObject(obj);

    // Before asset is loaded, missing callback fires once
    await imageCache.ensureLoaded(obj);
    expect(missing).toEqual([hash]);

    // After bytes are stored in cache, SVG export resolves them cleanly
    await imageCache.storeAssetBytes(hash, 'image/png', pngBytes);
    const svg = exportDocumentToSvg(store);
    expect(svg).toContain(`data:image/png;base64,${uint8ToBase64(pngBytes)}`);

    unsub();
    store.destroy();
  });

  it('streams large assets in paced chunks with bufferedAmount backpressure and verifies SHA-256 on receive', async () => {
    const largeBytes = createFakePngBytes(9, 28 * 1024); // 3 chunks at 10 KB
    const expectedHash = await computeAssetHash(largeBytes);

    const sentFrames = [];
    const listeners = new Map();
    const fakeChannel = {
      readyState: 'open',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      addEventListener: (ev, fn) => listeners.set(ev, fn),
      removeEventListener: (ev) => listeners.delete(ev),
      send: (raw) => {
        sentFrames.push(raw);
        // Simulate SCTP send buffer filling up on chunk 0
        if (sentFrames.length === 2) {
          fakeChannel.bufferedAmount = 80 * 1024;
          setTimeout(() => {
            fakeChannel.bufferedAmount = 0;
            listeners.get('bufferedamountlow')?.();
          }, 10);
        }
      },
      close: vi.fn(),
    };

    const webrtc = new WebRTCManager({
      peerId: 'peer_sender1',
      sendSignal: vi.fn(),
      PeerConnectionImpl: undefined,
    });
    webrtc._peers.set('peer_recv01', {
      remotePeerId: 'peer_recv01',
      channel: fakeChannel,
      state: 'connected',
      listeners: [],
      pendingCandidates: [],
      timeoutTimer: null,
      reconnectTimer: null,
      reconnectAttempts: 0,
      manualClose: false,
    });

    const result = await webrtc.sendAssetToPeer('peer_recv01', {
      hash: expectedHash,
      mimeType: 'image/png',
      bytes: largeBytes,
    });

    expect(result.ok).toBe(true);
    expect(result.totalChunks).toBe(3);
    expect(result.backpressureWaits).toBeGreaterThanOrEqual(1);
    expect(sentFrames).toHaveLength(4); // 1 meta + 3 chunks

    // Validate & reassemble every transmitted frame through protocol validator + reassembler
    const reassembler = new AssetTransferReassembler();
    let assembled = null;
    for (const raw of sentFrames) {
      const check = validateProtocolMessage(JSON.parse(raw));
      expect(check.valid).toBe(true);
      if (check.message.type === MESSAGE_TYPES.ASSET_META) {
        reassembler.ingestMeta('peer_sender1', check.message.payload);
      } else if (check.message.type === MESSAGE_TYPES.ASSET_CHUNK) {
        const res = reassembler.ingestChunk('peer_sender1', check.message.payload, check.bytes);
        if (res.complete) assembled = res;
      }
    }

    expect(assembled).not.toBeNull();
    expect(await computeAssetHash(assembled.bytes)).toBe(expectedHash);

    // Reject tampered bytes in CollabSession._persistVerifiedIncomingAsset
    const docStore = new DocStore('verify-asset-room');
    const secEvents = [];
    const session = new CollabSession({
      docStore,
      signalingConfig: { signalingUrl: '', isWorkerConfigured: false, iceServers: [], hasTurnServer: false },
      BroadcastChannelImpl: undefined,
      PeerConnectionImpl: undefined,
      onSecurityEvent: (ev) => secEvents.push(ev),
    });

    const tampered = new Uint8Array(largeBytes);
    tampered[20] ^= 0xff;
    const savedBad = await session._persistVerifiedIncomingAsset('peer_sender1', {
      hash: expectedHash,
      mimeType: 'image/png',
      bytes: tampered,
    });
    expect(savedBad).toBe(false);
    expect(secEvents.some((ev) => ev.type === 'asset-hash-mismatch')).toBe(true);

    // Confirm waitForChannelDrain returns false cleanly when closed
    expect(await waitForChannelDrain({ readyState: 'closed', bufferedAmount: 99999 })).toBe(false);

    session.destroy();
    docStore.destroy();
    webrtc.destroy();
  });
});

describe('Part 3 — Viewport Culling & Dedicated Cursor Overlay Layer', () => {
  const origRaf = globalThis.requestAnimationFrame;
  const origCaf = globalThis.cancelAnimationFrame;
  const origResizeObserver = globalThis.ResizeObserver;
  const origWindow = globalThis.window;

  beforeEach(() => {
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    const rafQueue = [];
    globalThis.requestAnimationFrame = (cb) => {
      const id = rafQueue.length + 1;
      rafQueue.push(() => cb(16));
      return id;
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

  it('culls off-screen objects outside active viewport bounds and keeps intersecting ones', () => {
    expect(
      boundsIntersect({ minX: 0, minY: 0, maxX: 100, maxY: 100 }, { minX: 50, minY: 50, maxX: 150, maxY: 150 }),
    ).toBe(true);
    expect(
      boundsIntersect({ minX: 0, minY: 0, maxX: 100, maxY: 100 }, { minX: 500, minY: 500, maxX: 600, maxY: 600 }),
    ).toBe(false);

    const visibleRect = createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_vis', x: 50, y: 50, width: 100, height: 80 });
    const farRect = createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_far', x: 5000, y: 5000, width: 100, height: 80 });
    const culled = cullObjectsToBounds(
      [visibleRect, farRect],
      { minX: 0, minY: 0, maxX: 800, maxY: 600 },
      16,
    );
    expect(culled.map((o) => o.id)).toEqual(['rect_vis']);
  });

  it('renders remote cursor updates exclusively on the overlay canvas without redrawing the board layer', () => {
    const store = new DocStore('cull-layer-room');
    store.addObject(createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_in', x: 10, y: 10, width: 100, height: 80 }));
    store.addObject(createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_out', x: 4000, y: 4000, width: 100, height: 80 }));

    const boardCanvas = createFakeCanvas(800, 600);
    const cursorCanvas = createFakeCanvas(800, 600);
    const viewport = new Viewport();
    viewport.offsetX = 0;
    viewport.offsetY = 0;
    viewport.zoom = 1;

    const renderer = new CanvasRenderer({
      canvas: boardCanvas,
      overlayCanvas: cursorCanvas,
      viewport,
      docStore: store,
    });

    // Reset viewport after constructor's auto-reset so bounds are [0,0]..[800,600]
    viewport.offsetX = 0;
    viewport.offsetY = 0;
    viewport.zoom = 1;
    renderer.render();
    expect(renderer.lastRenderStats.totalObjects).toBe(2);
    expect(renderer.lastRenderStats.renderedObjects).toBe(1);
    expect(renderer.lastRenderStats.culledObjects).toBe(1);

    const boardCountBefore = renderer.lastRenderStats.boardRenderCount;
    const cursorCountBefore = renderer.lastRenderStats.cursorRenderCount;

    // Trigger remote cursor-only update
    const boardSpy = vi.spyOn(renderer, 'render');
    renderer.setOverlay({
      remoteCursors: [{ peerId: 'peer_cur1', name: 'Alice', color: '#2563eb', cursor: { x: 120, y: 90 } }],
    });
    renderer.renderCursors();

    expect(boardSpy).not.toHaveBeenCalled();
    expect(renderer.lastRenderStats.boardRenderCount).toBe(boardCountBefore);
    expect(renderer.lastRenderStats.cursorRenderCount).toBe(cursorCountBefore + 1);
    expect(cursorCanvas.ctx.clearRect).toHaveBeenCalled();

    renderer.destroy();
    store.destroy();
  });
});

describe('Part 3 — Cloudflare Durable Object WebSocket Hibernation API', () => {
  it('accepts sockets via state.acceptWebSocket, serializes attachments, and rehydrates across DO wake-up', async () => {
    const state = createHibernatingMockState();
    const room1 = new SignalingRoom(state, {});
    await room1._initPromise;

    const aliceKey = await generateSessionKeypair();
    const alicePub = await exportPublicKeySpki(aliceKey.publicKey);
    const aliceWs = createHibSocket();

    const jti = 'jti_hib_1';
    const socketId = 'sock_hib_1';
    expect(room1.reserveToken(jti, 'hib-room-1', 'editor', socketId).success).toBe(true);

    room1.attachSocket('peer_alice', aliceWs, {
      roomId: 'hib-room-1',
      role: 'editor',
      invitedRole: 'editor',
      epoch: 1,
      jti,
      socketId,
      peerPublicKey: alicePub,
      requirePop: true,
    });

    expect(state.acceptWebSocket).toHaveBeenCalledWith(aliceWs, ['peer_alice', 'hib-room-1']);
    expect(aliceWs.serializeAttachment).toHaveBeenCalled();
    expect(state.storage.setAlarm).toHaveBeenCalled();

    const chalMsg = aliceWs.sent.find((m) => m.type === 'auth-challenge');
    expect(chalMsg).toBeDefined();

    // Simulate DO hibernation eviction & cold wake into a brand new SignalingRoom instance
    const room2 = new SignalingRoom(state, {});
    room2._memConsumedTokens = room1._memConsumedTokens;
    await room2._initPromise;
    expect(room2._sessions.size).toBe(0); // In-memory map starts cold

    const chalStr = `NYM_CHALLENGE:${chalMsg.challengeNonce}:${chalMsg.sessionId}`;
    const sig = await signEcdsaCanonicalEnvelope(aliceKey.privateKey, { challenge: chalStr });
    await room2.webSocketMessage(
      aliceWs,
      JSON.stringify({ type: 'auth-challenge-response', signature: sig }),
    );

    const welcome = aliceWs.sent.find((m) => m.type === 'welcome');
    expect(welcome).toBeDefined();
    expect(welcome.role).toBe('editor');
    expect(aliceWs.deserializeAttachment().isChallengeSolved).toBe(true);

    // Join second peer after wake-up and confirm peer-left broadcasts via webSocketClose
    const bobWs = createHibSocket();
    room2.attachSocket('peer_bob01', bobWs, {
      roomId: 'hib-room-1',
      role: 'viewer',
      invitedRole: 'viewer',
      epoch: 1,
      requirePop: false,
    });
    await new Promise((r) => setTimeout(r, 15));

    const room3 = new SignalingRoom(state, {});
    room3._memConsumedTokens = room1._memConsumedTokens;
    await room3._initPromise;
    await room3.webSocketClose(bobWs);

    expect(aliceWs.sent.some((m) => m.type === 'peer-left' && m.peerId === 'peer_bob01')).toBe(true);
  });

  it('closes expired unauthenticated hibernated sockets in DO alarm handler and revokes reserved token', async () => {
    const state = createHibernatingMockState();
    const room = new SignalingRoom(state, {});
    await room._initPromise;

    const sessionKey = await generateSessionKeypair();
    const pub = await exportPublicKeySpki(sessionKey.publicKey);
    const jti = 'jti_alarm_expire_1';
    const socketId = 'sock_alarm_1';
    expect(room.reserveToken(jti, 'hib-alarm-room', 'editor', socketId).success).toBe(true);

    const ws = createHibSocket();
    room.attachSocket('peer_silent', ws, {
      roomId: 'hib-alarm-room',
      role: 'editor',
      jti,
      socketId,
      peerPublicKey: pub,
      requirePop: true,
    });

    // Fast-forward attachment deadline into the past
    const att = ws.deserializeAttachment();
    att.challengeExpiresAt = Date.now() - 1000;
    ws.serializeAttachment(att);

    const wokenRoom = new SignalingRoom(state, {});
    wokenRoom._memConsumedTokens = room._memConsumedTokens;
    await wokenRoom._initPromise;
    await wokenRoom.alarm();

    expect(ws.close).toHaveBeenCalledWith(4403, 'Authentication challenge timed out.');
    expect(wokenRoom._memConsumedTokens.get(jti)?.status).toBe('REVOKED');
  });
});
