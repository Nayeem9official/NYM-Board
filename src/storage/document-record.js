import { SCHEMA_VERSION, DEFAULT_BOARD_TITLE } from '../app/config.js';
import {
  isFiniteNumber,
  normalizeRoomId,
  sanitizeBoardTitle,
  validateBoardObject,
} from '../utils/validation.js';

const MAX_STORED_OBJECTS = 20000;

/**
 * Builds an allow-listed, versioned document record suitable for IndexedDB.
 * Deliberately copies only known document fields so credentials or unrelated
 * runtime state can never be persisted inside board records.
 */
export function serializeBoardDocument({
  id,
  title = DEFAULT_BOARD_TITLE,
  objects = [],
  yjsState = null,
  revision = 1,
  createdAt = Date.now(),
  updatedAt = Date.now(),
}) {
  const safeId = normalizeRoomId(id);
  if (!safeId) {
    throw new Error('Cannot serialize board with invalid id.');
  }

  const cleanObjects = objects.map((obj) => structuredClone(obj));
  const record = {
    id: safeId,
    format: 'nym-board',
    schemaVersion: SCHEMA_VERSION,
    title: sanitizeBoardTitle(title, DEFAULT_BOARD_TITLE),
    revision: Math.max(1, Math.floor(Number(revision) || 1)),
    createdAt: isFiniteNumber(createdAt) ? createdAt : Date.now(),
    updatedAt: isFiniteNumber(updatedAt) ? updatedAt : Date.now(),
    objectCount: cleanObjects.length,
    objects: cleanObjects,
  };

  if (yjsState instanceof Uint8Array && yjsState.byteLength > 0) {
    record.yjsState = new Uint8Array(yjsState);
  }

  return record;
}

/**
 * Strictly validates a persisted board record before hydration.
 * Rejects incompatible future schemas, malformed structures, and invalid objects.
 */
export function validateStoredRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { valid: false, reason: 'Stored record is not a plain object.' };
  }

  const id = normalizeRoomId(record.id);
  if (!id) {
    return { valid: false, reason: 'Stored record has an invalid board id.' };
  }

  if (record.format !== 'nym-board') {
    return { valid: false, reason: 'Unsupported board record format.' };
  }

  if (
    !isFiniteNumber(record.schemaVersion) ||
    record.schemaVersion < 1 ||
    record.schemaVersion > SCHEMA_VERSION
  ) {
    return {
      valid: false,
      reason: `Incompatible board schema version: ${String(record.schemaVersion)}.`,
    };
  }

  if (!Array.isArray(record.objects)) {
    return { valid: false, reason: 'Stored record objects field must be an array.' };
  }

  if (record.objects.length > MAX_STORED_OBJECTS) {
    return { valid: false, reason: 'Stored record exceeds maximum supported object count.' };
  }

  if (!isFiniteNumber(record.updatedAt) || !isFiniteNumber(record.createdAt)) {
    return { valid: false, reason: 'Stored record is missing valid timestamps.' };
  }

  const seenIds = new Set();
  const validatedObjects = [];
  for (let i = 0; i < record.objects.length; i += 1) {
    const obj = record.objects[i];
    const check = validateBoardObject(obj);
    if (!check.valid) {
      return { valid: false, reason: `Corrupted object at index ${i}: ${check.reason}` };
    }
    if (seenIds.has(obj.id)) {
      return { valid: false, reason: `Duplicate object id in stored record: ${obj.id}` };
    }
    seenIds.add(obj.id);
    validatedObjects.push(structuredClone(obj));
  }

  let yjsState = null;
  if (record.yjsState !== undefined && record.yjsState !== null) {
    if (record.yjsState instanceof Uint8Array) {
      yjsState = new Uint8Array(record.yjsState);
    } else if (ArrayBuffer.isView(record.yjsState)) {
      yjsState = new Uint8Array(
        record.yjsState.buffer.slice(
          record.yjsState.byteOffset,
          record.yjsState.byteOffset + record.yjsState.byteLength,
        ),
      );
    } else {
      return { valid: false, reason: 'Stored Yjs state is corrupted.' };
    }
  }

  return {
    valid: true,
    record: {
      id,
      format: 'nym-board',
      schemaVersion: record.schemaVersion,
      title: sanitizeBoardTitle(record.title, DEFAULT_BOARD_TITLE),
      revision: isFiniteNumber(record.revision) && record.revision >= 1 ? Math.floor(record.revision) : 1,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      objectCount: validatedObjects.length,
      objects: validatedObjects,
      yjsState,
    },
  };
}

export function summarizeStoredRecord(record) {
  return {
    id: record.id,
    title: record.title,
    objectCount: record.objectCount ?? record.objects.length,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    revision: record.revision ?? 1,
  };
}
