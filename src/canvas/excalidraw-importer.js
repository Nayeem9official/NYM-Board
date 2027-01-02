import { createBoardObject, OBJECT_TYPES } from '../objects/document-schema.js';
import { getConnectionAnchors } from '../objects/object-geometry.js';
import { createId } from '../utils/ids.js';
import {
  ALLOWED_IMAGE_MIME_TYPES,
  MAX_OBJECT_TEXT_LENGTH,
  MAX_PEN_POINTS,
  clamp,
  isFiniteNumber,
  isValidColor,
  isValidImageBase64,
  safeJsonParse,
  sanitizeBoardObject,
  sanitizeBoardTitle,
} from '../utils/validation.js';
import {
  importJsonIntoDocStore,
  importNymSvgIntoDocStore,
  remapImportedObjectsForDocStore,
} from './exporter.js';

const MAX_EXCALIDRAW_BYTES = 5 * 1024 * 1024;
const MAX_EXCALIDRAW_ELEMENTS = 10000;
const MAX_COORD_MAGNITUDE = 1000000;

const ALLOWED_IMAGE_MIME_SET = new Set(ALLOWED_IMAGE_MIME_TYPES);

const NAMED_COLORS = Object.freeze({
  black: '#000000',
  white: '#ffffff',
  red: '#ef4444',
  green: '#22c55e',
  blue: '#3b82f6',
  yellow: '#eab308',
  orange: '#f97316',
  purple: '#a855f7',
  pink: '#ec4899',
  gray: '#6b7280',
  grey: '#6b7280',
  cyan: '#06b6d4',
  teal: '#14b8a6',
  indigo: '#6366f1',
  navy: '#1e3a8a',
  silver: '#cbd5e1',
});

function toHexByte(num) {
  return Math.max(0, Math.min(255, Math.round(num)))
    .toString(16)
    .padStart(2, '0');
}

export function normalizeExcalidrawColor(rawColor, fallback = '#1e293b') {
  if (typeof rawColor !== 'string') {
    return fallback;
  }
  const trimmed = rawColor.trim();
  if (!trimmed || trimmed === 'transparent' || trimmed === 'none') {
    return trimmed === 'transparent' || trimmed === 'none' ? 'transparent' : fallback;
  }
  if (isValidColor(trimmed)) {
    return trimmed;
  }
  const lower = trimmed.toLowerCase();
  if (NAMED_COLORS[lower]) {
    return NAMED_COLORS[lower];
  }
  const rgbMatch = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([0-9.]+%?))?\s*\)$/i.exec(
    lower,
  );
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    let alpha = 1;
    if (rgbMatch[4] !== undefined) {
      alpha = rgbMatch[4].endsWith('%')
        ? Number(rgbMatch[4].slice(0, -1)) / 100
        : Number(rgbMatch[4]);
    }
    if (!Number.isFinite(alpha) || alpha <= 0) {
      return 'transparent';
    }
    if (alpha >= 0.999) {
      return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
    }
    return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}${toHexByte(alpha * 255)}`;
  }
  return fallback;
}

function safeCoord(value, fallback = 0) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return clamp(value, -MAX_COORD_MAGNITUDE, MAX_COORD_MAGNITUDE);
}

function normalizeBoxGeometry(el) {
  let x = safeCoord(el.x, 0);
  let y = safeCoord(el.y, 0);
  let width = safeCoord(el.width, 100);
  let height = safeCoord(el.height, 80);
  if (width < 0) {
    x += width;
    width = Math.abs(width);
  }
  if (height < 0) {
    y += height;
    height = Math.abs(height);
  }
  return {
    x,
    y,
    width: clamp(width, 2, 50000),
    height: clamp(height, 2, 50000),
  };
}

function normalizeOpacity(rawOpacity) {
  if (!isFiniteNumber(rawOpacity)) {
    return 1;
  }
  const normalized = rawOpacity > 1 ? rawOpacity / 100 : rawOpacity;
  return clamp(normalized, 0.1, 1);
}

function mapGroupId(el, groupMap) {
  if (!Array.isArray(el.groupIds) || el.groupIds.length === 0) {
    return undefined;
  }
  // Use outermost group id so nested Excalidraw groups move together cleanly
  const rawGroup = el.groupIds[el.groupIds.length - 1];
  if (typeof rawGroup !== 'string' || !rawGroup) {
    return undefined;
  }
  if (!groupMap.has(rawGroup)) {
    groupMap.set(rawGroup, createId('grp'));
  }
  return groupMap.get(rawGroup);
}

function collectBoundTextMap(elements) {
  const byId = new Map();
  for (const el of elements) {
    if (el && typeof el === 'object' && typeof el.id === 'string' && !el.isDeleted) {
      byId.set(el.id, el);
    }
  }

  const boundTextByContainer = new Map();
  const consumedTextIds = new Set();

  const attachText = (containerId, textEl) => {
    if (!containerId || !textEl || consumedTextIds.has(textEl.id)) {
      return;
    }
    const container = byId.get(containerId);
    if (!container) {
      return;
    }
    if (
      container.type !== 'rectangle' &&
      container.type !== 'diamond' &&
      container.type !== 'ellipse' &&
      container.type !== 'frame'
    ) {
      // Keep arrow/line labels as standalone text so label content isn't dropped
      return;
    }
    const rawText = typeof textEl.text === 'string' ? textEl.text : '';
    const existing = boundTextByContainer.get(containerId);
    if (existing) {
      existing.text = `${existing.text}\n${rawText}`.slice(0, MAX_OBJECT_TEXT_LENGTH);
    } else {
      boundTextByContainer.set(containerId, {
        text: rawText.slice(0, MAX_OBJECT_TEXT_LENGTH),
        fontSize: isFiniteNumber(textEl.fontSize) ? clamp(textEl.fontSize, 10, 96) : 16,
      });
    }
    consumedTextIds.add(textEl.id);
  };

  for (const el of elements) {
    if (!el || el.isDeleted) continue;
    if (el.type === 'text' && typeof el.containerId === 'string' && el.containerId) {
      attachText(el.containerId, el);
    }
  }

  for (const el of elements) {
    if (!el || el.isDeleted || !Array.isArray(el.boundElements)) continue;
    for (const ref of el.boundElements) {
      if (ref && ref.type === 'text' && typeof ref.id === 'string') {
        const textEl = byId.get(ref.id);
        if (textEl && textEl.type === 'text') {
          attachText(el.id, textEl);
        }
      }
    }
  }

  return { boundTextByContainer, consumedTextIds };
}

function decimatePoints(rawPoints) {
  if (!Array.isArray(rawPoints) || rawPoints.length === 0) {
    return [{ x: 0, y: 0 }];
  }
  const filtered = [];
  for (const pt of rawPoints) {
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const x = pt[0];
    const y = pt[1];
    if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) {
      filtered.push({
        x: clamp(x, -MAX_COORD_MAGNITUDE, MAX_COORD_MAGNITUDE),
        y: clamp(y, -MAX_COORD_MAGNITUDE, MAX_COORD_MAGNITUDE),
      });
    }
  }
  if (filtered.length === 0) {
    return [{ x: 0, y: 0 }];
  }
  if (filtered.length <= MAX_PEN_POINTS) {
    return filtered;
  }
  const step = Math.ceil(filtered.length / MAX_PEN_POINTS);
  const sampled = [];
  for (let i = 0; i < filtered.length; i += step) {
    sampled.push(filtered[i]);
  }
  const last = filtered[filtered.length - 1];
  if (sampled[sampled.length - 1] !== last) {
    sampled.push(last);
  }
  return sampled.slice(0, MAX_PEN_POINTS);
}

function detectConnectorRouting(el, points) {
  if (el.elbowed === true) {
    return 'elbow';
  }
  if (points.length >= 3) {
    let orthogonalSegments = 0;
    for (let i = 1; i < points.length; i += 1) {
      const dx = Math.abs(points[i].x - points[i - 1].x);
      const dy = Math.abs(points[i].y - points[i - 1].y);
      if (dx < 1.5 || dy < 1.5) {
        orthogonalSegments += 1;
      }
    }
    if (orthogonalSegments >= points.length - 1) {
      return 'elbow';
    }
    if (el.roundness && el.roundness.type) {
      return 'curved';
    }
    return 'elbow';
  }
  if (el.roundness && el.roundness.type && points.length >= 3) {
    return 'curved';
  }
  return 'straight';
}

function findClosestAnchorForPoint(targetObj, worldPt) {
  const anchors = getConnectionAnchors(targetObj);
  if (anchors.length === 0) {
    return null;
  }
  let best = anchors[0];
  let bestDist = Math.hypot(worldPt.x - best.x, worldPt.y - best.y);
  for (let i = 1; i < anchors.length; i += 1) {
    const candidate = anchors[i];
    const dist = Math.hypot(worldPt.x - candidate.x, worldPt.y - candidate.y);
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return {
    objectId: targetObj.id,
    anchor: best.anchor,
    x: best.x,
    y: best.y,
  };
}

function deriveTitleFromFilename(filename, fallback = 'Excalidraw Import') {
  if (typeof filename !== 'string' || !filename.trim()) {
    return fallback;
  }
  const stripped = filename
    .trim()
    .replace(/\.(?:nym\.svg|excalidraw|nym\.json|json|svg)$/i, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  return sanitizeBoardTitle(stripped, fallback);
}

export function parseAndConvertExcalidraw(rawText, options = {}) {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return { valid: false, error: 'Excalidraw file is empty.' };
  }
  if (rawText.length > MAX_EXCALIDRAW_BYTES) {
    return { valid: false, error: 'Excalidraw file exceeds the 5 MB safety limit.' };
  }

  let parsed;
  try {
    parsed = safeJsonParse(rawText);
  } catch {
    return { valid: false, error: 'Excalidraw file is not valid JSON.' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, error: 'Excalidraw root must be a JSON object.' };
  }
  if (parsed.type !== 'excalidraw') {
    return { valid: false, error: 'Unsupported JSON format (expected Excalidraw type: "excalidraw").' };
  }
  if (!Array.isArray(parsed.elements)) {
    return { valid: false, error: 'Excalidraw file must contain an elements array.' };
  }
  if (parsed.elements.length > MAX_EXCALIDRAW_ELEMENTS) {
    return {
      valid: false,
      error: `Excalidraw file exceeds maximum limit of ${MAX_EXCALIDRAW_ELEMENTS} elements.`,
    };
  }

  const activeElements = parsed.elements.filter(
    (el) => el && typeof el === 'object' && !Array.isArray(el) && !el.isDeleted,
  );
  if (activeElements.length === 0) {
    return { valid: false, error: 'Excalidraw file contains no active elements.' };
  }

  const filesMap =
    parsed.files && typeof parsed.files === 'object' && !Array.isArray(parsed.files)
      ? parsed.files
      : {};
  const { boundTextByContainer, consumedTextIds } = collectBoundTextMap(activeElements);

  const idMap = new Map();
  const groupMap = new Map();
  const nymByOrigId = new Map();
  const orderedEntries = [];
  let skipped = 0;

  // Pass 1: Non-connector elements (so connector bindings resolve cleanly in any order)
  for (let i = 0; i < activeElements.length; i += 1) {
    const el = activeElements[i];
    if (el.type === 'text' && el.id && consumedTextIds.has(el.id)) {
      continue;
    }
    if (el.type === 'arrow' || el.type === 'line') {
      orderedEntries.push({ kind: 'connector', el });
      continue;
    }

    const origId = typeof el.id === 'string' && el.id ? el.id : `ex-${i}`;
    const strokeColor = normalizeExcalidrawColor(el.strokeColor, '#1e293b');
    const fillColor = normalizeExcalidrawColor(el.backgroundColor, 'transparent');
    const strokeWidth = isFiniteNumber(el.strokeWidth) ? clamp(el.strokeWidth, 0, 64) : 2;
    const opacity = normalizeOpacity(el.opacity);
    const rotation = isFiniteNumber(el.angle) ? el.angle : 0;
    const groupId = mapGroupId(el, groupMap);
    const locked = el.locked === true;

    let nymType = null;
    if (el.type === 'rectangle') nymType = OBJECT_TYPES.RECT;
    else if (el.type === 'diamond') nymType = OBJECT_TYPES.DIAMOND;
    else if (el.type === 'ellipse') nymType = OBJECT_TYPES.ELLIPSE;
    else if (el.type === 'frame') nymType = OBJECT_TYPES.FRAME;
    else if (el.type === 'freedraw') nymType = OBJECT_TYPES.PEN;
    else if (el.type === 'text') nymType = OBJECT_TYPES.TEXT;
    else if (el.type === 'image') nymType = OBJECT_TYPES.IMAGE;

    if (!nymType) {
      skipped += 1;
      continue;
    }

    const nymId = createId(nymType);
    idMap.set(origId, nymId);

    try {
      let created = null;
      if (nymType === OBJECT_TYPES.RECT || nymType === OBJECT_TYPES.DIAMOND || nymType === OBJECT_TYPES.ELLIPSE) {
        const box = normalizeBoxGeometry(el);
        const boundText = boundTextByContainer.get(origId);
        created = createBoardObject(nymType, {
          id: nymId,
          ...box,
          strokeColor: strokeColor === 'transparent' && fillColor === 'transparent' ? '#1e293b' : strokeColor,
          fillColor,
          strokeWidth,
          opacity,
          rotation,
          groupId,
          locked,
          text: boundText?.text || '',
          fontSize: boundText?.fontSize,
        });
      } else if (nymType === OBJECT_TYPES.FRAME) {
        const box = normalizeBoxGeometry(el);
        const boundText = boundTextByContainer.get(origId);
        const frameLabel =
          (typeof el.name === 'string' && el.name.trim()) ||
          (boundText?.text && boundText.text.trim()) ||
          'Section';
        created = createBoardObject(OBJECT_TYPES.FRAME, {
          id: nymId,
          ...box,
          strokeColor: strokeColor === 'transparent' ? '#64748b' : strokeColor,
          fillColor,
          strokeWidth: clamp(strokeWidth || 1.5, 0, 12),
          opacity,
          rotation,
          groupId,
          locked,
          label: frameLabel.slice(0, 120),
        });
      } else if (nymType === OBJECT_TYPES.PEN) {
        const pts = decimatePoints(el.points);
        created = createBoardObject(OBJECT_TYPES.PEN, {
          id: nymId,
          x: safeCoord(el.x, 0),
          y: safeCoord(el.y, 0),
          points: pts,
          strokeColor: strokeColor === 'transparent' ? '#1e293b' : strokeColor,
          fillColor: 'transparent',
          strokeWidth: Math.max(1, strokeWidth),
          opacity,
          rotation,
          groupId,
          locked,
        });
      } else if (nymType === OBJECT_TYPES.TEXT) {
        const textValue = typeof el.text === 'string' ? el.text.slice(0, MAX_OBJECT_TEXT_LENGTH) : '';
        if (!textValue.trim()) {
          skipped += 1;
          continue;
        }
        created = createBoardObject(OBJECT_TYPES.TEXT, {
          id: nymId,
          x: safeCoord(el.x, 0),
          y: safeCoord(el.y, 0),
          text: textValue,
          fontSize: isFiniteNumber(el.fontSize) ? clamp(el.fontSize, 10, 96) : 18,
          strokeColor: strokeColor === 'transparent' ? '#1e293b' : strokeColor,
          fillColor: 'transparent',
          opacity,
          rotation,
          groupId,
          locked,
        });
      } else if (nymType === OBJECT_TYPES.IMAGE) {
        const fileEntry = typeof el.fileId === 'string' ? filesMap[el.fileId] : null;
        const dataUrl = typeof fileEntry?.dataURL === 'string' ? fileEntry.dataURL.trim() : '';
        const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
        const mimeType = match ? match[1].toLowerCase() : '';
        const base64 = match ? match[2].replace(/\s+/g, '') : '';
        if (!ALLOWED_IMAGE_MIME_SET.has(mimeType) || !isValidImageBase64(base64)) {
          skipped += 1;
          continue;
        }
        const box = normalizeBoxGeometry(el);
        created = createBoardObject(OBJECT_TYPES.IMAGE, {
          id: nymId,
          ...box,
          mimeType,
          imageData: base64,
          opacity,
          rotation,
          groupId,
          locked,
        });
      }

      if (created) {
        const clean = sanitizeBoardObject(created);
        nymByOrigId.set(origId, clean);
        orderedEntries.push({ kind: 'ready', obj: clean });
      }
    } catch {
      skipped += 1;
    }
  }

  // Pass 2: Connectors (arrows & lines) with startBinding / endBinding resolution
  const objects = [];
  for (let i = 0; i < orderedEntries.length; i += 1) {
    const entry = orderedEntries[i];
    if (entry.kind === 'ready') {
      objects.push(entry.obj);
      continue;
    }

    const el = entry.el;
    const origId = typeof el.id === 'string' && el.id ? el.id : `ex-conn-${i}`;
    const isArrow = el.type === 'arrow' || Boolean(el.endArrowhead);
    const nymType = isArrow ? OBJECT_TYPES.ARROW : OBJECT_TYPES.LINE;
    const nymId = createId(nymType);
    idMap.set(origId, nymId);

    const baseX = safeCoord(el.x, 0);
    const baseY = safeCoord(el.y, 0);
    const pts = Array.isArray(el.points) && el.points.length >= 2
      ? decimatePoints(el.points)
      : [
          { x: 0, y: 0 },
          { x: safeCoord(el.width, 120), y: safeCoord(el.height, 0) },
        ];

    const firstPt = pts[0];
    const lastPt = pts[pts.length - 1];
    let x1 = safeCoord(baseX + firstPt.x, baseX);
    let y1 = safeCoord(baseY + firstPt.y, baseY);
    let x2 = safeCoord(baseX + lastPt.x, baseX + 120);
    let y2 = safeCoord(baseY + lastPt.y, baseY);

    let startAnchor = null;
    let endAnchor = null;
    if (el.startBinding && typeof el.startBinding.elementId === 'string') {
      const targetObj = nymByOrigId.get(el.startBinding.elementId);
      if (targetObj) {
        const resolved = findClosestAnchorForPoint(targetObj, { x: x1, y: y1 });
        if (resolved) {
          startAnchor = { objectId: resolved.objectId, anchor: resolved.anchor };
          x1 = resolved.x;
          y1 = resolved.y;
        }
      }
    }
    if (el.endBinding && typeof el.endBinding.elementId === 'string') {
      const targetObj = nymByOrigId.get(el.endBinding.elementId);
      if (targetObj) {
        const resolved = findClosestAnchorForPoint(targetObj, { x: x2, y: y2 });
        if (resolved) {
          endAnchor = { objectId: resolved.objectId, anchor: resolved.anchor };
          x2 = resolved.x;
          y2 = resolved.y;
        }
      }
    }

    const strokeColor = normalizeExcalidrawColor(el.strokeColor, '#1e293b');
    const strokeWidth = isFiniteNumber(el.strokeWidth) ? clamp(el.strokeWidth, 1, 64) : 2;
    const opacity = normalizeOpacity(el.opacity);
    const rotation = isFiniteNumber(el.angle) ? el.angle : 0;
    const groupId = mapGroupId(el, groupMap);
    const locked = el.locked === true;
    const routing = detectConnectorRouting(el, pts);

    try {
      const conn = createBoardObject(nymType, {
        id: nymId,
        x: x1,
        y: y1,
        x2,
        y2,
        startAnchor,
        endAnchor,
        routing,
        strokeColor: strokeColor === 'transparent' ? '#1e293b' : strokeColor,
        fillColor: 'transparent',
        strokeWidth,
        opacity,
        rotation,
        groupId,
        locked,
      });
      const clean = sanitizeBoardObject(conn);
      nymByOrigId.set(origId, clean);
      objects.push(clean);
    } catch {
      skipped += 1;
    }
  }

  if (objects.length === 0) {
    return { valid: false, error: 'No supported elements could be imported from this Excalidraw file.' };
  }

  const title = deriveTitleFromFilename(options.filename, options.fallbackTitle || 'Excalidraw Import');
  return {
    valid: true,
    skipped,
    data: {
      title,
      objects,
    },
  };
}

export function importExcalidrawIntoDocStore(rawText, docStore, options = {}) {
  if (docStore?.isReadOnly?.()) {
    return {
      valid: false,
      readOnly: true,
      error: 'Read-only mode: view-only participants cannot import files onto the board.',
    };
  }
  const result = parseAndConvertExcalidraw(rawText, options);
  if (!result.valid) {
    return result;
  }

  const hasExistingObjects = typeof docStore.getObjectCount === 'function' && docStore.getObjectCount() > 0;
  if (hasExistingObjects) {
    const remapped = remapImportedObjectsForDocStore(result.data.objects, docStore);
    const added = docStore.addObjects(remapped);
    return {
      valid: true,
      merged: true,
      count: added,
      skipped: result.skipped || 0,
      title: docStore.getTitle(result.data.title),
      source: 'excalidraw',
    };
  }

  docStore.replaceAll(result.data);
  return {
    valid: true,
    merged: false,
    count: result.data.objects.length,
    skipped: result.skipped || 0,
    title: result.data.title,
    source: 'excalidraw',
  };
}

export function importBoardFileIntoDocStore(rawText, docStore, options = {}) {
  if (docStore?.isReadOnly?.()) {
    return {
      valid: false,
      readOnly: true,
      error: 'Read-only mode: view-only participants cannot import files onto the board.',
    };
  }
  const filename = String(options.filename || '').toLowerCase();
  const trimmed = typeof rawText === 'string' ? rawText.trim() : '';

  if (
    filename.endsWith('.svg') ||
    trimmed.startsWith('<svg') ||
    trimmed.startsWith('<?xml')
  ) {
    const svgResult = importNymSvgIntoDocStore(rawText, docStore);
    return { ...svgResult, source: 'nym-svg' };
  }

  let parsed = null;
  try {
    parsed = safeJsonParse(rawText);
  } catch {
    return { valid: false, error: 'File is neither valid JSON nor a .nym.svg diagram.' };
  }

  if (parsed && typeof parsed === 'object' && parsed.type === 'excalidraw') {
    return importExcalidrawIntoDocStore(rawText, docStore, options);
  }

  if (filename.endsWith('.excalidraw') && parsed?.format !== 'nym-board') {
    return importExcalidrawIntoDocStore(rawText, docStore, options);
  }

  const jsonResult = importJsonIntoDocStore(rawText, docStore);
  return { ...jsonResult, source: 'nym-json' };
}
