import { STORAGE_CONFIG } from './storage-constants.js';

export class StorageError extends Error {
  constructor(code, message, cause = null) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
    this.cause = cause;
  }
}

export function normalizeStorageError(error, fallbackMessage = 'Local storage operation failed.') {
  if (error instanceof StorageError) {
    return error;
  }
  const errorName = error?.name || '';
  if (errorName === 'QuotaExceededError' || error?.code === 22 || error?.code === 1014) {
    return new StorageError(
      'QUOTA_EXCEEDED',
      'Browser storage quota exceeded. Export boards to JSON and delete unused boards to free space.',
      error,
    );
  }
  if (errorName === 'SecurityError' || errorName === 'InvalidStateError') {
    return new StorageError('UNAVAILABLE', 'IndexedDB is unavailable in this browser context.', error);
  }
  return new StorageError('TRANSACTION_ERROR', error?.message || fallbackMessage, error);
}

/**
 * Default schema migration runner. Keeps version upgrades deterministic and additive.
 */
export function migrateSchema(db, oldVersion) {
  if (oldVersion < 1) {
    if (!db.objectStoreNames.contains(STORAGE_CONFIG.stores.documents)) {
      const docs = db.createObjectStore(STORAGE_CONFIG.stores.documents, { keyPath: 'id' });
      docs.createIndex('updatedAt', 'updatedAt', { unique: false });
    }

    if (!db.objectStoreNames.contains(STORAGE_CONFIG.stores.snapshots)) {
      const snaps = db.createObjectStore(STORAGE_CONFIG.stores.snapshots, { keyPath: 'snapshotId' });
      snaps.createIndex('boardId', 'boardId', { unique: false });
    }

    if (!db.objectStoreNames.contains(STORAGE_CONFIG.stores.meta)) {
      db.createObjectStore(STORAGE_CONFIG.stores.meta, { keyPath: 'key' });
    }
  }

  if (oldVersion < 2) {
    if (!db.objectStoreNames.contains(STORAGE_CONFIG.stores.assets)) {
      const assets = db.createObjectStore(STORAGE_CONFIG.stores.assets, { keyPath: 'hash' });
      assets.createIndex('createdAt', 'createdAt', { unique: false });
    }
  }
}

/**
 * Promise-based IndexedDB wrapper supporting custom factory injection for testing
 * and graceful degradation when storage is blocked or unavailable.
 */
export class IndexedDBService {
  constructor({
    indexedDB = globalThis.indexedDB,
    dbName = STORAGE_CONFIG.dbName,
    dbVersion = STORAGE_CONFIG.dbVersion,
    onUpgrade = migrateSchema,
  } = {}) {
    this._idb = indexedDB;
    this.dbName = dbName;
    this.dbVersion = dbVersion;
    this._onUpgrade = onUpgrade;
    this._db = null;
    this._openPromise = null;
  }

  isSupported() {
    return Boolean(this._idb && typeof this._idb.open === 'function');
  }

  open() {
    if (this._db) {
      return Promise.resolve(this._db);
    }
    if (this._openPromise) {
      return this._openPromise;
    }

    if (!this.isSupported()) {
      return Promise.reject(
        new StorageError('UNAVAILABLE', 'IndexedDB is not supported in this environment.'),
      );
    }

    this._openPromise = new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        this._openPromise = null;
        reject(normalizeStorageError(err, 'Failed to open local database.'));
      };

      let request;
      try {
        request = this._idb.open(this.dbName, this.dbVersion);
      } catch (error) {
        fail(error);
        return;
      }

      request.onupgradeneeded = (event) => {
        try {
          const db = request.result;
          const oldVersion = event?.oldVersion ?? 0;
          const newVersion = event?.newVersion ?? this.dbVersion;
          this._onUpgrade(db, oldVersion, newVersion, request.transaction);
        } catch (error) {
          fail(error);
        }
      };

      request.onblocked = () => {
        fail(new StorageError('BLOCKED', 'Database upgrade is blocked by another open tab.'));
      };

      request.onerror = () => {
        fail(request.error || new Error('Database open request failed.'));
      };

      request.onsuccess = () => {
        if (settled) return;
        settled = true;
        const db = request.result;
        this._db = db;
        this._openPromise = null;

        db.onversionchange = () => {
          this.close();
        };

        resolve(db);
      };
    });

    return this._openPromise;
  }

  async _execRequest(storeName, mode, createRequest) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      let tx;
      let settled = false;
      const finishError = (err) => {
        if (settled) return;
        settled = true;
        reject(normalizeStorageError(err));
      };

      try {
        tx = db.transaction([storeName], mode);
        const store = tx.objectStore(storeName);
        const request = createRequest(store);
        let result;

        request.onsuccess = () => {
          result = request.result;
        };
        request.onerror = () => {
          finishError(request.error);
        };
        tx.oncomplete = () => {
          if (settled) return;
          settled = true;
          resolve(result);
        };
        tx.onabort = () => {
          finishError(tx.error || request.error || new Error('IndexedDB transaction aborted.'));
        };
        tx.onerror = () => {
          finishError(tx.error || request.error || new Error('IndexedDB transaction failed.'));
        };
      } catch (error) {
        finishError(error);
      }
    });
  }

  get(storeName, key) {
    return this._execRequest(storeName, 'readonly', (store) => store.get(key));
  }

  getAll(storeName) {
    return this._execRequest(storeName, 'readonly', (store) => store.getAll());
  }

  getAllByIndex(storeName, indexName, value) {
    return this._execRequest(storeName, 'readonly', (store) => store.index(indexName).getAll(value));
  }

  put(storeName, record) {
    return this._execRequest(storeName, 'readwrite', (store) => store.put(record));
  }

  delete(storeName, key) {
    return this._execRequest(storeName, 'readwrite', (store) => store.delete(key));
  }

  async deleteMany(storeName, keys) {
    if (!Array.isArray(keys) || keys.length === 0) {
      return;
    }
    const db = await this.open();
    return new Promise((resolve, reject) => {
      let settled = false;
      const finishError = (err) => {
        if (settled) return;
        settled = true;
        reject(normalizeStorageError(err));
      };

      try {
        const tx = db.transaction([storeName], 'readwrite');
        const store = tx.objectStore(storeName);
        for (const key of keys) {
          store.delete(key);
        }
        tx.oncomplete = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        tx.onabort = () => finishError(tx.error || new Error('IndexedDB delete transaction aborted.'));
        tx.onerror = () => finishError(tx.error || new Error('IndexedDB delete transaction failed.'));
      } catch (error) {
        finishError(error);
      }
    });
  }

  close() {
    if (this._db) {
      this._db.close();
      this._db = null;
    }
    this._openPromise = null;
  }
}
