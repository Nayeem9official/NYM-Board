export const ROOM_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{3,47}$/i;
const HEX_COLOR_PATTERN = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

export const MAX_PEN_POINTS = 20000;
export const MAX_OBJECT_TEXT_LENGTH = 10000;

export const ALLOWED_OBJECT_TYPES = Object.freeze([
  'pen',
  'rect',
  'ellipse',
  'line',
  'arrow',
  'text',
  'sticky',
]);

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

  if (typeof candidate.id !== 'string' || candidate.id.length < 3 || candidate.id.length > 100) {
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

  if (
    (candidate.type === 'line' || candidate.type === 'arrow') &&
    (!isFiniteNumber(candidate.x2) || !isFiniteNumber(candidate.y2))
  ) {
    return { valid: false, reason: 'Line and arrow objects require finite x2 and y2 values.' };
  }

  if (
    (candidate.type === 'rect' ||
      candidate.type === 'ellipse' ||
      candidate.type === 'sticky') &&
    (!isFiniteNumber(candidate.width) || !isFiniteNumber(candidate.height))
  ) {
    return { valid: false, reason: 'Bounded object requires finite width and height.' };
  }

  if (
    (candidate.type === 'text' || candidate.type === 'sticky') &&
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

  if (obj.type === 'pen') {
    clean.points = obj.points.map((pt) => ({ x: pt.x, y: pt.y }));
  } else if (obj.type === 'line' || obj.type === 'arrow') {
    clean.x2 = obj.x2;
    clean.y2 = obj.y2;
  } else if (obj.type === 'rect' || obj.type === 'ellipse') {
    clean.width = obj.width;
    clean.height = obj.height;
  } else if (obj.type === 'sticky') {
    clean.width = obj.width;
    clean.height = obj.height;
    clean.text = typeof obj.text === 'string' ? obj.text : '';
    clean.fontSize = isFiniteNumber(obj.fontSize) ? clamp(obj.fontSize, 6, 200) : 15;
  } else if (obj.type === 'text') {
    clean.text = typeof obj.text === 'string' ? obj.text : '';
    clean.fontSize = isFiniteNumber(obj.fontSize) ? clamp(obj.fontSize, 6, 200) : 18;
  }

  return clean;
}
