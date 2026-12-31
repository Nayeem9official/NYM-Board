import { base64ToUint8 } from '../collaboration/message-protocol.js';
import { ALLOWED_IMAGE_MIME_TYPES } from '../utils/validation.js';

const MAX_CACHE_ENTRIES = 64;
const ALLOWED_MIME_SET = new Set(ALLOWED_IMAGE_MIME_TYPES);

/**
 * Decodes and caches board image payloads as ImageBitmap instances so Canvas 2D
 * can render synced images under strict img-src 'self' with zero data:/blob: DOM URIs.
 */
class ImageBitmapCache {
  constructor() {
    this._entries = new Map(); // key -> { bitmap, status: 'loading' | 'ready' | 'error' }
    this._inFlight = new Map();
    this._listeners = new Set();
  }

  onReady(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _notifyReady() {
    for (const listener of this._listeners) {
      listener();
    }
  }

  _getKey(obj) {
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

  getBitmap(obj) {
    if (!obj || obj.type !== 'image' || !obj.imageData || !ALLOWED_MIME_SET.has(obj.mimeType)) {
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
    if (!obj || obj.type !== 'image' || !obj.imageData || !ALLOWED_MIME_SET.has(obj.mimeType)) {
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

    if (typeof globalThis.createImageBitmap !== 'function') {
      this._entries.set(key, { status: 'error', bitmap: null });
      return Promise.resolve(null);
    }

    this._entries.set(key, { status: 'loading', bitmap: null });
    this._pruneIfNeeded();

    const promise = (async () => {
      try {
        const bytes = base64ToUint8(obj.imageData);
        const blob = new Blob([bytes], { type: obj.mimeType });
        const bitmap = await globalThis.createImageBitmap(blob);
        this._entries.set(key, { status: 'ready', bitmap });
        this._notifyReady();
        return bitmap;
      } catch {
        this._entries.set(key, { status: 'error', bitmap: null });
        return null;
      } finally {
        this._inFlight.delete(key);
      }
    })();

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
    this._inFlight.clear();
  }
}

export const imageCache = new ImageBitmapCache();
