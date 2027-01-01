import { SCHEMA_VERSION, DEFAULT_STYLE } from '../app/config.js';
import { createId } from '../utils/ids.js';
import { validateBoardObject, clamp } from '../utils/validation.js';

export const OBJECT_TYPES = Object.freeze({
  PEN: 'pen',
  RECT: 'rect',
  ELLIPSE: 'ellipse',
  DIAMOND: 'diamond',
  LINE: 'line',
  ARROW: 'arrow',
  TEXT: 'text',
  STICKY: 'sticky',
  IMAGE: 'image',
  FRAME: 'frame',
});

export function createBoardObject(type, props = {}) {
  const now = Date.now();
  const base = {
    id: props.id || createId(type),
    type,
    schemaVersion: SCHEMA_VERSION,
    x: Number(props.x ?? 0),
    y: Number(props.y ?? 0),
    strokeColor: props.strokeColor ?? DEFAULT_STYLE.strokeColor,
    fillColor: props.fillColor ?? DEFAULT_STYLE.fillColor,
    strokeWidth: clamp(Number(props.strokeWidth ?? DEFAULT_STYLE.strokeWidth), 0, 64),
    opacity: clamp(Number(props.opacity ?? 1), 0.1, 1),
    rotation: Number.isFinite(Number(props.rotation)) ? Number(props.rotation) : 0,
    createdAt: Number(props.createdAt ?? now),
    updatedAt: Number(props.updatedAt ?? now),
  };
  if (props.locked === true) {
    base.locked = true;
  }
  if (typeof props.groupId === 'string' && props.groupId.trim()) {
    base.groupId = props.groupId.trim();
  }

  let object;
  switch (type) {
    case OBJECT_TYPES.PEN:
      object = {
        ...base,
        points: Array.isArray(props.points) ? props.points.map((pt) => ({ x: pt.x, y: pt.y })) : [],
      };
      break;
    case OBJECT_TYPES.RECT:
    case OBJECT_TYPES.ELLIPSE:
    case OBJECT_TYPES.DIAMOND:
      object = {
        ...base,
        width: Number(props.width ?? 0),
        height: Number(props.height ?? 0),
      };
      if (typeof props.text === 'string' && props.text.length > 0) {
        object.text = props.text;
      }
      if (props.fontSize !== undefined && Number.isFinite(Number(props.fontSize))) {
        object.fontSize = clamp(Number(props.fontSize), 10, 96);
      }
      break;
    case OBJECT_TYPES.LINE:
    case OBJECT_TYPES.ARROW:
      object = {
        ...base,
        x2: Number(props.x2 ?? base.x),
        y2: Number(props.y2 ?? base.y),
        startAnchor: props.startAnchor
          ? { objectId: props.startAnchor.objectId, anchor: props.startAnchor.anchor }
          : null,
        endAnchor: props.endAnchor
          ? { objectId: props.endAnchor.objectId, anchor: props.endAnchor.anchor }
          : null,
      };
      if (props.routing === 'curved' || props.routing === 'elbow' || props.routing === 'straight') {
        object.routing = props.routing;
      }
      break;
    case OBJECT_TYPES.TEXT:
      object = {
        ...base,
        text: String(props.text ?? ''),
        fontSize: clamp(Number(props.fontSize ?? 18), 10, 96),
      };
      break;
    case OBJECT_TYPES.STICKY:
      object = {
        ...base,
        width: Number(props.width ?? 180),
        height: Number(props.height ?? 140),
        fillColor: props.fillColor && props.fillColor !== 'transparent' ? props.fillColor : '#fef3c7',
        text: String(props.text ?? ''),
        fontSize: clamp(Number(props.fontSize ?? 15), 10, 48),
      };
      break;
    case OBJECT_TYPES.IMAGE: {
      object = {
        ...base,
        width: Number(props.width ?? 240),
        height: Number(props.height ?? 180),
        strokeColor: 'transparent',
        fillColor: 'transparent',
        strokeWidth: 0,
        mimeType: String(props.mimeType ?? ''),
        naturalWidth: Number(props.naturalWidth ?? props.width ?? 240),
        naturalHeight: Number(props.naturalHeight ?? props.height ?? 180),
      };
      if (props.assetHash) {
        object.assetHash = String(props.assetHash).toLowerCase();
      }
      if (props.assetByteLength !== undefined && props.assetByteLength !== null) {
        object.assetByteLength = Number(props.assetByteLength);
      }
      if (props.imageData) {
        object.imageData = String(props.imageData);
      } else if (!object.assetHash) {
        object.imageData = '';
      }
      break;
    }
    case OBJECT_TYPES.FRAME:
      object = {
        ...base,
        width: Number(props.width ?? 420),
        height: Number(props.height ?? 280),
        strokeColor: props.strokeColor ?? '#64748b',
        fillColor: props.fillColor ?? 'transparent',
        strokeWidth: clamp(Number(props.strokeWidth ?? 1.5), 0, 12),
        label: String(props.label ?? 'Section').slice(0, 120),
      };
      break;
    default:
      throw new Error(`Unsupported object type: ${String(type)}`);
  }

  const check = validateBoardObject(object);
  if (!check.valid) {
    throw new Error(`Invalid board object: ${check.reason}`);
  }

  return object;
}

export function createDocumentEnvelope({ roomId, title, objects = [] }) {
  return {
    format: 'nym-board',
    schemaVersion: SCHEMA_VERSION,
    roomId,
    title,
    exportedAt: new Date().toISOString(),
    objects,
  };
}
