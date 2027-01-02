import * as Y from 'yjs';
import { validateBoardObject } from '../utils/validation.js';
import { createId } from '../utils/ids.js';
import {
  decryptAesGcm,
  encryptAesGcm,
  exportAesKeyRaw,
  importAesKeyRaw,
} from '../utils/crypto.js';

const LOCAL_ORIGIN = 'local';

/**
 * Yjs-backed collaborative document store.
 * The canvas reads from this store rather than owning document state itself.
 */
export class DocStore {
  constructor(roomId) {
    this.roomId = roomId;
    this.doc = new Y.Doc();
    this.meta = this.doc.getMap('meta');
    this.objects = this.doc.getMap('objects');
    this.order = this.doc.getArray('order');
    this.undoManager = new Y.UndoManager([this.objects, this.order], {
      trackedOrigins: new Set([LOCAL_ORIGIN]),
      captureTimeout: 400,
    });
    this._listeners = new Set();
    this._updateListeners = new Set();
    this._readOnly = false;
    this._encryptionKey = null;
    this._encryptionKeyRaw = '';

    this._handleUpdate = (update, origin) => {
      this._emit(origin);
      this._emitUpdate(update, origin);
    };
    this.doc.on('update', this._handleUpdate);
  }

  setReadOnly(readOnly) {
    const next = Boolean(readOnly);
    if (this._readOnly !== next) {
      this._readOnly = next;
      this._emit('security');
    }
  }

  isReadOnly() {
    return this._readOnly;
  }

  _assertWritable(origin) {
    if (this._readOnly && this.isLocalOrigin(origin)) {
      throw new Error('Cannot modify board while in read-only or lockdown mode.');
    }
  }

  subscribe(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  subscribeUpdate(listener) {
    this._updateListeners.add(listener);
    return () => this._updateListeners.delete(listener);
  }

  isLocalOrigin(origin) {
    return origin === LOCAL_ORIGIN || origin === this.undoManager;
  }

  _emit(origin = null) {
    for (const listener of this._listeners) {
      listener(origin);
    }
  }

  _emitUpdate(update, origin = null) {
    for (const listener of this._updateListeners) {
      listener(update, origin);
    }
  }

  setTitle(title, origin = LOCAL_ORIGIN) {
    this._assertWritable(origin);
    this.doc.transact(() => {
      this.meta.set('title', title);
      this.meta.set('updatedAt', Date.now());
    }, origin);
  }

  getTitle(fallback = 'Untitled Board') {
    const value = this.meta.get('title');
    return typeof value === 'string' && value.trim() ? value : fallback;
  }

  stopCapturing() {
    this.undoManager.stopCapturing();
  }

  addObject(object, origin = LOCAL_ORIGIN) {
    this._assertWritable(origin);
    const check = validateBoardObject(object);
    if (!check.valid) {
      throw new Error(`Cannot add invalid object: ${check.reason}`);
    }

    if (origin === LOCAL_ORIGIN) {
      this.undoManager.stopCapturing();
    }

    this.doc.transact(() => {
      if (this.objects.has(object.id)) {
        return;
      }
      this.objects.set(object.id, structuredClone(object));
      this.order.push([object.id]);
    }, origin);
  }

  updateObject(id, patch, origin = LOCAL_ORIGIN) {
    this._assertWritable(origin);
    const existing = this.objects.get(id);
    if (!existing) {
      return false;
    }

    const updated = {
      ...existing,
      ...patch,
      id: existing.id,
      type: existing.type,
      updatedAt: Date.now(),
    };
    if (updated.groupId === null || updated.groupId === undefined) {
      delete updated.groupId;
    }
    const check = validateBoardObject(updated);
    if (!check.valid) {
      throw new Error(`Cannot update object: ${check.reason}`);
    }

    this.doc.transact(() => {
      this.objects.set(id, structuredClone(updated));
    }, origin);
    return true;
  }

  deleteObject(id, origin = LOCAL_ORIGIN) {
    this._assertWritable(origin);
    if (!this.objects.has(id)) {
      return false;
    }

    if (origin === LOCAL_ORIGIN) {
      this.undoManager.stopCapturing();
    }

    this.doc.transact(() => {
      this.objects.delete(id);
      const ids = this.order.toArray();
      const index = ids.indexOf(id);
      if (index !== -1) {
        this.order.delete(index, 1);
      }
    }, origin);
    return true;
  }

  updateObjects(entries, origin = LOCAL_ORIGIN) {
    this._assertWritable(origin);
    if (!Array.isArray(entries) || entries.length === 0) {
      return 0;
    }

    const prepared = [];
    for (const { id, patch } of entries) {
      const existing = this.objects.get(id);
      if (!existing) {
        continue;
      }
      const updated = {
        ...existing,
        ...patch,
        id: existing.id,
        type: existing.type,
        updatedAt: Date.now(),
      };
      if (updated.groupId === null || updated.groupId === undefined) {
        delete updated.groupId;
      }
      const check = validateBoardObject(updated);
      if (!check.valid) {
        throw new Error(`Cannot update object ${id}: ${check.reason}`);
      }
      prepared.push([id, structuredClone(updated)]);
    }

    if (prepared.length === 0) {
      return 0;
    }

    if (origin === LOCAL_ORIGIN) {
      this.undoManager.stopCapturing();
    }

    this.doc.transact(() => {
      for (const [id, next] of prepared) {
        this.objects.set(id, next);
      }
    }, origin);
    return prepared.length;
  }

  deleteObjects(ids, origin = LOCAL_ORIGIN) {
    this._assertWritable(origin);
    const idSet = new Set(Array.isArray(ids) ? ids.filter((id) => this.objects.has(id)) : []);
    if (idSet.size === 0) {
      return 0;
    }

    if (origin === LOCAL_ORIGIN) {
      this.undoManager.stopCapturing();
    }

    this.doc.transact(() => {
      for (const id of idSet) {
        this.objects.delete(id);
      }
      const currentOrder = this.order.toArray();
      for (let i = currentOrder.length - 1; i >= 0; i -= 1) {
        if (idSet.has(currentOrder[i])) {
          this.order.delete(i, 1);
        }
      }
    }, origin);
    return idSet.size;
  }

  replaceAll({ title, objects }, origin = LOCAL_ORIGIN) {
    this._assertWritable(origin);
    const validated = [];
    for (const obj of objects) {
      const check = validateBoardObject(obj);
      if (!check.valid) {
        throw new Error(`Cannot import invalid object: ${check.reason}`);
      }
      validated.push(structuredClone(obj));
    }

    if (origin === LOCAL_ORIGIN) {
      this.undoManager.stopCapturing();
    }

    this.doc.transact(() => {
      for (const existingId of Array.from(this.objects.keys())) {
        this.objects.delete(existingId);
      }
      if (this.order.length > 0) {
        this.order.delete(0, this.order.length);
      }
      for (const obj of validated) {
        this.objects.set(obj.id, obj);
      }
      if (validated.length > 0) {
        this.order.push(validated.map((obj) => obj.id));
      }
      if (typeof title === 'string' && title.trim()) {
        this.meta.set('title', title.trim());
      }
      this.meta.set('updatedAt', Date.now());
    }, origin);
  }

  addObjects(objects, origin = LOCAL_ORIGIN) {
    this._assertWritable(origin);
    const validated = [];
    for (const obj of objects) {
      const check = validateBoardObject(obj);
      if (!check.valid) {
        throw new Error(`Cannot add invalid object: ${check.reason}`);
      }
      if (!this.objects.has(obj.id)) {
        validated.push(structuredClone(obj));
      }
    }
    if (validated.length === 0) {
      return 0;
    }

    if (origin === LOCAL_ORIGIN) {
      this.undoManager.stopCapturing();
    }

    this.doc.transact(() => {
      for (const obj of validated) {
        this.objects.set(obj.id, obj);
      }
      this.order.push(validated.map((obj) => obj.id));
    }, origin);
    return validated.length;
  }

  moveLayer(ids, direction = 'front', origin = LOCAL_ORIGIN) {
    this._assertWritable(origin);
    const targetSet = new Set(
      Array.isArray(ids)
        ? ids.filter((id) => {
            const obj = this.objects.get(id);
            return Boolean(obj) && !obj.locked;
          })
        : [],
    );
    if (targetSet.size === 0) {
      return false;
    }

    const currentOrder = this.order.toArray();
    let nextOrder = null;

    if (direction === 'forward') {
      nextOrder = [...currentOrder];
      for (let i = nextOrder.length - 2; i >= 0; i -= 1) {
        if (targetSet.has(nextOrder[i]) && !targetSet.has(nextOrder[i + 1])) {
          const tmp = nextOrder[i];
          nextOrder[i] = nextOrder[i + 1];
          nextOrder[i + 1] = tmp;
        }
      }
    } else if (direction === 'backward') {
      nextOrder = [...currentOrder];
      for (let i = 1; i < nextOrder.length; i += 1) {
        if (targetSet.has(nextOrder[i]) && !targetSet.has(nextOrder[i - 1])) {
          const tmp = nextOrder[i];
          nextOrder[i] = nextOrder[i - 1];
          nextOrder[i - 1] = tmp;
        }
      }
    } else {
      const moving = [];
      const staying = [];
      for (const id of currentOrder) {
        if (targetSet.has(id)) {
          moving.push(id);
        } else {
          staying.push(id);
        }
      }
      nextOrder = direction === 'back' ? [...moving, ...staying] : [...staying, ...moving];
    }

    const unchanged =
      nextOrder.length === currentOrder.length &&
      nextOrder.every((id, index) => id === currentOrder[index]);
    if (unchanged) {
      return false;
    }

    if (origin === LOCAL_ORIGIN) {
      this.undoManager.stopCapturing();
    }

    this.doc.transact(() => {
      if (this.order.length > 0) {
        this.order.delete(0, this.order.length);
      }
      this.order.push(nextOrder);
    }, origin);
    return true;
  }

  getGroupMemberIds(groupId) {
    if (!groupId || typeof groupId !== 'string') {
      return [];
    }
    const members = [];
    for (const obj of this.getAllObjects()) {
      if (obj.groupId === groupId) {
        members.push(obj.id);
      }
    }
    return members;
  }

  expandIdsWithGroups(ids) {
    if (!Array.isArray(ids) || ids.length === 0) {
      return [];
    }
    const groupIds = new Set();
    const out = new Set();
    for (const id of ids) {
      const obj = this.objects.get(id);
      if (!obj) {
        continue;
      }
      out.add(id);
      if (obj.groupId) {
        groupIds.add(obj.groupId);
      }
    }
    if (groupIds.size > 0) {
      for (const obj of this.getAllObjects()) {
        if (obj.groupId && groupIds.has(obj.groupId)) {
          out.add(obj.id);
        }
      }
    }
    return Array.from(out);
  }

  groupObjects(ids, groupId = null, origin = LOCAL_ORIGIN) {
    this._assertWritable(origin);
    const uniqueIds = Array.from(new Set(Array.isArray(ids) ? ids : [])).filter((id) => {
      const obj = this.objects.get(id);
      return Boolean(obj) && !obj.locked;
    });
    if (uniqueIds.length < 2) {
      return null;
    }

    const nextGroupId = groupId && typeof groupId === 'string' ? groupId : createId('grp');
    const entries = uniqueIds.map((id) => ({ id, patch: { groupId: nextGroupId } }));
    const count = this.updateObjects(entries, origin);
    if (count < 2) {
      return null;
    }
    return { groupId: nextGroupId, memberIds: uniqueIds };
  }

  ungroupObjects(ids, origin = LOCAL_ORIGIN) {
    this._assertWritable(origin);
    const expanded = this.expandIdsWithGroups(ids);
    const entries = [];
    for (const id of expanded) {
      const obj = this.objects.get(id);
      if (obj && obj.groupId && !obj.locked) {
        entries.push({ id, patch: { groupId: null } });
      }
    }
    if (entries.length === 0) {
      return 0;
    }
    return this.updateObjects(entries, origin);
  }

  clearObjects(origin = LOCAL_ORIGIN) {
    this._assertWritable(origin);
    if (this.objects.size === 0) {
      return 0;
    }
    const count = this.objects.size;
    if (origin === LOCAL_ORIGIN) {
      this.undoManager.stopCapturing();
    }
    this.doc.transact(() => {
      for (const id of Array.from(this.objects.keys())) {
        this.objects.delete(id);
      }
      if (this.order.length > 0) {
        this.order.delete(0, this.order.length);
      }
      this.meta.set('updatedAt', Date.now());
    }, origin);
    return count;
  }

  getObject(id) {
    return this.objects.get(id) ?? null;
  }

  getAllObjects() {
    const ordered = [];
    const seen = new Set();

    for (const id of this.order.toArray()) {
      const obj = this.objects.get(id);
      if (obj && !seen.has(id)) {
        ordered.push(obj);
        seen.add(id);
      }
    }

    for (const [id, obj] of this.objects.entries()) {
      if (!seen.has(id)) {
        ordered.push(obj);
      }
    }

    return ordered;
  }

  getObjectCount() {
    return this.objects.size;
  }

  canUndo() {
    return !this._readOnly && this.undoManager.undoStack.length > 0;
  }

  canRedo() {
    return !this._readOnly && this.undoManager.redoStack.length > 0;
  }

  undo() {
    if (this.canUndo()) {
      this.undoManager.undo();
    }
  }

  redo() {
    if (this.canRedo()) {
      this.undoManager.redo();
    }
  }

  hydrateFromPersistence({ title, objects = [], yjsState = null }) {
    let appliedYjs = false;
    if (yjsState instanceof Uint8Array && yjsState.byteLength > 0) {
      try {
        Y.applyUpdate(this.doc, yjsState, 'hydrate');
        appliedYjs = true;
      } catch {
        // Fallback to validated object array below if binary snapshot is incompatible.
        appliedYjs = false;
      }
    }

    if (!appliedYjs) {
      this.doc.transact(() => {
        for (const existingId of Array.from(this.objects.keys())) {
          this.objects.delete(existingId);
        }
        if (this.order.length > 0) {
          this.order.delete(0, this.order.length);
        }
        for (const obj of objects) {
          const check = validateBoardObject(obj);
          if (check.valid) {
            this.objects.set(obj.id, structuredClone(obj));
          }
        }
        const ids = Array.from(this.objects.keys());
        if (ids.length > 0) {
          this.order.push(ids);
        }
        if (typeof title === 'string' && title.trim()) {
          this.meta.set('title', title.trim());
        }
      }, 'hydrate');
    } else if (typeof title === 'string' && title.trim() && this.meta.get('title') !== title.trim()) {
      this.doc.transact(() => {
        this.meta.set('title', title.trim());
      }, 'hydrate');
    }

    this.undoManager.clear();
  }

  encodeState() {
    return Y.encodeStateAsUpdate(this.doc);
  }

  encodeStateVector() {
    return Y.encodeStateVector(this.doc);
  }

  encodeStateDiff(remoteStateVector) {
    if (!(remoteStateVector instanceof Uint8Array)) {
      throw new Error('State vector must be a Uint8Array.');
    }
    return Y.encodeStateAsUpdate(this.doc, remoteStateVector);
  }

  applyUpdate(update, origin = 'remote') {
    if (!(update instanceof Uint8Array)) {
      throw new Error('Yjs update must be a Uint8Array.');
    }
    Y.applyUpdate(this.doc, update, origin);
  }

  /**
   * Configures optional room-level Zero-Knowledge AES-GCM 256-bit E2EE.
   * Accepts a CryptoKey or a 32-byte base64url key string (kept strictly in URL #k= fragment).
   */
  async setEncryptionKey(keyOrBase64Url) {
    if (!keyOrBase64Url) {
      this.clearEncryptionKey();
      return '';
    }
    if (typeof keyOrBase64Url === 'string') {
      const imported = await importAesKeyRaw(keyOrBase64Url);
      this._encryptionKey = imported;
      this._encryptionKeyRaw = keyOrBase64Url;
    } else {
      this._encryptionKey = keyOrBase64Url;
      this._encryptionKeyRaw = await exportAesKeyRaw(keyOrBase64Url);
    }
    this._emit('security');
    return this._encryptionKeyRaw;
  }

  clearEncryptionKey() {
    this._encryptionKey = null;
    this._encryptionKeyRaw = '';
    this._emit('security');
  }

  isEncrypted() {
    return Boolean(this._encryptionKey);
  }

  getEncryptionKeyRaw() {
    return this._encryptionKeyRaw;
  }

  async encryptUpdate(update) {
    if (!this._encryptionKey) {
      throw new Error('Cannot encrypt update: room E2EE key is not configured.');
    }
    if (!(update instanceof Uint8Array)) {
      throw new Error('Yjs update must be a Uint8Array.');
    }
    return encryptAesGcm(this._encryptionKey, update);
  }

  async encodeEncryptedState() {
    return this.encryptUpdate(this.encodeState());
  }

  async encodeEncryptedDiff(remoteStateVector) {
    return this.encryptUpdate(this.encodeStateDiff(remoteStateVector));
  }

  async applyEncryptedUpdate(wireBytes, origin = 'remote') {
    if (!this._encryptionKey) {
      throw new Error('Cannot decrypt update: missing room E2EE key (#k=).');
    }
    if (!(wireBytes instanceof Uint8Array)) {
      throw new Error('Encrypted payload must be a Uint8Array.');
    }
    const plaintext = await decryptAesGcm(this._encryptionKey, wireBytes);
    this.applyUpdate(plaintext, origin);
    return plaintext.byteLength;
  }

  destroy() {
    this.doc.off('update', this._handleUpdate);
    this.undoManager.destroy();
    this.doc.destroy();
    this._listeners.clear();
    this._updateListeners.clear();
  }
}
