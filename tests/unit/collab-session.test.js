import { describe, expect, it } from 'vitest';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { CollabSession } from '../../src/collaboration/collab-session.js';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import { PersistenceAdapter } from '../../src/storage/persistence-adapter.js';
import { createMockIndexedDB } from '../helpers/mock-indexeddb.js';
import { IndexedDBService } from '../../src/storage/indexeddb-service.js';

function createMockBroadcastBus() {
  const channels = new Map();

  class MockBroadcastChannel {
    constructor(name) {
      this.name = name;
      this._listeners = new Set();
      if (!channels.has(name)) {
        channels.set(name, new Set());
      }
      channels.get(name).add(this);
    }

    addEventListener(type, fn) {
      if (type === 'message') this._listeners.add(fn);
    }

    removeEventListener(type, fn) {
      if (type === 'message') this._listeners.delete(fn);
    }

    postMessage(data) {
      for (const peer of channels.get(this.name) || []) {
        if (peer === this) continue;
        for (const listener of peer._listeners) {
          listener({ data: structuredClone(data) });
        }
      }
    }

    close() {
      channels.get(this.name)?.delete(this);
      this._listeners.clear();
    }
  }

  return MockBroadcastChannel;
}

describe('CollabSession integration', () => {
  it('converges concurrent Yjs edits across peers while isolating remote updates from local UndoManager', () => {
    const MockBC = createMockBroadcastBus();
    const storeA = new DocStore('shared-room-1');
    const storeB = new DocStore('shared-room-1');

    const localOnlyConfig = {
      signalingUrl: '',
      isWorkerConfigured: false,
      iceServers: [],
      hasTurnServer: false,
    };

    const sessionA = new CollabSession({
      docStore: storeA,
      signalingConfig: localOnlyConfig,
      profile: { peerId: 'peer_alice1', name: 'Alice', color: '#2563eb' },
      BroadcastChannelImpl: MockBC,
      PeerConnectionImpl: undefined,
    });

    const sessionB = new CollabSession({
      docStore: storeB,
      signalingConfig: localOnlyConfig,
      profile: { peerId: 'peer_bob222', name: 'Bob', color: '#059669' },
      BroadcastChannelImpl: MockBC,
      PeerConnectionImpl: undefined,
    });

    const rectA = createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_alice', x: 10, y: 20, width: 100, height: 60 });
    const rectB = createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_bob22', x: 200, y: 40, width: 90, height: 50 });

    storeA.addObject(rectA);
    storeB.addObject(rectB);

    expect(storeA.getObjectCount()).toBe(2);
    expect(storeB.getObjectCount()).toBe(2);

    // Local undo on A must ONLY undo rect_alice, never rect_bob22 (origin 'remote')
    storeA.undo();
    expect(storeA.getObject('rect_alice')).toBeNull();
    expect(storeA.getObject('rect_bob22')).not.toBeNull();
    expect(storeB.getObject('rect_alice')).toBeNull();
    expect(storeB.getObject('rect_bob22')).not.toBeNull();

    // Presence reflects both peers on the BroadcastChannel fallback
    expect(sessionA.getParticipants()).toHaveLength(2);
    expect(sessionB.getParticipants()).toHaveLength(2);

    // Closing session B removes Bob from Alice's participant list
    sessionB.destroy();
    expect(sessionA.getParticipants()).toHaveLength(1);

    sessionA.destroy();
    storeA.destroy();
    storeB.destroy();
  });

  it('syncs existing document state on late join and persists converged remote updates safely', async () => {
    const MockBC = createMockBroadcastBus();
    const storeA = new DocStore('shared-room-2');
    const initial = createBoardObject(OBJECT_TYPES.STICKY, {
      id: 'sticky_01',
      x: 50,
      y: 60,
      width: 180,
      height: 140,
      text: 'Pre-existing note',
    });
    storeA.addObject(initial);

    const localOnlyConfig = {
      signalingUrl: '',
      isWorkerConfigured: false,
      iceServers: [],
      hasTurnServer: false,
    };

    const sessionA = new CollabSession({
      docStore: storeA,
      signalingConfig: localOnlyConfig,
      profile: { peerId: 'peer_host01', name: 'Host', color: '#2563eb' },
      BroadcastChannelImpl: MockBC,
      PeerConnectionImpl: undefined,
    });

    const mockIDB = createMockIndexedDB();
    const dbService = new IndexedDBService({ indexedDB: mockIDB });
    const persistenceB = new PersistenceAdapter({ dbService, debounceMs: 5 });
    await persistenceB.initialize();

    const storeB = new DocStore('shared-room-2');
    persistenceB.attachDocStore(storeB);

    const sessionB = new CollabSession({
      docStore: storeB,
      signalingConfig: localOnlyConfig,
      profile: { peerId: 'peer_join02', name: 'Joiner', color: '#d97706' },
      BroadcastChannelImpl: MockBC,
      PeerConnectionImpl: undefined,
    });

    // Late joiner immediately receives Host's pre-existing sticky note via sync-step-1/2
    expect(storeB.getObject('sticky_01')?.text).toBe('Pre-existing note');
    expect(storeB.canUndo()).toBe(false);
    expect(persistenceB.getStatus().lastChangeOrigin).toBe('remote');

    await persistenceB.flush();
    const loaded = await persistenceB.loadBoard('shared-room-2');
    expect(loaded.found).toBe(true);
    expect(loaded.record.objects).toHaveLength(1);
    expect(loaded.record.objects[0].id).toBe('sticky_01');
    expect(sessionB.getStatus().peerGuardrail).toEqual({
      state: 'ok',
      activePeerCount: 0,
      maxPeers: 15,
      softWarnThreshold: 12,
      softWarningActive: false,
      peerCapReached: false,
    });

    sessionB.destroy();
    sessionA.destroy();
    persistenceB.destroy();
    storeA.destroy();
    storeB.destroy();
  });
});
