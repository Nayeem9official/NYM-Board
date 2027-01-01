import { STORAGE_CONFIG } from './storage-constants.js';

export class StorageError extends Error {
  constructor(code, message, cause = null) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
    this.cause = cause;
  }
}

export function cloneUint8Array(input) {
  if (!input) {
    return null;
  }
  if (input instanceof Uint8Array) {
    const copy = new Uint8Array(input.byteLength);
    copy.set(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
    return copy;
  }
  if (ArrayBuffer.isView(input)) {
    const copy = new Uint8Array(input.byteLength);
    copy.set(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
    return copy;
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input.slice(0));
  }
  return null;
}

export const TEMP_MEMORY_FALLBACK_MESSAGE =
  'Browser storage is unavailable right now — running in temporary memory. Export JSON backups to keep your work.';

export function extractStorageErrorDetails(error) {
  if (!error) {
    return { name: '', message: '', code: undefined };
  }
  if (typeof error === 'string') {
    return { name: '', message: error.trim(), code: undefined };
  }
  const eventTargetErr = error?.target?.error || error?.srcElement?.error || null;
  const cause = error?.cause || null;
  const root = cause || eventTargetErr || error;
  const nestedTargetErr = root?.target?.error || root?.srcElement?.error || null;
  const leaf = nestedTargetErr || root;

  let name = String(leaf?.name || root?.name || eventTargetErr?.name || error?.name || '').trim();
  if (name === 'Error' || name === 'StorageError') {
    const innerName = String(nestedTargetErr?.name || cause?.name || eventTargetErr?.name || '').trim();
    if (innerName && innerName !== 'Error' && innerName !== 'StorageError') {
      name = innerName;
    }
  }
  const message = String(
    leaf?.message || root?.message || eventTargetErr?.message || error?.message || '',
  ).trim();
  const code = leaf?.code ?? root?.code ?? eventTargetErr?.code ?? error?.code;

  return { name, message, code };
}

export function isRecoverableConnectionError(error) {
  const { name, message, code } = extractStorageErrorDetails(error);
  const lowerMsg = message.toLowerCase();
  return (
    name === 'InvalidStateError' ||
    name === 'TransactionInactiveError' ||
    name === 'UnknownError' ||
    name === 'AbortError' ||
    code === 'BLOCKED' ||
    lowerMsg.includes('closing') ||
    lowerMsg.includes('closed') ||
    lowerMsg.includes('blocked') ||
    lowerMsg.includes('database connection')
  );
}

export function isFallbackEligibleStorageError(error) {
  const { name, code } = extractStorageErrorDetails(error);
  return (
    name === 'UnknownError' ||
    name === 'SecurityError' ||
    name === 'InvalidStateError' ||
    name === 'VersionError' ||
    code === 'UNAVAILABLE' ||
    code === 'BLOCKED'
  );
}

export function formatStorageErrorMessage(error) {
  if (!error) {
    return 'Unable to save to local browser storage (Unknown error)';
  }

  if (typeof error === 'string') {
    const trimmed = error.trim();
    if (
      trimmed === 'Storage full — free up device space or export old boards to JSON.' ||
      trimmed === 'Browser storage is blocked (check Private/Incognito mode or site cookie permissions).' ||
      trimmed === TEMP_MEMORY_FALLBACK_MESSAGE
    ) {
      return trimmed;
    }
    if (trimmed.startsWith('Unable to save to local browser storage (')) {
      return trimmed;
    }
    if (trimmed === 'QuotaExceededError') {
      return 'Storage full — free up device space or export old boards to JSON.';
    }
    if (trimmed === 'SecurityError' || trimmed === 'InvalidStateError') {
      return 'Browser storage is blocked (check Private/Incognito mode or site cookie permissions).';
    }
    if (trimmed === 'UnknownError') {
      return TEMP_MEMORY_FALLBACK_MESSAGE;
    }
    if (trimmed === 'Unable to save to local browser storage.') {
      return 'Unable to save to local browser storage (Unknown error)';
    }
    return `Unable to save to local browser storage (${trimmed || 'Unknown error'})`;
  }

  const { name: errorName, message: errorMessage, code } = extractStorageErrorDetails(error);

  if (
    errorName === 'QuotaExceededError' ||
    code === 22 ||
    code === 1014 ||
    error?.code === 'QUOTA_EXCEEDED'
  ) {
    return 'Storage full — free up device space or export old boards to JSON.';
  }

  if (
    errorName === 'SecurityError' ||
    errorName === 'InvalidStateError' ||
    error?.code === 'UNAVAILABLE'
  ) {
    return 'Browser storage is blocked (check Private/Incognito mode or site cookie permissions).';
  }

  if (errorName === 'UnknownError' || code === 'BLOCKED') {
    return TEMP_MEMORY_FALLBACK_MESSAGE;
  }

  if (errorMessage === TEMP_MEMORY_FALLBACK_MESSAGE) {
    return TEMP_MEMORY_FALLBACK_MESSAGE;
  }

  const displayName = errorName && errorName !== 'Error' && errorName !== 'StorageError'
    ? errorName
    : errorMessage || 'Unknown error';
  return `Unable to save to local browser storage (${displayName})`;
}

export function normalizeStorageError(error, fallbackMessage = '') {
  if (error instanceof StorageError) {
    return error;
  }
  const { name: errorName, message: errorMessage, code } = extractStorageErrorDetails(error);
  if (errorName === 'QuotaExceededError' || code === 22 || code === 1014) {
    return new StorageError(
      'QUOTA_EXCEEDED',
      'Storage full — free up device space or export old boards to JSON.',
      error,
    );
  }
  if (errorName === 'SecurityError' || errorName === 'InvalidStateError') {
    return new StorageError(
      'UNAVAILABLE',
      'Browser storage is blocked (check Private/Incognito mode or site cookie permissions).',
      error,
    );
  }
  if (errorName === 'UnknownError') {
    return new StorageError('UNAVAILABLE', TEMP_MEMORY_FALLBACK_MESSAGE, error);
  }
  const displayDetail =
    errorName && errorName !== 'Error'
      ? errorName
      : errorMessage || 'Unknown error';
  const message = fallbackMessage || `Unable to save to local browser storage (${displayDetail})`;
  return new StorageError('TRANSACTION_ERROR', message, error);
}

export async function requestPersistentStorage() {
  try {
    if (
      typeof navigator !== 'undefined' &&
      navigator.storage &&
      typeof navigator.storage.persist === 'function'
    ) {
      let isPersisted = false;
      if (typeof navigator.storage.persisted === 'function') {
        isPersisted = await navigator.storage.persisted().catch(() => false);
      }
      if (!isPersisted) {
        await navigator.storage.persist().catch(() => false);
      }
    }
  } catch {
    // Non-fatal: Storage persistence request is an enhancement for mobile eviction protection.
  }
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
        new StorageError('UNAVAILABLE', 'Browser storage is blocked (check Private/Incognito mode or site cookie permissions).'),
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
        this.close();
        fail(new StorageError('BLOCKED', 'Database upgrade is blocked by another open tab.'));
      };

      request.onerror = (event) => {
        fail(request.error || event?.target?.error || new Error('Database open request failed.'));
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

        requestPersistentStorage().catch(() => {});
        resolve(db);
      };
    });

    return this._openPromise;
  }

  async _execRequest(storeName, mode, createRequest, isRetry = false) {
    let db;
    try {
      db = await this.open();
    } catch (err) {
      throw normalizeStorageError(err);
    }

    return new Promise((resolve, reject) => {
      let tx;
      let settled = false;
      const finishError = async (err) => {
        if (settled) return;
        settled = true;

        // If the database connection was closed, blocked, or hit a transient mobile UnknownError,
        // close the stale handle and retry once with a fresh connection.
        if (!isRetry && isRecoverableConnectionError(err)) {
          this.close();
          try {
            const retryResult = await this._execRequest(storeName, mode, createRequest, true);
            resolve(retryResult);
            return;
          } catch (retryErr) {
            reject(normalizeStorageError(retryErr));
            return;
          }
        }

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
        request.onerror = (event) => {
          finishError(request.error || event?.target?.error || new Error('IndexedDB request failed.'));
        };
        tx.oncomplete = () => {
          if (settled) return;
          settled = true;
          resolve(result);
        };
        tx.onabort = (event) => {
          finishError(tx.error || request.error || event?.target?.error || new Error('IndexedDB transaction aborted.'));
        };
        tx.onerror = (event) => {
          finishError(tx.error || request.error || event?.target?.error || new Error('IndexedDB transaction failed.'));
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
    if (!record || typeof record !== 'object') {
      return this._execRequest(storeName, 'readwrite', (store) => store.put(record));
    }
    // Cleanly clone binary buffers (yjsState, bytes) so structured clone never fails with DataCloneError
    let safeRecord = record;
    if (record.yjsState || record.bytes) {
      safeRecord = { ...record };
      if (record.yjsState) {
        safeRecord.yjsState = cloneUint8Array(record.yjsState);
      }
      if (record.bytes) {
        safeRecord.bytes = cloneUint8Array(record.bytes);
      }
    }
    return this._execRequest(storeName, 'readwrite', (store) => store.put(safeRecord));
  }

  delete(storeName, key) {
    return this._execRequest(storeName, 'readwrite', (store) => store.delete(key));
  }

  async deleteMany(storeName, keys) {
    if (!Array.isArray(keys) || keys.length === 0) {
      return;
    }
    const execute = async (isRetry = false) => {
      let db;
      try {
        db = await this.open();
      } catch (err) {
        throw normalizeStorageError(err);
      }
      return new Promise((resolve, reject) => {
        let settled = false;
        const finishError = async (err) => {
          if (settled) return;
          settled = true;
          if (!isRetry && isRecoverableConnectionError(err)) {
            this.close();
            try {
              await execute(true);
              resolve();
              return;
            } catch (retryErr) {
              reject(normalizeStorageError(retryErr));
              return;
            }
          }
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
          tx.onabort = (event) => finishError(tx.error || event?.target?.error || new Error('IndexedDB delete transaction aborted.'));
          tx.onerror = (event) => finishError(tx.error || event?.target?.error || new Error('IndexedDB delete transaction failed.'));
        } catch (error) {
          finishError(error);
        }
      });
    };
    return execute();
  }

  close() {
    if (this._db) {
      try {
        this._db.close();
      } catch {
        // Ignore close errors on already-closing connections
      }
      this._db = null;
    }
    this._openPromise = null;
  }

  resetAndReopen() {
    this.close();
    return this.open();
  }
}
