import { DEFAULT_BOARD_TITLE } from '../app/config.js';
import { createRoomId } from '../utils/ids.js';
import {
  ALLOWED_IMAGE_MIME_TYPES,
  MAX_ASSET_BYTES,
  isValidAssetHash,
  normalizeRoomId,
  sanitizeBoardTitle,
} from '../utils/validation.js';
import { STORAGE_CONFIG } from './storage-constants.js';
import {
  IndexedDBService,
  normalizeStorageError,
  cloneUint8Array,
  requestPersistentStorage,
  TEMP_MEMORY_FALLBACK_MESSAGE,
  isFallbackEligibleStorageError,
} from './indexeddb-service.js';
import {
  serializeBoardDocument,
  validateStoredRecord,
  summarizeStoredRecord,
} from './document-record.js';

const LAST_ACTIVE_BOARD_KEY = 'lastActiveBoardId';
const ALLOWED_ASSET_MIME_SET = new Set(ALLOWED_IMAGE_MIME_TYPES);

/**
 * Computes lowercase hex SHA-256 digest of raw binary asset bytes for content addressing.
 */
export async function computeAssetHash(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new Error('Asset bytes must be a non-empty Uint8Array.');
  }
  if (!globalThis.crypto?.subtle?.digest) {
    throw new Error('Web Crypto SHA-256 is unavailable in this environment.');
  }
  const copy = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes
    : bytes.slice();
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Decoupled persistence adapter connecting Yjs DocStore to IndexedDB.
 * Falls back transparently to in-session memory when IndexedDB is blocked or
 * throws UnknownError/InvalidStateError/SecurityError so drawing never breaks.
 */
export class PersistenceAdapter {
  constructor({
    dbService = new IndexedDBService(),
    debounceMs = STORAGE_CONFIG.autosaveDebounceMs,
    maxSnapshotsPerBoard = STORAGE_CONFIG.maxSnapshotsPerBoard,
    onStatusChange = () => {},
  } = {}) {
    this.db = dbService;
    this.debounceMs = debounceMs;
    this.maxSnapshotsPerBoard = maxSnapshotsPerBoard;
    this._onStatusChange = onStatusChange;

    this._docStore = null;
    this._unsubscribe = null;
    this._debounceTimer = null;
    this._saveInFlight = false;
    this._saveQueuePromise = Promise.resolve();

    this._boardCreatedAt = Date.now();
    this._revision = 0;
    this._savedRevision = 0;
    this._status = 'idle'; // 'idle' | 'unsaved' | 'saving' | 'saved' | 'error' | 'unavailable'
    this._lastError = null;
    this._lastSavedAt = null;
    this._lastChangeOrigin = 'local';

    // Seamless in-memory fallback backing stores used when IndexedDB is blocked/failing
    this._usingMemoryFallback = false;
    this._memoryDocs = new Map();
    this._memoryAssets = new Map();
    this._memoryLastActiveBoardId = null;
  }

  getStatus() {
    return {
      status: this._status,
      error: this._lastError,
      lastSavedAt: this._lastSavedAt,
      revision: this._revision,
      savedRevision: this._savedRevision,
      lastChangeOrigin: this._lastChangeOrigin,
      temporaryMemory: this._usingMemoryFallback,
    };
  }

  _setStatus(status, extra = {}) {
    this._status = status;
    if ('error' in extra) {
      this._lastError = extra.error;
    }
    if ('lastSavedAt' in extra) {
      this._lastSavedAt = extra.lastSavedAt;
    }
    this._onStatusChange(this.getStatus());
  }

  _activateMemoryFallback(reason = TEMP_MEMORY_FALLBACK_MESSAGE) {
    this._usingMemoryFallback = true;
    this._setStatus('unavailable', { error: reason || TEMP_MEMORY_FALLBACK_MESSAGE });
  }

  _saveRecordToMemory(record) {
    const safeRecord = serializeBoardDocument({
      ...record,
      yjsState: cloneUint8Array(record.yjsState),
    });
    this._memoryDocs.set(safeRecord.id, safeRecord);
    this._memoryLastActiveBoardId = safeRecord.id;
    return safeRecord;
  }

  async _flushMemoryToDb() {
    for (const doc of this._memoryDocs.values()) {
      try {
        await this.db.put(STORAGE_CONFIG.stores.documents, doc);
        await this._storeRecoverySnapshot(doc);
      } catch {
        // Active doc flush will report any remaining failure.
      }
    }
    for (const asset of this._memoryAssets.values()) {
      try {
        await this.db.put(STORAGE_CONFIG.stores.assets, asset);
      } catch {
        // Non-fatal
      }
    }
    if (this._memoryLastActiveBoardId) {
      try {
        await this.setLastActiveBoardId(this._memoryLastActiveBoardId);
      } catch {
        // Non-fatal
      }
    }
  }

  async initialize() {
    if (!this.db.isSupported()) {
      this._activateMemoryFallback(TEMP_MEMORY_FALLBACK_MESSAGE);
      return false;
    }

    try {
      await requestPersistentStorage().catch(() => {});
      await this.db.open();
      this._usingMemoryFallback = false;
      this._setStatus('saved', { error: null });
      return true;
    } catch (error) {
      const normalized = normalizeStorageError(error);
      const fallbackMsg =
        normalized.code === 'UNAVAILABLE' || isFallbackEligibleStorageError(error)
          ? TEMP_MEMORY_FALLBACK_MESSAGE
          : normalized.message;
      this._activateMemoryFallback(fallbackMsg);
      return false;
    }
  }

  attachDocStore(docStore, metadata = {}) {
    this.detachDocStore();
    this._docStore = docStore;
    this._boardCreatedAt = metadata.createdAt ?? Date.now();
    this._revision = metadata.revision ?? 0;
    this._savedRevision = this._revision;
    this._lastSavedAt = metadata.updatedAt ?? null;

    this._unsubscribe = docStore.subscribe((origin) => {
      if (origin === 'hydrate' || origin === 'init') {
        return;
      }
      this.markDirty(origin === 'remote' ? 'remote' : 'local');
    });
  }

  detachDocStore() {
    this._clearDebounceTimer();
    if (this._unsubscribe) {
      this._unsubscribe();
      this._unsubscribe = null;
    }
    this._docStore = null;
  }

  _clearDebounceTimer() {
    if (this._debounceTimer !== null) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
  }

  markDirty(origin = 'local') {
    if (!this._docStore) {
      return;
    }
    this._lastChangeOrigin = origin;
    this._revision += 1;
    if (this._status === 'unavailable' || this._usingMemoryFallback) {
      const snapshot = this._captureSnapshot(this._docStore, this._revision);
      this._saveRecordToMemory(snapshot);
      this._savedRevision = this._revision;
      this._lastSavedAt = snapshot.updatedAt;
      return;
    }
    this._setStatus('unsaved', { error: null });
    this._clearDebounceTimer();
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null;
      this.flush().catch(() => {
        // Error state is already reported via _setStatus('error').
      });
    }, this.debounceMs);
  }

  /**
   * Serializes saves and guarantees stale async snapshots never overwrite newer revisions.
   */
  flush() {
    this._clearDebounceTimer();
    if (!this._docStore) {
      return Promise.resolve({ skipped: true });
    }
    if (this._status === 'unavailable' || this._usingMemoryFallback) {
      const snapshot = this._captureSnapshot(this._docStore, Math.max(1, this._revision));
      this._saveRecordToMemory(snapshot);
      this._savedRevision = Math.max(this._savedRevision, snapshot.revision);
      this._lastSavedAt = snapshot.updatedAt;
      return Promise.resolve({ skipped: true, unavailable: true, temporaryMemory: true });
    }
    if (this._revision === this._savedRevision && this._status === 'saved') {
      return Promise.resolve({ skipped: true });
    }

    const targetRevision = this._revision;
    const storeSnapshot = this._captureSnapshot(this._docStore, targetRevision);

    this._saveQueuePromise = this._saveQueuePromise
      .catch(() => {})
      .then(() => this._writeIfLatest(storeSnapshot));

    return this._saveQueuePromise;
  }

  _captureSnapshot(docStore, revision) {
    const now = Date.now();
    const rawState = docStore.encodeState();
    return serializeBoardDocument({
      id: docStore.roomId,
      title: docStore.getTitle(DEFAULT_BOARD_TITLE),
      objects: docStore.getAllObjects(),
      yjsState: cloneUint8Array(rawState),
      revision: Math.max(1, revision),
      createdAt: this._boardCreatedAt,
      updatedAt: now,
    });
  }

  async _writeIfLatest(record) {
    // Drop stale snapshot if a newer revision has already been written.
    if (record.revision < this._savedRevision) {
      return { skipped: true, stale: true };
    }
    // Also skip writing an older snapshot if newer edits are already queued ahead of us.
    if (record.revision < this._revision) {
      return { skipped: true, superseded: true };
    }

    this._saveInFlight = true;
    this._setStatus('saving', { error: null });

    try {
      await this.db.put(STORAGE_CONFIG.stores.documents, record);
      await this.setLastActiveBoardId(record.id);
      await this._storeRecoverySnapshot(record);

      if (record.revision >= this._savedRevision) {
        this._savedRevision = record.revision;
      }

      if (this._savedRevision >= this._revision) {
        this._setStatus('saved', { error: null, lastSavedAt: record.updatedAt });
      } else {
        this._setStatus('unsaved', { error: null, lastSavedAt: record.updatedAt });
      }

      return { saved: true, revision: record.revision, updatedAt: record.updatedAt };
    } catch (error) {
      const normalized = normalizeStorageError(error);
      if (normalized.code !== 'QUOTA_EXCEEDED' && isFallbackEligibleStorageError(error)) {
        this._saveRecordToMemory(record);
        this._savedRevision = Math.max(this._savedRevision, record.revision);
        this._lastSavedAt = record.updatedAt;
        this._activateMemoryFallback(TEMP_MEMORY_FALLBACK_MESSAGE);
        return { saved: false, temporaryMemory: true, revision: record.revision, updatedAt: record.updatedAt };
      }
      this._setStatus('error', { error: normalized.message });
      throw normalized;
    } finally {
      this._saveInFlight = false;
    }
  }

  async _storeRecoverySnapshot(record) {
    const snapshotRecord = {
      ...record,
      objects: Array.isArray(record.objects) ? record.objects.slice() : [],
      yjsState: cloneUint8Array(record.yjsState),
      snapshotId: `${record.id}:${record.revision}:${record.updatedAt}`,
      boardId: record.id,
    };

    try {
      await this.db.put(STORAGE_CONFIG.stores.snapshots, snapshotRecord);
      const existing = await this.db.getAllByIndex(
        STORAGE_CONFIG.stores.snapshots,
        'boardId',
        record.id,
      );
      if (existing.length > this.maxSnapshotsPerBoard) {
        existing.sort((a, b) => (b.revision - a.revision) || (b.updatedAt - a.updatedAt));
        const obsoleteKeys = existing
          .slice(this.maxSnapshotsPerBoard)
          .map((item) => item.snapshotId);
        await this.db.deleteMany(STORAGE_CONFIG.stores.snapshots, obsoleteKeys);
      }
    } catch {
      // Snapshot pruning failures must not mark an already committed primary save as failed.
    }
  }

  async retrySave() {
    if (!this._docStore) {
      return { skipped: true };
    }
    if (this._status === 'unavailable' || this._usingMemoryFallback) {
      if (typeof this.db.resetAndReopen === 'function') {
        this.db.close?.();
      }
      const ready = await this.initialize();
      if (!ready) {
        return { skipped: true, unavailable: true, temporaryMemory: true };
      }
      await this._flushMemoryToDb();
    } else if (typeof this.db.resetAndReopen === 'function' && this._status === 'error') {
      try {
        await this.db.resetAndReopen();
      } catch (error) {
        const normalized = normalizeStorageError(error);
        if (normalized.code !== 'QUOTA_EXCEEDED' && isFallbackEligibleStorageError(error)) {
          const snapshot = this._captureSnapshot(this._docStore, Math.max(1, this._revision));
          this._saveRecordToMemory(snapshot);
          this._activateMemoryFallback(TEMP_MEMORY_FALLBACK_MESSAGE);
          return { skipped: true, unavailable: true, temporaryMemory: true };
        }
        this._setStatus('error', { error: normalized.message });
        throw normalized;
      }
    }
    if (this._revision <= this._savedRevision) {
      this._revision += 1;
    }
    return this.flush();
  }

  async getLastActiveBoardId() {
    if (this._usingMemoryFallback || !this.db.isSupported()) {
      return normalizeRoomId(this._memoryLastActiveBoardId);
    }
    try {
      const entry = await this.db.get(STORAGE_CONFIG.stores.meta, LAST_ACTIVE_BOARD_KEY);
      return normalizeRoomId(entry?.value) || normalizeRoomId(this._memoryLastActiveBoardId);
    } catch {
      return normalizeRoomId(this._memoryLastActiveBoardId);
    }
  }

  async setLastActiveBoardId(boardId) {
    const safeId = normalizeRoomId(boardId);
    if (!safeId) {
      return;
    }
    this._memoryLastActiveBoardId = safeId;
    if (this._usingMemoryFallback || !this.db.isSupported()) {
      return;
    }
    await this.db.put(STORAGE_CONFIG.stores.meta, {
      key: LAST_ACTIVE_BOARD_KEY,
      value: safeId,
      updatedAt: Date.now(),
    });
  }

  async loadBoard(boardId) {
    const safeId = normalizeRoomId(boardId);
    if (!safeId) {
      return { found: false, corrupted: false, error: 'Invalid board identifier.' };
    }

    if (this._status === 'unavailable' || this._usingMemoryFallback) {
      const mem = this._memoryDocs.get(safeId);
      if (mem) {
        return { found: true, recovered: false, temporaryMemory: true, record: mem };
      }
      return { found: false, corrupted: false, unavailable: true, temporaryMemory: true };
    }

    let primaryInvalidReason = null;
    try {
      const raw = await this.db.get(STORAGE_CONFIG.stores.documents, safeId);
      if (raw !== undefined) {
        const validation = validateStoredRecord(raw);
        if (validation.valid) {
          return {
            found: true,
            recovered: false,
            record: validation.record,
          };
        }
        primaryInvalidReason = validation.reason;
      }
    } catch (error) {
      const normalized = normalizeStorageError(error);
      if (isFallbackEligibleStorageError(error)) {
        this._activateMemoryFallback(TEMP_MEMORY_FALLBACK_MESSAGE);
        const mem = this._memoryDocs.get(safeId);
        if (mem) {
          return { found: true, recovered: false, temporaryMemory: true, record: mem };
        }
        return {
          found: false,
          corrupted: false,
          unavailable: true,
          temporaryMemory: true,
          error: normalized.message,
        };
      }
      return { found: false, corrupted: false, error: normalized.message };
    }

    // Attempt recovery from the newest valid backup snapshot.
    try {
      const snapshots = await this.db.getAllByIndex(
        STORAGE_CONFIG.stores.snapshots,
        'boardId',
        safeId,
      );
      snapshots.sort((a, b) => (b.revision - a.revision) || (b.updatedAt - a.updatedAt));

      for (const candidate of snapshots) {
        const validation = validateStoredRecord(candidate);
        if (validation.valid) {
          return {
            found: true,
            recovered: true,
            reason: primaryInvalidReason || 'Recovered from last valid backup snapshot.',
            record: validation.record,
          };
        }
      }
    } catch {
      // Ignore snapshot query errors and report primary outcome.
    }

    return {
      found: false,
      corrupted: Boolean(primaryInvalidReason),
      reason: primaryInvalidReason,
    };
  }

  async listBoards() {
    if (this._status === 'unavailable' || this._usingMemoryFallback) {
      const boards = Array.from(this._memoryDocs.values())
        .map((rec) => summarizeStoredRecord(rec))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      return { boards, skippedCorrupted: 0, temporaryMemory: true };
    }

    try {
      const rawRecords = await this.db.getAll(STORAGE_CONFIG.stores.documents);
      const boards = [];
      let skippedCorrupted = 0;

      for (const raw of rawRecords) {
        const validation = validateStoredRecord(raw);
        if (!validation.valid) {
          skippedCorrupted += 1;
          continue;
        }
        boards.push(summarizeStoredRecord(validation.record));
      }

      boards.sort((a, b) => b.updatedAt - a.updatedAt);
      return { boards, skippedCorrupted };
    } catch (error) {
      const normalized = normalizeStorageError(error);
      if (isFallbackEligibleStorageError(error)) {
        this._activateMemoryFallback(TEMP_MEMORY_FALLBACK_MESSAGE);
        const boards = Array.from(this._memoryDocs.values())
          .map((rec) => summarizeStoredRecord(rec))
          .sort((a, b) => b.updatedAt - a.updatedAt);
        return { boards, skippedCorrupted: 0, temporaryMemory: true, error: TEMP_MEMORY_FALLBACK_MESSAGE };
      }
      this._setStatus('error', { error: normalized.message });
      return { boards: [], skippedCorrupted: 0, error: normalized.message };
    }
  }

  async createBoard({ id = createRoomId(), title = DEFAULT_BOARD_TITLE } = {}) {
    const safeId = normalizeRoomId(id) || createRoomId();
    const now = Date.now();
    const record = serializeBoardDocument({
      id: safeId,
      title: sanitizeBoardTitle(title, DEFAULT_BOARD_TITLE),
      objects: [],
      yjsState: null,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    });

    if (this._status !== 'unavailable' && !this._usingMemoryFallback) {
      try {
        await this.db.put(STORAGE_CONFIG.stores.documents, record);
        await this.setLastActiveBoardId(safeId);
        await this._storeRecoverySnapshot(record);
      } catch (error) {
        if (isFallbackEligibleStorageError(error)) {
          this._saveRecordToMemory(record);
          this._activateMemoryFallback(TEMP_MEMORY_FALLBACK_MESSAGE);
        } else {
          throw normalizeStorageError(error);
        }
      }
    } else {
      this._saveRecordToMemory(record);
    }

    return record;
  }

  async renameBoard(boardId, title) {
    const safeId = normalizeRoomId(boardId);
    const cleanTitle = sanitizeBoardTitle(title, DEFAULT_BOARD_TITLE);
    if (!safeId) {
      throw new Error('Invalid board identifier.');
    }

    // If renaming the currently attached board, update DocStore so Yjs stays authoritative.
    if (this._docStore && this._docStore.roomId === safeId) {
      this._docStore.setTitle(cleanTitle);
      await this.flush();
      return { id: safeId, title: cleanTitle };
    }

    const loaded = await this.loadBoard(safeId);
    if (!loaded.found) {
      throw new Error('Board not found or corrupted.');
    }

    const updated = serializeBoardDocument({
      ...loaded.record,
      title: cleanTitle,
      revision: loaded.record.revision + 1,
      updatedAt: Date.now(),
    });
    if (this._status === 'unavailable' || this._usingMemoryFallback) {
      this._saveRecordToMemory(updated);
      return summarizeStoredRecord(updated);
    }
    try {
      await this.db.put(STORAGE_CONFIG.stores.documents, updated);
      await this._storeRecoverySnapshot(updated);
    } catch (error) {
      if (isFallbackEligibleStorageError(error)) {
        this._saveRecordToMemory(updated);
        this._activateMemoryFallback(TEMP_MEMORY_FALLBACK_MESSAGE);
      } else {
        throw normalizeStorageError(error);
      }
    }
    return summarizeStoredRecord(updated);
  }

  async deleteBoard(boardId) {
    const safeId = normalizeRoomId(boardId);
    if (!safeId) {
      throw new Error('Invalid board identifier.');
    }

    if (this._docStore && this._docStore.roomId === safeId) {
      this._clearDebounceTimer();
    }

    this._memoryDocs.delete(safeId);
    if (this._memoryLastActiveBoardId === safeId) {
      this._memoryLastActiveBoardId = null;
    }

    if (this._status === 'unavailable' || this._usingMemoryFallback) {
      return;
    }

    try {
      await this.db.delete(STORAGE_CONFIG.stores.documents, safeId);
      try {
        const snapshots = await this.db.getAllByIndex(
          STORAGE_CONFIG.stores.snapshots,
          'boardId',
          safeId,
        );
        await this.db.deleteMany(
          STORAGE_CONFIG.stores.snapshots,
          snapshots.map((item) => item.snapshotId),
        );
      } catch {
        // Ignore snapshot cleanup error after primary deletion succeeds.
      }

      const lastActive = await this.getLastActiveBoardId();
      if (lastActive === safeId) {
        await this.db.delete(STORAGE_CONFIG.stores.meta, LAST_ACTIVE_BOARD_KEY);
      }
    } catch (error) {
      if (isFallbackEligibleStorageError(error)) {
        this._activateMemoryFallback(TEMP_MEMORY_FALLBACK_MESSAGE);
        return;
      }
      throw normalizeStorageError(error);
    }
  }

  /**
   * Stores a deduplicated binary asset keyed by its verified SHA-256 digest.
   * Rejects mismatched declared hashes, unsupported MIME types, and oversized blobs.
   */
  async putAsset({ bytes, mimeType, hash = null, createdAt = Date.now() } = {}) {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
      throw new Error('Asset payload must be a non-empty Uint8Array.');
    }
    if (bytes.byteLength > MAX_ASSET_BYTES) {
      throw new Error('Asset exceeds maximum allowed size (2 MB).');
    }
    const cleanMime = typeof mimeType === 'string' ? mimeType.trim().toLowerCase() : '';
    if (!ALLOWED_ASSET_MIME_SET.has(cleanMime)) {
      throw new Error('Unsupported asset MIME type.');
    }

    const computedHash = await computeAssetHash(bytes);
    if (hash !== null && hash !== undefined && hash !== '') {
      const normalizedHash = String(hash).trim().toLowerCase();
      if (!isValidAssetHash(normalizedHash) || normalizedHash !== computedHash) {
        throw new Error('Asset integrity verification failed (SHA-256 mismatch).');
      }
    }

    const record = {
      hash: computedHash,
      mimeType: cleanMime,
      byteLength: bytes.byteLength,
      bytes: cloneUint8Array(bytes) || new Uint8Array(bytes),
      createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
    };

    if (this._status === 'unavailable' || this._usingMemoryFallback || !this.db.isSupported()) {
      const existed = this._memoryAssets.has(computedHash);
      this._memoryAssets.set(computedHash, record);
      return {
        hash: computedHash,
        deduplicated: existed,
        byteLength: bytes.byteLength,
        persisted: false,
      };
    }

    const existing = await this.db.get(STORAGE_CONFIG.stores.assets, computedHash).catch(() => null);
    if (existing && existing.hash === computedHash) {
      return {
        hash: computedHash,
        deduplicated: true,
        byteLength: existing.byteLength || bytes.byteLength,
        persisted: true,
      };
    }

    try {
      await this.db.put(STORAGE_CONFIG.stores.assets, record);
      return { hash: computedHash, deduplicated: false, byteLength: bytes.byteLength, persisted: true };
    } catch (error) {
      if (isFallbackEligibleStorageError(error)) {
        this._memoryAssets.set(computedHash, record);
        this._activateMemoryFallback(TEMP_MEMORY_FALLBACK_MESSAGE);
        return { hash: computedHash, deduplicated: false, byteLength: bytes.byteLength, persisted: false };
      }
      throw normalizeStorageError(error);
    }
  }

  async getAsset(hash) {
    const normalizedHash = typeof hash === 'string' ? hash.trim().toLowerCase() : '';
    if (!isValidAssetHash(normalizedHash)) {
      return null;
    }
    const memEntry = this._memoryAssets.get(normalizedHash);
    if (this._status === 'unavailable' || this._usingMemoryFallback || !this.db.isSupported()) {
      return memEntry ? { ...memEntry, bytes: cloneUint8Array(memEntry.bytes) } : null;
    }
    try {
      const entry = await this.db.get(STORAGE_CONFIG.stores.assets, normalizedHash);
      if (!entry || entry.hash !== normalizedHash) {
        return memEntry ? { ...memEntry, bytes: cloneUint8Array(memEntry.bytes) } : null;
      }
      if (entry.bytes instanceof Uint8Array) {
        return { ...entry, bytes: new Uint8Array(entry.bytes) };
      }
      if (ArrayBuffer.isView(entry.bytes)) {
        return {
          ...entry,
          bytes: new Uint8Array(
            entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength),
          ),
        };
      }
      return null;
    } catch {
      return memEntry ? { ...memEntry, bytes: cloneUint8Array(memEntry.bytes) } : null;
    }
  }

  async hasAsset(hash) {
    const asset = await this.getAsset(hash);
    return Boolean(asset);
  }

  async deleteAsset(hash) {
    const normalizedHash = typeof hash === 'string' ? hash.trim().toLowerCase() : '';
    if (!isValidAssetHash(normalizedHash)) {
      return false;
    }
    const removedMem = this._memoryAssets.delete(normalizedHash);
    if (this._status === 'unavailable' || this._usingMemoryFallback || !this.db.isSupported()) {
      return removedMem;
    }
    await this.db.delete(STORAGE_CONFIG.stores.assets, normalizedHash);
    return true;
  }

  async listAssetHashes() {
    const memHashes = Array.from(this._memoryAssets.keys()).filter((h) => isValidAssetHash(h));
    if (this._status === 'unavailable' || this._usingMemoryFallback || !this.db.isSupported()) {
      return memHashes;
    }
    try {
      const records = await this.db.getAll(STORAGE_CONFIG.stores.assets);
      const merged = new Set(memHashes);
      for (const entry of records) {
        if (isValidAssetHash(entry?.hash)) {
          merged.add(entry.hash);
        }
      }
      return Array.from(merged);
    } catch {
      return memHashes;
    }
  }

  destroy() {
    this.detachDocStore();
    this.db.close();
  }
}
