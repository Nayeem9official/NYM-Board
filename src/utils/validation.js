export const ROOM_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{3,47}$/i;
const HEX_COLOR_PATTERN = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

export const MAX_PEN_POINTS = 20000;
export const MAX_OBJECT_TEXT_LENGTH = 10000;

export const ALLOWED_OBJECT_TYPES = Object.freeze([
  'pen',
  'rect',
  'ellipse',
  'diamond',
  'line',
  'arrow',
  'text',
  'sticky',
  'image',
  'frame',
]);

export const ALLOWED_CONNECTOR_ROUTINGS = Object.freeze([
  'straight',
  'curved',
  'elbow',
]);

export const ALLOWED_ANCHOR_SIDES = Object.freeze([
  'top',
  'right',
  'bottom',
  'left',
  'center',
]);

export const ALLOWED_IMAGE_MIME_TYPES = Object.freeze([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export const MAX_IMAGE_BASE64_LENGTH = 640 * 1024;
export const MAX_IMAGE_DIMENSION = 4096;
export const MAX_ASSET_BYTES = 2 * 1024 * 1024;
export const ASSET_HASH_PATTERN = /^[a-f0-9]{64}$/;
export const GROUP_ID_PATTERN = /^[a-zA-Z0-9_-]{3,80}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const DISALLOWED_ID_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function safeJsonParse(rawText) {
  return JSON.parse(rawText, (key, value) => {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return undefined;
    }
    return value;
  });
}

export function isValidGroupId(value) {
  return typeof value === 'string' && !DISALLOWED_ID_KEYS.has(value) && GROUP_ID_PATTERN.test(value);
}

export function isValidAssetHash(value) {
  return typeof value === 'string' && ASSET_HASH_PATTERN.test(value);
}

export function isValidAnchorRef(anchor) {
  if (anchor === null || anchor === undefined) {
    return true;
  }
  if (typeof anchor !== 'object' || Array.isArray(anchor)) {
    return false;
  }
  if (typeof anchor.objectId !== 'string' || anchor.objectId.length < 3 || anchor.objectId.length > 100) {
    return false;
  }
  return ALLOWED_ANCHOR_SIDES.includes(anchor.anchor);
}

export function isValidImageBase64(value) {
  return (
    typeof value === 'string' &&
    value.length >= 16 &&
    value.length <= MAX_IMAGE_BASE64_LENGTH &&
    value.length % 4 === 0 &&
    BASE64_PATTERN.test(value)
  );
}

export function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function clamp(value, min, max) {
  if (!isFiniteNumber(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

export function isValidRoomId(roomId) {
  return typeof roomId === 'string' && ROOM_ID_PATTERN.test(roomId.trim());
}

export function normalizeRoomId(rawValue) {
  if (typeof rawValue !== 'string') {
    return null;
  }
  const trimmed = rawValue.trim().toLowerCase();
  return ROOM_ID_PATTERN.test(trimmed) ? trimmed : null;
}

export function isValidColor(color) {
  if (typeof color !== 'string') {
    return false;
  }
  return color === 'transparent' || HEX_COLOR_PATTERN.test(color.trim());
}

export function sanitizeBoardTitle(title, fallback = 'Untitled Board') {
  if (typeof title !== 'string') {
    return fallback;
  }
  const cleaned = title.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80);
  return cleaned || fallback;
}

export function validateBoardObject(candidate) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return { valid: false, reason: 'Object must be a non-null plain object.' };
  }

  if (
    typeof candidate.id !== 'string' ||
    candidate.id.length < 3 ||
    candidate.id.length > 100 ||
    DISALLOWED_ID_KEYS.has(candidate.id)
  ) {
    return { valid: false, reason: 'Invalid object id.' };
  }

  if (!ALLOWED_OBJECT_TYPES.includes(candidate.type)) {
    return { valid: false, reason: `Unsupported object type: ${String(candidate.type)}` };
  }

  if (!isFiniteNumber(candidate.x) || !isFiniteNumber(candidate.y)) {
    return { valid: false, reason: 'Object coordinates must be finite numbers.' };
  }

  if (candidate.strokeColor !== undefined && !isValidColor(candidate.strokeColor)) {
    return { valid: false, reason: 'Invalid strokeColor.' };
  }

  if (candidate.fillColor !== undefined && !isValidColor(candidate.fillColor)) {
    return { valid: false, reason: 'Invalid fillColor.' };
  }

  if (
    candidate.strokeWidth !== undefined &&
    (!isFiniteNumber(candidate.strokeWidth) || candidate.strokeWidth < 0 || candidate.strokeWidth > 64)
  ) {
    return { valid: false, reason: 'strokeWidth must be between 0 and 64.' };
  }

  if (candidate.rotation !== undefined && !isFiniteNumber(candidate.rotation)) {
    return { valid: false, reason: 'rotation must be a finite number.' };
  }

  if (candidate.opacity !== undefined && (!isFiniteNumber(candidate.opacity) || candidate.opacity < 0 || candidate.opacity > 1)) {
    return { valid: false, reason: 'opacity must be between 0 and 1.' };
  }

  if (candidate.fontSize !== undefined && (!isFiniteNumber(candidate.fontSize) || candidate.fontSize < 6 || candidate.fontSize > 200)) {
    return { valid: false, reason: 'fontSize must be between 6 and 200.' };
  }

  if (candidate.locked !== undefined && typeof candidate.locked !== 'boolean') {
    return { valid: false, reason: 'locked must be a boolean.' };
  }

  if (candidate.groupId !== undefined && candidate.groupId !== null && !isValidGroupId(candidate.groupId)) {
    return { valid: false, reason: 'Invalid groupId.' };
  }

  if (candidate.type === 'pen') {
    if (!Array.isArray(candidate.points) || candidate.points.length === 0) {
      return { valid: false, reason: 'Pen stroke requires at least one point.' };
    }
    if (candidate.points.length > MAX_PEN_POINTS) {
      return { valid: false, reason: `Pen stroke exceeds maximum of ${MAX_PEN_POINTS} points.` };
    }
    const invalidPoint = candidate.points.some(
      (pt) => !pt || !isFiniteNumber(pt.x) || !isFiniteNumber(pt.y),
    );
    if (invalidPoint) {
      return { valid: false, reason: 'Pen stroke points must contain finite x and y values.' };
    }
  }

  if (candidate.type === 'line' || candidate.type === 'arrow') {
    if (!isFiniteNumber(candidate.x2) || !isFiniteNumber(candidate.y2)) {
      return { valid: false, reason: 'Line and arrow objects require finite x2 and y2 values.' };
    }
    if (!isValidAnchorRef(candidate.startAnchor) || !isValidAnchorRef(candidate.endAnchor)) {
      return { valid: false, reason: 'Invalid connector anchor reference.' };
    }
    if (
      candidate.routing !== undefined &&
      !ALLOWED_CONNECTOR_ROUTINGS.includes(candidate.routing)
    ) {
      return { valid: false, reason: 'Invalid connector routing style.' };
    }
  }

  if (
    (candidate.type === 'rect' ||
      candidate.type === 'ellipse' ||
      candidate.type === 'diamond' ||
      candidate.type === 'sticky' ||
      candidate.type === 'image' ||
      candidate.type === 'frame') &&
    (!isFiniteNumber(candidate.width) || !isFiniteNumber(candidate.height))
  ) {
    return { valid: false, reason: 'Bounded object requires finite width and height.' };
  }

  if (candidate.type === 'frame' && candidate.label !== undefined) {
    if (typeof candidate.label !== 'string') {
      return { valid: false, reason: 'Frame label must be a string.' };
    }
    if (candidate.label.length > 120) {
      return { valid: false, reason: 'Frame label exceeds 120 characters.' };
    }
  }

  if (candidate.type === 'image') {
    if (candidate.width <= 0 || candidate.height <= 0 || candidate.width > 10000 || candidate.height > 10000) {
      return { valid: false, reason: 'Image dimensions must be positive and within bounds.' };
    }
    if (!ALLOWED_IMAGE_MIME_TYPES.includes(candidate.mimeType)) {
      return { valid: false, reason: 'Unsupported image MIME type (PNG, JPEG, WebP, or GIF only).' };
    }
    const hasValidHash = isValidAssetHash(candidate.assetHash);
    const hasInlineData = candidate.imageData !== undefined && candidate.imageData !== '';
    if (!hasValidHash && !isValidImageBase64(candidate.imageData)) {
      return { valid: false, reason: 'Invalid or oversized image payload.' };
    }
    if (hasValidHash && hasInlineData && !isValidImageBase64(candidate.imageData)) {
      return { valid: false, reason: 'Invalid inline image payload.' };
    }
    if (
      candidate.assetByteLength !== undefined &&
      (!isFiniteNumber(candidate.assetByteLength) ||
        candidate.assetByteLength < 1 ||
        candidate.assetByteLength > MAX_ASSET_BYTES)
    ) {
      return { valid: false, reason: 'Invalid image assetByteLength.' };
    }
    if (
      candidate.naturalWidth !== undefined &&
      (!isFiniteNumber(candidate.naturalWidth) || candidate.naturalWidth < 1 || candidate.naturalWidth > MAX_IMAGE_DIMENSION)
    ) {
      return { valid: false, reason: 'Invalid image naturalWidth.' };
    }
    if (
      candidate.naturalHeight !== undefined &&
      (!isFiniteNumber(candidate.naturalHeight) || candidate.naturalHeight < 1 || candidate.naturalHeight > MAX_IMAGE_DIMENSION)
    ) {
      return { valid: false, reason: 'Invalid image naturalHeight.' };
    }
  }

  if (
    (candidate.type === 'text' ||
      candidate.type === 'sticky' ||
      candidate.type === 'rect' ||
      candidate.type === 'ellipse' ||
      candidate.type === 'diamond') &&
    candidate.text !== undefined
  ) {
    if (typeof candidate.text !== 'string') {
      return { valid: false, reason: 'Object text must be a string.' };
    }
    if (candidate.text.length > MAX_OBJECT_TEXT_LENGTH) {
      return { valid: false, reason: `Object text exceeds ${MAX_OBJECT_TEXT_LENGTH} characters.` };
    }
  }

  return { valid: true };
}

/**
 * Returns an allow-listed clone of a validated board object so arbitrary
 * unexpected properties from untrusted imports cannot enter DocStore.
 */
export function sanitizeBoardObject(obj) {
  const clean = {
    id: obj.id,
    type: obj.type,
    schemaVersion: isFiniteNumber(obj.schemaVersion) ? obj.schemaVersion : 1,
    x: obj.x,
    y: obj.y,
    strokeColor: obj.strokeColor !== undefined && isValidColor(obj.strokeColor) ? obj.strokeColor : '#111827',
    fillColor: obj.fillColor !== undefined && isValidColor(obj.fillColor) ? obj.fillColor : 'transparent',
    strokeWidth: isFiniteNumber(obj.strokeWidth) ? obj.strokeWidth : 2,
    opacity: isFiniteNumber(obj.opacity) ? clamp(obj.opacity, 0, 1) : 1,
    rotation: isFiniteNumber(obj.rotation) ? obj.rotation : 0,
    createdAt: isFiniteNumber(obj.createdAt) ? obj.createdAt : Date.now(),
    updatedAt: isFiniteNumber(obj.updatedAt) ? obj.updatedAt : Date.now(),
  };

  if (obj.locked === true) {
    clean.locked = true;
  }

  if (isValidGroupId(obj.groupId)) {
    clean.groupId = obj.groupId;
  }

  if (obj.type === 'pen') {
    clean.points = obj.points.map((pt) => ({ x: pt.x, y: pt.y }));
  } else if (obj.type === 'line' || obj.type === 'arrow') {
    clean.x2 = obj.x2;
    clean.y2 = obj.y2;
    if (obj.startAnchor && isValidAnchorRef(obj.startAnchor)) {
      clean.startAnchor = { objectId: obj.startAnchor.objectId, anchor: obj.startAnchor.anchor };
    } else {
      clean.startAnchor = null;
    }
    if (obj.endAnchor && isValidAnchorRef(obj.endAnchor)) {
      clean.endAnchor = { objectId: obj.endAnchor.objectId, anchor: obj.endAnchor.anchor };
    } else {
      clean.endAnchor = null;
    }
    if (obj.routing && ALLOWED_CONNECTOR_ROUTINGS.includes(obj.routing)) {
      clean.routing = obj.routing;
    }
  } else if (obj.type === 'rect' || obj.type === 'ellipse' || obj.type === 'diamond') {
    clean.width = obj.width;
    clean.height = obj.height;
    if (typeof obj.text === 'string' && obj.text.length > 0) {
      clean.text = obj.text;
    }
    if (isFiniteNumber(obj.fontSize)) {
      clean.fontSize = clamp(obj.fontSize, 6, 200);
    }
  } else if (obj.type === 'frame') {
    clean.width = obj.width;
    clean.height = obj.height;
    clean.label = typeof obj.label === 'string' ? obj.label.slice(0, 120) : 'Section';
  } else if (obj.type === 'sticky') {
    clean.width = obj.width;
    clean.height = obj.height;
    clean.text = typeof obj.text === 'string' ? obj.text : '';
    clean.fontSize = isFiniteNumber(obj.fontSize) ? clamp(obj.fontSize, 6, 200) : 15;
  } else if (obj.type === 'text') {
    clean.text = typeof obj.text === 'string' ? obj.text : '';
    clean.fontSize = isFiniteNumber(obj.fontSize) ? clamp(obj.fontSize, 6, 200) : 18;
  } else if (obj.type === 'image') {
    clean.width = clamp(obj.width, 1, 10000);
    clean.height = clamp(obj.height, 1, 10000);
    clean.mimeType = obj.mimeType;
    if (isValidAssetHash(obj.assetHash)) {
      clean.assetHash = obj.assetHash;
    }
    if (isValidImageBase64(obj.imageData)) {
      clean.imageData = obj.imageData;
    } else if (!clean.assetHash) {
      clean.imageData = obj.imageData || '';
    }
    if (isFiniteNumber(obj.assetByteLength) && obj.assetByteLength >= 1 && obj.assetByteLength <= MAX_ASSET_BYTES) {
      clean.assetByteLength = Math.floor(obj.assetByteLength);
    }
    clean.naturalWidth = isFiniteNumber(obj.naturalWidth)
      ? Math.round(clamp(obj.naturalWidth, 1, MAX_IMAGE_DIMENSION))
      : Math.round(clean.width);
    clean.naturalHeight = isFiniteNumber(obj.naturalHeight)
      ? Math.round(clamp(obj.naturalHeight, 1, MAX_IMAGE_DIMENSION))
      : Math.round(clean.height);
  }

  return clean;
}
