import {
  ALLOWED_IMAGE_MIME_TYPES,
  MAX_ASSET_BYTES,
  isFiniteNumber,
  isValidAssetHash,
  isValidColor,
} from '../utils/validation.js';

export const PROTOCOL_VERSION = 1;
export const MAX_PROTOCOL_MESSAGE_BYTES = 2 * 1024 * 1024; // 2 MB assembled cap
export const MAX_DATACHANNEL_CHUNK_BYTES = 14000; // Safe below typical 16 KB SCTP limit
export const MAX_SINGLE_BINARY_BYTES = 1024 * 1024; // 1 MB decoded Yjs payload cap
export const MAX_ASSET_CHUNK_RAW_BYTES = 10 * 1024; // 10 KB raw -> ~13.3 KB base64 per chunk
export const MAX_ASSET_CHUNKS = 256;
export const MAX_PENDING_TRANSFERS = 16;
export const CHUNK_TIMEOUT_MS = 15000;

export const MESSAGE_TYPES = Object.freeze({
  SYNC_STEP_1: 'sync-step-1',
  SYNC_STEP_2: 'sync-step-2',
  YJS_UPDATE: 'yjs-update',
  E2EE_SYNC_STEP_2: 'e2ee-sync-step-2',
  E2EE_YJS_UPDATE: 'e2ee-yjs-update',
  AWARENESS: 'awareness',
  LEAVE: 'leave',
  CHUNK: 'chunk',
  ASSET_REQUEST: 'asset-request',
  ASSET_META: 'asset-meta',
  ASSET_CHUNK: 'asset-chunk',
  ASSET_NOT_FOUND: 'asset-not-found',
  AUTH_HELLO: 'auth-hello',
  AUTH_CHALLENGE: 'auth-challenge',
  AUTH_PROOF: 'auth-proof',
  SYSTEM_LOCKDOWN: 'SYSTEM_LOCKDOWN',
  SYSTEM_UNLOCK: 'SYSTEM_UNLOCK',
});

const ALLOWED_TYPES = new Set(Object.values(MESSAGE_TYPES));
const ALLOWED_ASSET_MIME_SET = new Set(ALLOWED_IMAGE_MIME_TYPES);
const ID_PATTERN = /^[a-zA-Z0-9_-]{4,80}$/;

let messageSeq = 0;

export function createMessageId(senderId = 'peer') {
  messageSeq = (messageSeq + 1) >>> 0;
  const prefix = String(senderId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'peer';
  return `${prefix}_${Date.now().toString(36)}_${messageSeq.toString(36)}`;
}

export function uint8ToBase64(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new Error('Expected Uint8Array for base64 encoding.');
  }
  if (bytes.byteLength === 0) {
    return '';
  }

  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }

  if (typeof globalThis.btoa === 'function') {
    return globalThis.btoa(binary);
  }
  return Buffer.from(bytes).toString('base64');
}

export function base64ToUint8(value) {
  if (typeof value !== 'string') {
    throw new Error('Expected base64 string.');
  }
  if (value.length === 0) {
    return new Uint8Array(0);
  }
  if (value.length > Math.ceil((MAX_SINGLE_BINARY_BYTES * 4) / 3) + 8) {
    throw new Error('Encoded binary payload exceeds maximum allowed size.');
  }

  if (typeof globalThis.atob === 'function') {
    const binary = globalThis.atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  return new Uint8Array(Buffer.from(value, 'base64'));
}

export function createEnvelope(type, senderId, payload = null, msgId = createMessageId(senderId)) {
  return {
    v: PROTOCOL_VERSION,
    type,
    msgId,
    senderId,
    ts: Date.now(),
    payload,
  };
}

export function validateProtocolMessage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, reason: 'Message must be a plain object.' };
  }

  if (raw.v !== PROTOCOL_VERSION) {
    return { valid: false, reason: `Unsupported protocol version: ${String(raw.v)}` };
  }

  if (!ALLOWED_TYPES.has(raw.type)) {
    return { valid: false, reason: `Unsupported message type: ${String(raw.type)}` };
  }

  if (typeof raw.senderId !== 'string' || !ID_PATTERN.test(raw.senderId)) {
    return { valid: false, reason: 'Invalid senderId.' };
  }

  if (typeof raw.msgId !== 'string' || !ID_PATTERN.test(raw.msgId)) {
    return { valid: false, reason: 'Invalid msgId.' };
  }

  if (!isFiniteNumber(raw.ts)) {
    return { valid: false, reason: 'Invalid message timestamp.' };
  }

  if (raw.type === MESSAGE_TYPES.CHUNK) {
    if (
      typeof raw.transferId !== 'string' ||
      !ID_PATTERN.test(raw.transferId) ||
      !Number.isInteger(raw.index) ||
      !Number.isInteger(raw.total) ||
      raw.total < 1 ||
      raw.total > 200 ||
      raw.index < 0 ||
      raw.index >= raw.total ||
      typeof raw.data !== 'string' ||
      raw.data.length > MAX_DATACHANNEL_CHUNK_BYTES + 2048
    ) {
      return { valid: false, reason: 'Invalid chunk envelope.' };
    }
    return { valid: true, message: raw };
  }

  if (
    raw.type === MESSAGE_TYPES.SYNC_STEP_1 ||
    raw.type === MESSAGE_TYPES.SYNC_STEP_2 ||
    raw.type === MESSAGE_TYPES.YJS_UPDATE ||
    raw.type === MESSAGE_TYPES.E2EE_SYNC_STEP_2 ||
    raw.type === MESSAGE_TYPES.E2EE_YJS_UPDATE
  ) {
    if (typeof raw.payload !== 'string') {
      return { valid: false, reason: 'Binary sync payload must be a base64 string.' };
    }
    try {
      const bytes = base64ToUint8(raw.payload);
      if (bytes.byteLength > MAX_SINGLE_BINARY_BYTES) {
        return { valid: false, reason: 'Decoded Yjs payload exceeds size limit.' };
      }
      return { valid: true, message: raw, bytes };
    } catch {
      return { valid: false, reason: 'Malformed base64 Yjs payload.' };
    }
  }

  if (raw.type === MESSAGE_TYPES.AWARENESS) {
    const p = raw.payload;
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      return { valid: false, reason: 'Awareness payload must be an object.' };
    }
    if (typeof p.peerId !== 'string' || !ID_PATTERN.test(p.peerId)) {
      return { valid: false, reason: 'Invalid awareness peerId.' };
    }
    if (p.peerId !== raw.senderId) {
      return { valid: false, reason: 'Awareness peerId does not match senderId.' };
    }
    if (p.name !== undefined && (typeof p.name !== 'string' || p.name.length > 64)) {
      return { valid: false, reason: 'Invalid awareness display name.' };
    }
    if (p.color !== undefined && p.color !== null && (!isValidColor(p.color) || p.color === 'transparent')) {
      return { valid: false, reason: 'Invalid awareness color.' };
    }
    if (p.cursor !== undefined && p.cursor !== null) {
      if (
        typeof p.cursor !== 'object' ||
        !isFiniteNumber(p.cursor.x) ||
        !isFiniteNumber(p.cursor.y)
      ) {
        return { valid: false, reason: 'Invalid awareness cursor coordinates.' };
      }
    }
    if (p.laser !== undefined && typeof p.laser !== 'boolean') {
      return { valid: false, reason: 'Invalid awareness laser flag.' };
    }
    if (p.spotlight !== undefined && typeof p.spotlight !== 'boolean') {
      return { valid: false, reason: 'Invalid awareness spotlight flag.' };
    }
    if (p.viewport !== undefined && p.viewport !== null) {
      if (
        typeof p.viewport !== 'object' ||
        Array.isArray(p.viewport) ||
        !isFiniteNumber(p.viewport.x) ||
        !isFiniteNumber(p.viewport.y) ||
        !isFiniteNumber(p.viewport.zoom) ||
        p.viewport.zoom < 0.05 ||
        p.viewport.zoom > 10
      ) {
        return { valid: false, reason: 'Invalid awareness viewport coordinates.' };
      }
    }
    return { valid: true, message: raw };
  }

  if (raw.type === MESSAGE_TYPES.ASSET_REQUEST || raw.type === MESSAGE_TYPES.ASSET_NOT_FOUND) {
    const p = raw.payload;
    if (!p || typeof p !== 'object' || Array.isArray(p) || !isValidAssetHash(p.hash)) {
      return { valid: false, reason: 'Invalid asset hash in asset control message.' };
    }
    return { valid: true, message: raw };
  }

  if (raw.type === MESSAGE_TYPES.ASSET_META) {
    const p = raw.payload;
    if (
      !p ||
      typeof p !== 'object' ||
      Array.isArray(p) ||
      typeof p.transferId !== 'string' ||
      !ID_PATTERN.test(p.transferId) ||
      !isValidAssetHash(p.hash) ||
      !ALLOWED_ASSET_MIME_SET.has(p.mimeType) ||
      !Number.isInteger(p.byteLength) ||
      p.byteLength < 1 ||
      p.byteLength > MAX_ASSET_BYTES ||
      !Number.isInteger(p.totalChunks) ||
      p.totalChunks < 1 ||
      p.totalChunks > MAX_ASSET_CHUNKS
    ) {
      return { valid: false, reason: 'Invalid asset-meta payload.' };
    }
    return { valid: true, message: raw };
  }

  if (raw.type === MESSAGE_TYPES.ASSET_CHUNK) {
    const p = raw.payload;
    if (
      !p ||
      typeof p !== 'object' ||
      Array.isArray(p) ||
      typeof p.transferId !== 'string' ||
      !ID_PATTERN.test(p.transferId) ||
      !isValidAssetHash(p.hash) ||
      !Number.isInteger(p.index) ||
      !Number.isInteger(p.totalChunks) ||
      p.totalChunks < 1 ||
      p.totalChunks > MAX_ASSET_CHUNKS ||
      p.index < 0 ||
      p.index >= p.totalChunks ||
      typeof p.data !== 'string' ||
      p.data.length === 0 ||
      p.data.length > MAX_DATACHANNEL_CHUNK_BYTES + 2048
    ) {
      return { valid: false, reason: 'Invalid asset-chunk payload.' };
    }
    try {
      const bytes = base64ToUint8(p.data);
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_ASSET_CHUNK_RAW_BYTES) {
        return { valid: false, reason: 'Decoded asset chunk exceeds size limit.' };
      }
      return { valid: true, message: raw, bytes };
    } catch {
      return { valid: false, reason: 'Malformed base64 asset chunk payload.' };
    }
  }

  return { valid: true, message: raw };
}

/**
 * Splits a serialized JSON message into DataChannel-safe chunk envelopes when needed.
 */
export function encodeForDataChannel(envelope, maxChunkChars = MAX_DATACHANNEL_CHUNK_BYTES) {
  const serialized = JSON.stringify(envelope);
  if (serialized.length > MAX_PROTOCOL_MESSAGE_BYTES) {
    throw new Error('Serialized message exceeds maximum allowed collaboration payload size.');
  }

  if (serialized.length <= maxChunkChars) {
    return [serialized];
  }

  const total = Math.ceil(serialized.length / maxChunkChars);
  const transferId = createMessageId(envelope.senderId);
  const frames = [];

  for (let index = 0; index < total; index += 1) {
    const start = index * maxChunkChars;
    const data = serialized.slice(start, start + maxChunkChars);
    frames.push(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        type: MESSAGE_TYPES.CHUNK,
        msgId: createMessageId(envelope.senderId),
        senderId: envelope.senderId,
        ts: Date.now(),
        transferId,
        index,
        total,
        data,
      }),
    );
  }

  return frames;
}

/**
 * Reassembles chunked JSON frames with bounded transfer count and expiry cleanup.
 */
export class ChunkReassembler {
  constructor({ maxTransfers = MAX_PENDING_TRANSFERS, timeoutMs = CHUNK_TIMEOUT_MS } = {}) {
    this.maxTransfers = maxTransfers;
    this.timeoutMs = timeoutMs;
    this._transfers = new Map();
  }

  ingest(chunkMessage, now = Date.now()) {
    this.prune(now);
    const key = `${chunkMessage.senderId}:${chunkMessage.transferId}`;
    let transfer = this._transfers.get(key);

    if (!transfer) {
      if (this._transfers.size >= this.maxTransfers) {
        const oldestKey = this._transfers.keys().next().value;
        this._transfers.delete(oldestKey);
      }
      transfer = {
        total: chunkMessage.total,
        parts: new Array(chunkMessage.total).fill(null),
        received: 0,
        byteCount: 0,
        createdAt: now,
      };
      this._transfers.set(key, transfer);
    }

    if (transfer.total !== chunkMessage.total) {
      this._transfers.delete(key);
      return { complete: false, error: 'Mismatched chunk total.' };
    }

    if (transfer.parts[chunkMessage.index] === null) {
      transfer.byteCount += chunkMessage.data.length;
      if (transfer.byteCount > MAX_PROTOCOL_MESSAGE_BYTES) {
        this._transfers.delete(key);
        return { complete: false, error: 'Reassembled message exceeded size cap.' };
      }
      transfer.parts[chunkMessage.index] = chunkMessage.data;
      transfer.received += 1;
    }

    if (transfer.received < transfer.total) {
      return { complete: false };
    }

    this._transfers.delete(key);
    try {
      const parsed = JSON.parse(transfer.parts.join(''));
      return { complete: true, message: parsed };
    } catch {
      return { complete: false, error: 'Failed to parse reassembled JSON message.' };
    }
  }

  prune(now = Date.now()) {
    for (const [key, transfer] of this._transfers.entries()) {
      if (now - transfer.createdAt > this.timeoutMs) {
        this._transfers.delete(key);
      }
    }
  }

  clear() {
    this._transfers.clear();
  }
}

/**
 * Bounded FIFO deduplicator to drop replayed/duplicate protocol message IDs.
 */
export class MessageDeduplicator {
  constructor(maxEntries = 1024) {
    this.maxEntries = maxEntries;
    this._seen = new Set();
    this._order = [];
  }

  has(msgId) {
    return this._seen.has(msgId);
  }

  markAndCheck(msgId) {
    if (!msgId || typeof msgId !== 'string') {
      return true;
    }
    if (this._seen.has(msgId)) {
      return true;
    }
    this._seen.add(msgId);
    this._order.push(msgId);
    if (this._order.length > this.maxEntries) {
      const evicted = this._order.shift();
      this._seen.delete(evicted);
    }
    return false;
  }

  clear() {
    this._seen.clear();
    this._order = [];
  }
}

/**
 * Reassembles chunked binary image assets safely with strict byte caps and expiry cleanup.
 */
export class AssetTransferReassembler {
  constructor({ maxTransfers = MAX_PENDING_TRANSFERS, timeoutMs = CHUNK_TIMEOUT_MS } = {}) {
    this.maxTransfers = maxTransfers;
    this.timeoutMs = timeoutMs;
    this._transfers = new Map();
  }

  ingestMeta(senderId, meta, now = Date.now()) {
    this.prune(now);
    const key = `${senderId}:${meta.transferId}`;
    if (this._transfers.size >= this.maxTransfers && !this._transfers.has(key)) {
      const oldestKey = this._transfers.keys().next().value;
      this._transfers.delete(oldestKey);
    }
    this._transfers.set(key, {
      senderId,
      transferId: meta.transferId,
      hash: meta.hash,
      mimeType: meta.mimeType,
      expectedByteLength: meta.byteLength,
      totalChunks: meta.totalChunks,
      parts: new Array(meta.totalChunks).fill(null),
      receivedChunks: 0,
      receivedBytes: 0,
      createdAt: now,
    });
    return { accepted: true };
  }

  ingestChunk(senderId, chunk, decodedBytes, now = Date.now()) {
    this.prune(now);
    const key = `${senderId}:${chunk.transferId}`;
    const transfer = this._transfers.get(key);
    if (!transfer) {
      return { complete: false, error: 'Received asset chunk without active metadata.' };
    }
    if (transfer.hash !== chunk.hash || transfer.totalChunks !== chunk.totalChunks) {
      this._transfers.delete(key);
      return { complete: false, error: 'Asset chunk metadata mismatch.' };
    }
    if (transfer.parts[chunk.index] === null) {
      transfer.receivedBytes += decodedBytes.byteLength;
      if (transfer.receivedBytes > transfer.expectedByteLength || transfer.receivedBytes > MAX_ASSET_BYTES) {
        this._transfers.delete(key);
        return { complete: false, error: 'Asset transfer exceeded declared byte length.' };
      }
      transfer.parts[chunk.index] = decodedBytes;
      transfer.receivedChunks += 1;
    }
    if (transfer.receivedChunks < transfer.totalChunks) {
      return { complete: false };
    }

    this._transfers.delete(key);
    if (transfer.receivedBytes !== transfer.expectedByteLength) {
      return { complete: false, error: 'Reassembled asset byte length mismatch.' };
    }

    const assembled = new Uint8Array(transfer.receivedBytes);
    let offset = 0;
    for (const part of transfer.parts) {
      assembled.set(part, offset);
      offset += part.byteLength;
    }

    return {
      complete: true,
      hash: transfer.hash,
      mimeType: transfer.mimeType,
      bytes: assembled,
    };
  }

  prune(now = Date.now()) {
    for (const [key, transfer] of this._transfers.entries()) {
      if (now - transfer.createdAt > this.timeoutMs) {
        this._transfers.delete(key);
      }
    }
  }

  clear() {
    this._transfers.clear();
  }
}
