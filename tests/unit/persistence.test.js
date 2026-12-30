import { describe, it, expect, vi } from 'vitest';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import { IndexedDBService, migrateSchema } from '../../src/storage/indexeddb-service.js';
import { PersistenceAdapter } from '../../src/storage/persistence-adapter.js';
import { STORAGE_CONFIG } from '../../src/storage/storage-constants.js';
import { createMockIndexedDB } from '../helpers/mock-indexeddb.js';

function createTestEnv(options = {}) {
  const mockIdb = createMockIndexedDB();
  const dbService = new IndexedDBService({ indexedDB: mockIdb, ...options.dbOptions });
  const statuses = [];
  const adapter = new PersistenceAdapter({
    dbService,
    debounceMs: options.debounceMs ?? 20,
    maxSnapshotsPerBoard: options.maxSnapshotsPerBoard ?? 2,
    onStatusChange: (status) => statuses.push(status.status),
  });
  return { mockIdb, dbService, adapter, statuses };
}

describe('IndexedDBService & PersistenceAdapter', () => {
  it('initializes schema stores and supports additive database version upgrades', async () => {
    const mockIdb = createMockIndexedDB();

    const v1 = new IndexedDBService({ indexedDB: mockIdb, dbVersion: 1 });
    const db1 = await v1.open();
    expect(db1.objectStoreNames.contains(STORAGE_CONFIG.stores.documents)).toBe(true);
    expect(db1.objectStoreNames.contains(STORAGE_CONFIG.stores.snapshots)).toBe(true);
    expect(db1.objectStoreNames.contains(STORAGE_CONFIG.stores.meta)).toBe(true);

    await v1.put(STORAGE_CONFIG.stores.meta, { key: 'versionMarker', value: 'kept' });
    v1.close();

    const upgradeSpy = vi.fn((db, oldVersion, newVersion) => {
      migrateSchema(db, oldVersion);
      if (oldVersion < 2 && newVersion >= 2 && !db.objectStoreNames.contains('audit')) {
        db.createObjectStore('audit', { keyPath: 'id' });
      }
    });

    const v2 = new IndexedDBService({ indexedDB: mockIdb, dbVersion: 2, onUpgrade: upgradeSpy });
    const db2 = await v2.open();
    expect(upgradeSpy).toHaveBeenCalledTimes(1);
    expect(db2.objectStoreNames.contains('audit')).toBe(true);
    expect((await v2.get(STORAGE_CONFIG.stores.meta, 'versionMarker'))?.value).toBe('kept');
    v2.close();
  });

  it('creates, updates, renames, lists, and deletes multiple independent boards', async () => {
    const { adapter } = createTestEnv();
    await adapter.initialize();

    await adapter.createBoard({ id: 'board-one', title: 'Alpha' });
    await adapter.createBoard({ id: 'board-two', title: 'Beta' });

    const list1 = await adapter.listBoards();
    expect(list1.boards).toHaveLength(2);
    expect(list1.boards.map((b) => b.id).sort()).toEqual(['board-one', 'board-two']);

    // Mutate board-one independently
    const storeA = new DocStore('board-one');
    adapter.attachDocStore(storeA);
    storeA.addObject(createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_a1', x: 5, y: 5, width: 40, height: 40 }));
    await adapter.flush();
    adapter.detachDocStore();

    // Ensure board-two remains isolated with 0 objects
    const loadedTwo = await adapter.loadBoard('board-two');
    expect(loadedTwo.found).toBe(true);
    expect(loadedTwo.record.objects).toHaveLength(0);

    // Rename board-two while detached
    await adapter.renameBoard('board-two', 'Beta Renamed');
    expect((await adapter.loadBoard('board-two')).record.title).toBe('Beta Renamed');

    // Delete board-one and verify primary + backup snapshots are removed
    await adapter.deleteBoard('board-one');
    expect((await adapter.loadBoard('board-one')).found).toBe(false);
    expect((await adapter.listBoards()).boards).toHaveLength(1);

    storeA.destroy();
    adapter.destroy();
  });

  it('debounces rapid edits into a single autosave and recovers full state on reload', async () => {
    const { adapter, dbService, statuses } = createTestEnv({ debounceMs: 30 });
    await adapter.initialize();

    const putSpy = vi.spyOn(dbService, 'put');
    const store = new DocStore('reload-room');
    store.setTitle('Sprint Canvas', 'init');
    adapter.attachDocStore(store);

    // Rapid burst of 5 edits should coalesce into 1 debounced document write
    for (let i = 0; i < 5; i += 1) {
      store.addObject(
        createBoardObject(OBJECT_TYPES.STICKY, {
          id: `sticky_${i}`,
          x: i * 40,
          y: 20,
          text: `Note ${i}`,
        }),
      );
    }

    expect(adapter.getStatus().status).toBe('unsaved');
    await new Promise((resolve) => setTimeout(resolve, 65));
    await adapter.flush();

    expect(adapter.getStatus().status).toBe('saved');
    const documentWrites = putSpy.mock.calls.filter(([storeName]) => storeName === STORAGE_CONFIG.stores.documents);
    expect(documentWrites.length).toBe(1);
    expect(statuses).toContain('unsaved');
    expect(statuses).toContain('saved');

    // Simulate full browser reload with brand-new DocStore
    const loaded = await adapter.loadBoard('reload-room');
    expect(loaded.found).toBe(true);
    expect(loaded.recovered).toBe(false);

    const reloadedStore = new DocStore('reload-room');
    reloadedStore.hydrateFromPersistence(loaded.record);
    expect(reloadedStore.getObjectCount()).toBe(5);
    expect(reloadedStore.getTitle()).toBe('Sprint Canvas');
    expect(reloadedStore.canUndo()).toBe(false);

    store.destroy();
    reloadedStore.destroy();
    adapter.destroy();
  });

  it('recovers from corrupted primary record using the latest valid backup snapshot', async () => {
    const { adapter, dbService } = createTestEnv();
    await adapter.initialize();

    const store = new DocStore('recover-room');
    store.setTitle('Important Diagram', 'init');
    adapter.attachDocStore(store);

    store.addObject(createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_safe_01', x: 10, y: 10, width: 100, height: 60 }));
    await adapter.flush();

    // Corrupt primary document record directly in IndexedDB
    await dbService.put(STORAGE_CONFIG.stores.documents, {
      id: 'recover-room',
      format: 'nym-board',
      schemaVersion: 1,
      title: 'Corrupted',
      createdAt: 100,
      updatedAt: 200,
      objects: [{ id: 'broken', type: 'rect', x: 'NaN' }],
    });

    const loaded = await adapter.loadBoard('recover-room');
    expect(loaded.found).toBe(true);
    expect(loaded.recovered).toBe(true);
    expect(loaded.record.objects).toHaveLength(1);
    expect(loaded.record.objects[0].id).toBe('rect_safe_01');

    // Corrupted board must be skipped in listBoards safely
    const listed = await adapter.listBoards();
    expect(listed.skippedCorrupted).toBe(1);
    expect(listed.boards).toHaveLength(0);

    store.destroy();
    adapter.destroy();
  });

  it('prevents stale async saves from overwriting newer revisions', async () => {
    const { adapter, dbService } = createTestEnv({ debounceMs: 5000 });
    await adapter.initialize();

    const store = new DocStore('stale-room');
    adapter.attachDocStore(store);

    const originalPut = dbService.put.bind(dbService);
    let releaseFirstWrite;
    let firstWriteStarted = false;
    vi.spyOn(dbService, 'put').mockImplementation((storeName, record) => {
      if (storeName === STORAGE_CONFIG.stores.documents && !firstWriteStarted) {
        firstWriteStarted = true;
        return new Promise((resolve) => {
          releaseFirstWrite = () => resolve(originalPut(storeName, record));
        });
      }
      return originalPut(storeName, record);
    });

    store.addObject(createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_01', x: 0, y: 0, width: 40, height: 40 }));
    const firstFlush = adapter.flush();

    // Wait a tick until first write is in flight, then add a newer edit and queue second flush
    await Promise.resolve();
    await Promise.resolve();
    store.addObject(createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_02', x: 80, y: 0, width: 40, height: 40 }));
    const secondFlush = adapter.flush();

    releaseFirstWrite();
    await Promise.all([firstFlush, secondFlush]);

    const finalRecord = await adapter.loadBoard('stale-room');
    expect(finalRecord.found).toBe(true);
    expect(finalRecord.record.objects.map((o) => o.id).sort()).toEqual(['rect_01', 'rect_02']);
    expect(adapter.getStatus().status).toBe('saved');

    store.destroy();
    adapter.destroy();
  });

  it('handles quota exceeded and unavailable storage gracefully with retry recovery', async () => {
    // 1. Unavailable IndexedDB
    const unavailableDb = new IndexedDBService({ indexedDB: null });
    const unavailableAdapter = new PersistenceAdapter({ dbService: unavailableDb });
    const initOk = await unavailableAdapter.initialize();
    expect(initOk).toBe(false);
    expect(unavailableAdapter.getStatus().status).toBe('unavailable');
    unavailableAdapter.destroy();

    // 2. QuotaExceededError followed by successful retry
    const { mockIdb, adapter } = createTestEnv({ debounceMs: 5000 });
    await adapter.initialize();

    const store = new DocStore('quota-room');
    adapter.attachDocStore(store);
    store.addObject(createBoardObject(OBJECT_TYPES.RECT, { id: 'rq1', x: 0, y: 0, width: 50, height: 50 }));

    const quotaErr = new Error('Storage full');
    quotaErr.name = 'QuotaExceededError';
    mockIdb._env.injectWriteError = quotaErr;

    await expect(adapter.flush()).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
    expect(adapter.getStatus().status).toBe('error');

    // Clear simulated quota pressure and retry
    mockIdb._env.injectWriteError = null;
    await adapter.retrySave();
    expect(adapter.getStatus().status).toBe('saved');
    expect((await adapter.loadBoard('quota-room')).record.objects).toHaveLength(1);

    store.destroy();
    adapter.destroy();
  });
});
