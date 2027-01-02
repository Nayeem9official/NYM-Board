import { base64ToUint8, uint8ToBase64 } from '../collaboration/message-protocol.js';
import { ALLOWED_IMAGE_MIME_TYPES, isValidAssetHash } from '../utils/validation.js';

const MAX_CACHE_ENTRIES = 64;
const MAX_RAW_ASSET_CACHE_ENTRIES = 32;
const ALLOWED_MIME_SET = new Set(ALLOWED_IMAGE_MIME_TYPES);

/**
 * Decodes and caches board image payloads as ImageBitmap instances so Canvas 2D
 * can render synced images under strict img-src 'self' with zero data:/blob: DOM URIs.
 * Supports both SHA-256 content-addressed assets (decoupled from Y.Map) and legacy inline base64.
 */
class ImageBitmapCache {
  constructor() {
    this._entries = new Map(); // key -> { bitmap, status: 'loading' | 'ready' | 'error' }
    this._rawAssets = new Map(); // hash -> { hash, mimeType, bytes, base64 }
    this._inFlight = new Map();
    this._listeners = new Set();
    this._missingAssetListeners = new Set();
    this._missingNotified = new Set();
    this._assetStore = null;
  }

  setAssetStore(assetStore) {
    this._assetStore = assetStore || null;
  }

  onReady(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  onAssetMissing(listener) {
    this._missingAssetListeners.add(listener);
    return () => this._missingAssetListeners.delete(listener);
  }

  _notifyReady() {
    for (const listener of this._listeners) {
      listener();
    }
  }

  _notifyMissingAsset(hash) {
    if (!isValidAssetHash(hash) || this._missingNotified.has(hash)) {
      return;
    }
    this._missingNotified.add(hash);
    for (const listener of this._missingAssetListeners) {
      listener(hash);
    }
  }

  _getKey(obj) {
    if (isValidAssetHash(obj.assetHash)) {
      return `asset:${obj.assetHash}`;
    }
    const data = typeof obj.imageData === 'string' ? obj.imageData : '';
    const head = data.slice(0, 24);
    const tail = data.slice(-16);
    return `${obj.id}:${obj.mimeType}:${data.length}:${head}:${tail}`;
  }

  _pruneIfNeeded() {
    while (this._entries.size > MAX_CACHE_ENTRIES) {
      const oldestKey = this._entries.keys().next().value;
      const oldest = this._entries.get(oldestKey);
      oldest?.bitmap?.close?.();
      this._entries.delete(oldestKey);
    }
  }

  _pruneRawAssetsIfNeeded() {
    while (this._rawAssets.size > MAX_RAW_ASSET_CACHE_ENTRIES) {
      const oldestKey = this._rawAssets.keys().next().value;
      this._rawAssets.delete(oldestKey);
    }
  }

  storeAssetBytes(hash, mimeType, bytes) {
    const normalizedHash = typeof hash === 'string' ? hash.trim().toLowerCase() : '';
    if (!isValidAssetHash(normalizedHash) || !ALLOWED_MIME_SET.has(mimeType) || !(bytes instanceof Uint8Array)) {
      return Promise.resolve(null);
    }

    this._missingNotified.delete(normalizedHash);
    this._rawAssets.delete(normalizedHash);
    this._rawAssets.set(normalizedHash, {
      hash: normalizedHash,
      mimeType,
      bytes: new Uint8Array(bytes),
      base64: null,
    });
    this._pruneRawAssetsIfNeeded();

    const key = `asset:${normalizedHash}`;
    const existing = this._entries.get(key);
    if (existing?.status === 'ready') {
      return Promise.resolve(existing.bitmap);
    }
    if (existing?.status === 'error') {
      this._entries.delete(key);
    }
    return this._decodeBytesIntoCache(key, mimeType, bytes);
  }

  getAssetRecord(hash) {
    const normalizedHash = typeof hash === 'string' ? hash.trim().toLowerCase() : '';
    if (!isValidAssetHash(normalizedHash)) {
      return null;
    }
    const existing = this._rawAssets.get(normalizedHash);
    if (!existing) {
      return null;
    }
    this._rawAssets.delete(normalizedHash);
    this._rawAssets.set(normalizedHash, existing);
    return existing;
  }

  getAssetBase64(hash) {
    const record = this.getAssetRecord(hash);
    if (!record) {
      return null;
    }
    if (!record.base64) {
      record.base64 = uint8ToBase64(record.bytes);
    }
    return record.base64;
  }

  _hasSupportedSource(obj) {
    if (!obj || obj.type !== 'image' || !ALLOWED_MIME_SET.has(obj.mimeType)) {
      return false;
    }
    return isValidAssetHash(obj.assetHash) || Boolean(obj.imageData);
  }

  getBitmap(obj) {
    if (!this._hasSupportedSource(obj)) {
      return null;
    }

    const key = this._getKey(obj);
    const existing = this._entries.get(key);
    if (existing) {
      // Touch entry for simple LRU ordering
      this._entries.delete(key);
      this._entries.set(key, existing);
      return existing.status === 'ready' ? existing.bitmap : null;
    }

    this.ensureLoaded(obj).catch(() => {});
    return null;
  }

  ensureLoaded(obj) {
    if (!this._hasSupportedSource(obj)) {
      return Promise.resolve(null);
    }

    const key = this._getKey(obj);
    const existing = this._entries.get(key);
    if (existing?.status === 'ready') {
      return Promise.resolve(existing.bitmap);
    }
    if (existing?.status === 'error') {
      return Promise.resolve(null);
    }
    if (this._inFlight.has(key)) {
      return this._inFlight.get(key);
    }

    if (isValidAssetHash(obj.assetHash)) {
      const cached = this.getAssetRecord(obj.assetHash);
      if (cached) {
        return this._decodeBytesIntoCache(key, cached.mimeType || obj.mimeType, cached.bytes);
      }

      if (this._assetStore && typeof this._assetStore.getAsset === 'function') {
        const promise = (async () => {
          try {
            const record = await this._assetStore.getAsset(obj.assetHash);
            if (!record || !(record.bytes instanceof Uint8Array)) {
              if (obj.imageData) {
                return await this._decodeBytes(key, obj.mimeType, base64ToUint8(obj.imageData));
              }
              this._notifyMissingAsset(obj.assetHash);
              return null;
            }
            this._rawAssets.set(obj.assetHash, {
              hash: obj.assetHash,
              mimeType: record.mimeType || obj.mimeType,
              bytes: new Uint8Array(record.bytes),
              base64: null,
            });
            this._pruneRawAssetsIfNeeded();
            return await this._decodeBytes(key, record.mimeType || obj.mimeType, record.bytes);
          } catch {
            this._notifyMissingAsset(obj.assetHash);
            return null;
          } finally {
            this._inFlight.delete(key);
          }
        })();
        this._inFlight.set(key, promise);
        return promise;
      }

      if (!obj.imageData) {
        this._notifyMissingAsset(obj.assetHash);
        return Promise.resolve(null);
      }
    }

    try {
      const bytes = base64ToUint8(obj.imageData);
      return this._decodeBytesIntoCache(key, obj.mimeType, bytes);
    } catch {
      this._entries.set(key, { status: 'error', bitmap: null });
      return Promise.resolve(null);
    }
  }

  async _decodeBytes(key, mimeType, bytes) {
    if (typeof globalThis.createImageBitmap !== 'function') {
      this._entries.set(key, { status: 'error', bitmap: null });
      return null;
    }

    this._entries.set(key, { status: 'loading', bitmap: null });
    this._pruneIfNeeded();

    try {
      const blob = new Blob([bytes], { type: mimeType });
      const bitmap = await globalThis.createImageBitmap(blob);
      this._entries.set(key, { status: 'ready', bitmap });
      this._notifyReady();
      return bitmap;
    } catch {
      this._entries.set(key, { status: 'error', bitmap: null });
      return null;
    }
  }

  _decodeBytesIntoCache(key, mimeType, bytes) {
    const existingInFlight = this._inFlight.get(key);
    if (existingInFlight) {
      return existingInFlight;
    }

    const promise = this._decodeBytes(key, mimeType, bytes).finally(() => {
      this._inFlight.delete(key);
    });

    this._inFlight.set(key, promise);
    return promise;
  }

  async ensureAllLoaded(objects = []) {
    const tasks = [];
    for (const obj of objects) {
      if (obj && obj.type === 'image') {
        tasks.push(this.ensureLoaded(obj));
      }
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  clear() {
    for (const entry of this._entries.values()) {
      entry?.bitmap?.close?.();
    }
    this._entries.clear();
    this._rawAssets.clear();
    this._inFlight.clear();
    this._missingNotified.clear();
  }
}

export const imageCache = new ImageBitmapCache();
