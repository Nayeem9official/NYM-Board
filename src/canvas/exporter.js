import { createDocumentEnvelope } from '../objects/document-schema.js';
import { getSelectionBounds } from '../objects/object-geometry.js';
import { renderObject } from './object-renderer.js';
import {
  sanitizeBoardObject,
  sanitizeBoardTitle,
  validateBoardObject,
} from '../utils/validation.js';
import { SCHEMA_VERSION } from '../app/config.js';

const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
const MAX_IMPORT_OBJECTS = 10000;
const MAX_EXPORT_DIMENSION_PX = 8192;
const EXPORT_PADDING = 48;

function sanitizeFilename(name) {
  return String(name || 'nym-board')
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'nym-board';
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function exportDocumentToJson(docStore) {
  const envelope = createDocumentEnvelope({
    roomId: docStore.roomId,
    title: docStore.getTitle(),
    objects: docStore.getAllObjects(),
  });
  return JSON.stringify(envelope, null, 2);
}

export function downloadDocumentJson(docStore) {
  const json = exportDocumentToJson(docStore);
  const blob = new Blob([json], { type: 'application/json' });
  const filename = `${sanitizeFilename(docStore.getTitle())}.nym.json`;
  triggerDownload(blob, filename);
}

export function parseAndValidateImportJson(rawText) {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return { valid: false, error: 'Import file is empty.' };
  }

  if (rawText.length > MAX_IMPORT_BYTES) {
    return { valid: false, error: 'Import file exceeds the 5 MB safety limit.' };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { valid: false, error: 'File is not valid JSON.' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, error: 'Document root must be a JSON object.' };
  }

  if (parsed.format !== 'nym-board') {
    return { valid: false, error: 'Unsupported document format (expected "nym-board").' };
  }

  if (parsed.schemaVersion !== undefined && parsed.schemaVersion > SCHEMA_VERSION) {
    return {
      valid: false,
      error: `Document schema v${parsed.schemaVersion} is newer than supported v${SCHEMA_VERSION}.`,
    };
  }

  if (!Array.isArray(parsed.objects)) {
    return { valid: false, error: 'Document must include an objects array.' };
  }

  if (parsed.objects.length > MAX_IMPORT_OBJECTS) {
    return { valid: false, error: `Document exceeds maximum limit of ${MAX_IMPORT_OBJECTS} objects.` };
  }

  const seenIds = new Set();
  const validatedObjects = [];

  for (let i = 0; i < parsed.objects.length; i += 1) {
    const obj = parsed.objects[i];
    const check = validateBoardObject(obj);
    if (!check.valid) {
      return { valid: false, error: `Invalid object at index ${i}: ${check.reason}` };
    }
    if (seenIds.has(obj.id)) {
      return { valid: false, error: `Duplicate object id found: ${obj.id}` };
    }
    seenIds.add(obj.id);
    validatedObjects.push(sanitizeBoardObject(obj));
  }

  return {
    valid: true,
    data: {
      title: sanitizeBoardTitle(parsed.title, 'Imported Board'),
      objects: validatedObjects,
    },
  };
}

export function importJsonIntoDocStore(rawText, docStore) {
  const result = parseAndValidateImportJson(rawText);
  if (!result.valid) {
    return result;
  }

  docStore.replaceAll(result.data);
  return {
    valid: true,
    count: result.data.objects.length,
    title: result.data.title,
  };
}

export function renderBoardToCanvas(docStore, options = {}) {
  const objects = docStore.getAllObjects();
  const scale = options.scale ?? 2;
  const padding = options.padding ?? EXPORT_PADDING;
  const backgroundColor = options.backgroundColor ?? '#f6f7f9';

  const bounds =
    getSelectionBounds(objects) || {
      minX: 0,
      minY: 0,
      maxX: 800,
      maxY: 500,
      width: 800,
      height: 500,
    };

  const logicalWidth = Math.max(120, Math.ceil(bounds.width + padding * 2));
  const logicalHeight = Math.max(120, Math.ceil(bounds.height + padding * 2));
  const maxScale = Math.min(
    scale,
    MAX_EXPORT_DIMENSION_PX / logicalWidth,
    MAX_EXPORT_DIMENSION_PX / logicalHeight,
  );
  const safeScale = Math.max(0.05, maxScale);

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.min(MAX_EXPORT_DIMENSION_PX, Math.ceil(logicalWidth * safeScale)));
  canvas.height = Math.max(1, Math.min(MAX_EXPORT_DIMENSION_PX, Math.ceil(logicalHeight * safeScale)));

  const ctx = canvas.getContext('2d');
  ctx.scale(safeScale, safeScale);

  if (backgroundColor !== 'transparent') {
    ctx.fillStyle = backgroundColor;
    ctx.fillRect(0, 0, logicalWidth, logicalHeight);
  }

  ctx.translate(padding - bounds.minX, padding - bounds.minY);
  for (const obj of objects) {
    renderObject(ctx, obj);
  }

  return canvas;
}

export function downloadDocumentPng(docStore, options = {}) {
  return new Promise((resolve, reject) => {
    const canvas = renderBoardToCanvas(docStore, options);
    const filename = `${sanitizeFilename(docStore.getTitle())}.png`;
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('Failed to generate PNG blob.'));
        return;
      }
      triggerDownload(blob, filename);
      resolve(filename);
    }, 'image/png');
  });
}
