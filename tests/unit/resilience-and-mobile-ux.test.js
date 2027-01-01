import { describe, it, expect, vi } from 'vitest';
import { PeerSecurityManager, HostKeyStore } from '../../src/collaboration/peer-security.js';
import {
  IndexedDBService,
  extractStorageErrorDetails,
  formatStorageErrorMessage,
  TEMP_MEMORY_FALLBACK_MESSAGE,
} from '../../src/storage/indexeddb-service.js';
import { PersistenceAdapter } from '../../src/storage/persistence-adapter.js';
import { STORAGE_CONFIG } from '../../src/storage/storage-constants.js';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import {
  CanvasRenderer,
  cullObjectsToBounds,
  getObjectCullPadding,
} from '../../src/canvas/canvas-renderer.js';
import { Viewport } from '../../src/canvas/viewport.js';
import { AppState } from '../../src/app/app-state.js';
import { InteractionController } from '../../src/tools/interaction-controller.js';
import { createMockIndexedDB } from '../helpers/mock-indexeddb.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

describe('TOFU Server Key Pinning Recovery', () => {
  it('exposes incomingServerPublicKey and allows overriding a TOFU pin after user approval', () => {
    const storage = createMemoryStorage();
    const mgr = new PeerSecurityManager({
      roomId: 'tofu-room',
      peerId: 'peer_1',
      serverPinScope: 'wss://signal.example.test/ws',
      storage,
    });

    const first = mgr.verifyAndPinServerPublicKey('old-server-key-base64');
    expect(first.valid).toBe(true);
    expect(first.source).toBe('tofu');

    const mismatch = mgr.verifyAndPinServerPublicKey('new-server-key-base64');
    expect(mismatch.valid).toBe(false);
    expect(mismatch.keyMismatch).toBe(true);
    expect(mismatch.canOverridePin).toBe(true);
    expect(mismatch.incomingServerPublicKey).toBe('new-server-key-base64');

    const trusted = mgr.trustNewServerPublicKey(mismatch.incomingServerPublicKey);
    expect(trusted.valid).toBe(true);
    expect(trusted.source).toBe('tofu');
    expect(trusted.serverPublicKey).toBe('new-server-key-base64');
    expect(mgr.verifyAndPinServerPublicKey('new-server-key-base64').valid).toBe(true);
  });

  it('refuses to override an explicit configuration-pinned server public key', () => {
    const mgr = new PeerSecurityManager({
      roomId: 'config-pin-room',
      peerId: 'peer_1',
      pinnedServerPublicKey: 'hard-config-pin-key',
      serverPinScope: 'wss://signal.example.test/ws',
      storage: createMemoryStorage(),
    });

    const mismatch = mgr.verifyAndPinServerPublicKey('attacker-key');
    expect(mismatch.valid).toBe(false);
    expect(mismatch.keyMismatch).toBe(true);
    expect(mismatch.canOverridePin).toBe(false);

    const attempt = mgr.trustNewServerPublicKey('attacker-key');
    expect(attempt.valid).toBe(false);
    expect(attempt.canOverridePin).toBe(false);
    expect(mgr.getServerKeyStatus().serverPublicKey).toBe('hard-config-pin-key');
  });
});

describe('IndexedDB Resilience & In-Memory Fallback', () => {
  it('extracts DOMException/event.target.error details and maps UnknownError to friendly temporary-memory message', () => {
    const domEvent = {
      target: {
        error: { name: 'UnknownError', message: 'Internal error opening backing store' },
      },
    };
    const details = extractStorageErrorDetails(domEvent);
    expect(details.name).toBe('UnknownError');
    expect(details.message).toContain('backing store');
    expect(formatStorageErrorMessage(domEvent)).toBe(TEMP_MEMORY_FALLBACK_MESSAGE);
    expect(formatStorageErrorMessage('UnknownError')).toBe(TEMP_MEMORY_FALLBACK_MESSAGE);
  });

  it('retries once automatically on UnknownError before succeeding with a fresh connection', async () => {
    const mockIdb = createMockIndexedDB();
    const service = new IndexedDBService({ indexedDB: mockIdb });
    await service.open();

    // Inject a one-time UnknownError on stale DB handle
    service._db = {
      close: vi.fn(),
      transaction() {
        const err = new Error('Transient mobile IndexedDB failure');
        err.name = 'UnknownError';
        throw err;
      },
    };

    await service.put(STORAGE_CONFIG.stores.meta, { key: 'retryKey', value: 'recovered' });
    expect((await service.get(STORAGE_CONFIG.stores.meta, 'retryKey'))?.value).toBe('recovered');
    service.close();
  });

  it('degrades seamlessly to In-Memory Fallback when IndexedDB open throws UnknownError and recovers on retrySave', async () => {
    const mockIdb = createMockIndexedDB();
    const realOpen = mockIdb.open.bind(mockIdb);
    let blockOpen = true;
    mockIdb.open = (...args) => {
      if (blockOpen) {
        const err = new Error('Internal backing store error');
        err.name = 'UnknownError';
        throw err;
      }
      return realOpen(...args);
    };

    const statuses = [];
    const adapter = new PersistenceAdapter({
      dbService: new IndexedDBService({ indexedDB: mockIdb }),
      debounceMs: 10,
      onStatusChange: (s) => statuses.push(s),
    });

    const ok = await adapter.initialize();
    expect(ok).toBe(false);
    expect(adapter.getStatus().temporaryMemory).toBe(true);
    expect(adapter.getStatus().error).toBe(TEMP_MEMORY_FALLBACK_MESSAGE);

    // Create, edit, list, rename, and reload seamlessly while in temporary memory
    await adapter.createBoard({ id: 'mem-board-1', title: 'Offline Draft' });
    const store = new DocStore('mem-board-1');
    store.setTitle('Offline Draft', 'init');
    adapter.attachDocStore(store);
    store.addObject(createBoardObject(OBJECT_TYPES.RECT, { id: 'r_mem_1', x: 10, y: 20, width: 60, height: 40 }));
    await adapter.flush();

    expect((await adapter.listBoards()).boards.map((b) => b.id)).toContain('mem-board-1');
    expect((await adapter.loadBoard('mem-board-1')).record.objects).toHaveLength(1);

    // Now unblock IndexedDB and trigger Retry save -> recovers and flushes in-memory board to IDB
    blockOpen = false;
    const retryRes = await adapter.retrySave();
    expect(retryRes.saved).toBe(true);
    expect(adapter.getStatus().temporaryMemory).toBe(false);
    expect(adapter.getStatus().status).toBe('saved');

    const persisted = await adapter.loadBoard('mem-board-1');
    expect(persisted.found).toBe(true);
    expect(persisted.temporaryMemory).toBeUndefined();
    expect(persisted.record.objects).toHaveLength(1);

    store.destroy();
    adapter.destroy();
  });

  it('HostKeyStore attaches onversionchange and resolves cleanly on onblocked', async () => {
    const blockedIdb = {
      open() {
        const req = {};
        setTimeout(() => req.onblocked?.({}), 0);
        return req;
      },
    };
    const store = new HostKeyStore(blockedIdb);
    await expect(store.getHostKeypair('blocked-room')).resolves.toBeNull();
    await expect(store.deleteHostKeypair('blocked-room')).resolves.toBe(false);
    await expect(store.saveHostKeypair('blocked-room', {})).rejects.toThrow(/blocked/i);
  });
});

describe('Canvas High-DPR Scaling, Culling Bleed & Mobile Touch Cleanup', () => {
  it('computes per-object culling padding for thick strokes, arrowheads, stickies, and frame labels', () => {
    const viewBounds = { minX: 0, minY: 0, maxX: 500, maxY: 400 };
    const thickArrow = createBoardObject(OBJECT_TYPES.ARROW, {
      id: 'a_edge',
      x: -18,
      y: 100,
      x2: -10,
      y2: 100,
      strokeWidth: 8,
    });
    const stickyShadow = createBoardObject(OBJECT_TYPES.STICKY, {
      id: 's_edge',
      x: -115,
      y: 100,
      width: 100,
      height: 100,
    });
    const frameHeader = createBoardObject(OBJECT_TYPES.FRAME, {
      id: 'f_edge',
      x: 100,
      y: 425,
      width: 200,
      height: 100,
    });

    expect(getObjectCullPadding(thickArrow, 0)).toBeGreaterThan(30);
    expect(getObjectCullPadding(stickyShadow, 0)).toBeGreaterThanOrEqual(20);
    expect(getObjectCullPadding(frameHeader, 0)).toBeGreaterThanOrEqual(34);

    const visible = cullObjectsToBounds([thickArrow, stickyShadow, frameHeader], viewBounds, 0);
    expect(visible.map((o) => o.id).sort()).toEqual(['a_edge', 'f_edge', 's_edge']);
  });

  it('scales canvas up to DPR 3 with exact pixel ratios for crisp mobile rendering', () => {
    const origWindow = globalThis.window;
    const origRO = globalThis.ResizeObserver;
    const ctxStub = {
      save: vi.fn(),
      restore: vi.fn(),
      setTransform: vi.fn(),
      fillRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      translate: vi.fn(),
      scale: vi.fn(),
      clearRect: vi.fn(),
    };
    const canvas = {
      width: 0,
      height: 0,
      parentElement: null,
      getBoundingClientRect: () => ({ width: 390, height: 844 }),
      getContext: () => ctxStub,
    };

    try {
      globalThis.window = {
        devicePixelRatio: 3,
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
      };
      globalThis.ResizeObserver = class {
        observe() {}
        disconnect() {}
      };
      const store = new DocStore('dpr-room');
      const renderer = new CanvasRenderer({
        canvas,
        viewport: new Viewport(),
        docStore: store,
      });

      expect(renderer.dpr).toBe(3);
      expect(canvas.width).toBe(1170);
      expect(canvas.height).toBe(2532);
      expect(renderer.scaleX).toBe(3);
      expect(renderer.scaleY).toBe(3);

      renderer.destroy();
      store.destroy();
    } finally {
      globalThis.window = origWindow;
      globalThis.ResizeObserver = origRO;
    }
  });

  it('removes touchmove and gesturestart preventDefault listeners on InteractionController.destroy()', () => {
    const added = new Map();
    const removed = new Map();
    const canvas = {
      dataset: {},
      addEventListener: (type, fn, opts) => added.set(type, { fn, opts }),
      removeEventListener: (type, fn) => removed.set(type, fn),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    };
    const store = new DocStore('touch-room');
    const appState = new AppState({ roomId: 'touch-room' });
    const controller = new InteractionController({
      canvas,
      viewport: new Viewport(),
      docStore: store,
      appState,
      renderer: { setOverlay: () => {}, requestRender: () => {} },
      callbacks: { onSetPanning: () => {}, onViewportChanged: () => {} },
    });

    expect(added.get('touchmove')?.opts).toEqual({ passive: false });
    expect(added.get('gesturestart')?.opts).toEqual({ passive: false });

    controller.destroy();
    expect(removed.get('touchmove')).toBe(added.get('touchmove')?.fn);
    expect(removed.get('gesturestart')).toBe(added.get('gesturestart')?.fn);
    store.destroy();
  });
});
