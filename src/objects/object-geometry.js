import { isFiniteNumber } from '../utils/validation.js';

export const HANDLE_NAMES = Object.freeze([
  'nw',
  'n',
  'ne',
  'e',
  'se',
  's',
  'sw',
  'w',
  'rotate',
]);

const DEFAULT_TEXT_CHAR_WIDTH_RATIO = 0.58;
const DEFAULT_TEXT_LINE_HEIGHT = 1.35;
const STICKY_PADDING = 14;
const MIN_OBJECT_SIZE = 8;
const ROTATE_HANDLE_OFFSET_PX = 28;
const HANDLE_HIT_RADIUS_PX = 10;
const LINE_HIT_TOLERANCE_PX = 8;
export const QUICK_CREATE_GAP_PX = 160;
const QUICK_CREATE_OFFSET_PX = 34;
const QUICK_CREATE_TOP_OFFSET_PX = 62;
const QUICK_CREATE_RADIUS_PX = 10;
const QUICK_CREATE_HIT_RADIUS_PX = 15;
const QUICK_CREATE_TOUCH_HIT_RADIUS_PX = 22;

export function estimateTextSize(text = '', fontSize = 18) {
  const lines = String(text || ' ').split('\n');
  const maxChars = lines.reduce((max, line) => Math.max(max, line.length), 1);
  const width = Math.max(fontSize * 1.4, maxChars * fontSize * DEFAULT_TEXT_CHAR_WIDTH_RATIO);
  const height = Math.max(fontSize * DEFAULT_TEXT_LINE_HEIGHT, lines.length * fontSize * DEFAULT_TEXT_LINE_HEIGHT);
  return { width, height };
}

export function getRawLocalBounds(obj) {
  switch (obj.type) {
    case 'pen': {
      const pts = obj.points || [];
      if (pts.length === 0) {
        return { minX: obj.x, minY: obj.y, maxX: obj.x, maxY: obj.y };
      }
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const pt of pts) {
        const px = obj.x + pt.x;
        const py = obj.y + pt.y;
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
      }
      const pad = Math.max(2, (obj.strokeWidth || 2) / 2);
      return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
    }
    case 'line':
    case 'arrow': {
      const routing = obj.routing || 'straight';
      let minX = Math.min(obj.x, obj.x2);
      let maxX = Math.max(obj.x, obj.x2);
      let minY = Math.min(obj.y, obj.y2);
      let maxY = Math.max(obj.y, obj.y2);
      if (routing === 'elbow' || routing === 'curved') {
        const path = computeConnectorPath(obj);
        const pts = routing === 'elbow' ? path.points : [path.start, path.cp1, path.cp2, path.end];
        for (const pt of pts) {
          if (pt.x < minX) minX = pt.x;
          if (pt.y < minY) minY = pt.y;
          if (pt.x > maxX) maxX = pt.x;
          if (pt.y > maxY) maxY = pt.y;
        }
      }
      return { minX, minY, maxX, maxY };
    }
    case 'rect':
    case 'ellipse':
    case 'diamond':
    case 'sticky':
    case 'image':
    case 'frame': {
      const x1 = obj.x;
      const x2 = obj.x + obj.width;
      const y1 = obj.y;
      const y2 = obj.y + obj.height;
      return {
        minX: Math.min(x1, x2),
        minY: Math.min(y1, y2),
        maxX: Math.max(x1, x2),
        maxY: Math.max(y1, y2),
      };
    }
    case 'text': {
      const size = estimateTextSize(obj.text, obj.fontSize || 18);
      return {
        minX: obj.x,
        minY: obj.y,
        maxX: obj.x + size.width,
        maxY: obj.y + size.height,
      };
    }
    default:
      return { minX: obj.x, minY: obj.y, maxX: obj.x, maxY: obj.y };
  }
}

export function normalizeBounds(raw) {
  const width = Math.max(0, raw.maxX - raw.minX);
  const height = Math.max(0, raw.maxY - raw.minY);
  return {
    minX: raw.minX,
    minY: raw.minY,
    maxX: raw.maxX,
    maxY: raw.maxY,
    width,
    height,
    cx: raw.minX + width / 2,
    cy: raw.minY + height / 2,
  };
}

export function getObjectLocalBounds(obj) {
  return normalizeBounds(getRawLocalBounds(obj));
}

export function toLocalPoint(worldPt, obj) {
  const rotation = obj.rotation || 0;
  if (!rotation) {
    return { x: worldPt.x, y: worldPt.y };
  }
  const bounds = getObjectLocalBounds(obj);
  const dx = worldPt.x - bounds.cx;
  const dy = worldPt.y - bounds.cy;
  const cos = Math.cos(-rotation);
  const sin = Math.sin(-rotation);
  return {
    x: bounds.cx + dx * cos - dy * sin,
    y: bounds.cy + dx * sin + dy * cos,
  };
}

export function toWorldPoint(localPt, obj) {
  const rotation = obj.rotation || 0;
  if (!rotation) {
    return { x: localPt.x, y: localPt.y };
  }
  const bounds = getObjectLocalBounds(obj);
  const dx = localPt.x - bounds.cx;
  const dy = localPt.y - bounds.cy;
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  return {
    x: bounds.cx + dx * cos - dy * sin,
    y: bounds.cy + dx * sin + dy * cos,
  };
}

/**
 * Axis-aligned bounding box in world space (accounts for rotation).
 */
export function getObjectBounds(obj) {
  const local = getObjectLocalBounds(obj);
  const rotation = obj.rotation || 0;
  if (!rotation) {
    return local;
  }

  const corners = [
    toWorldPoint({ x: local.minX, y: local.minY }, obj),
    toWorldPoint({ x: local.maxX, y: local.minY }, obj),
    toWorldPoint({ x: local.maxX, y: local.maxY }, obj),
    toWorldPoint({ x: local.minX, y: local.maxY }, obj),
  ];

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pt of corners) {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }
  return normalizeBounds({ minX, minY, maxX, maxY });
}

export function getSelectionBounds(objects) {
  if (!objects || objects.length === 0) {
    return null;
  }
  if (objects.length === 1) {
    return getObjectBounds(objects[0]);
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const obj of objects) {
    const b = getObjectBounds(obj);
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
  }
  return normalizeBounds({ minX, minY, maxX, maxY });
}

export function getTransformHandles(bounds, zoom = 1, includeRotate = false) {
  const safeZoom = Math.max(0.1, zoom);
  const handles = {
    nw: { x: bounds.minX, y: bounds.minY },
    n: { x: bounds.cx, y: bounds.minY },
    ne: { x: bounds.maxX, y: bounds.minY },
    e: { x: bounds.maxX, y: bounds.cy },
    se: { x: bounds.maxX, y: bounds.maxY },
    s: { x: bounds.cx, y: bounds.maxY },
    sw: { x: bounds.minX, y: bounds.maxY },
    w: { x: bounds.minX, y: bounds.cy },
  };
  if (includeRotate) {
    handles.rotate = {
      x: bounds.cx,
      y: bounds.minY - ROTATE_HANDLE_OFFSET_PX / safeZoom,
    };
  }
  return handles;
}

export function canRotateObject(obj) {
  return (
    obj &&
    (obj.type === 'rect' ||
      obj.type === 'ellipse' ||
      obj.type === 'diamond' ||
      obj.type === 'sticky' ||
      obj.type === 'text' ||
      obj.type === 'image')
  );
}

export function isLabelableShape(obj) {
  return Boolean(obj) && (obj.type === 'rect' || obj.type === 'ellipse' || obj.type === 'diamond');
}

/**
 * Returns the safe inscribed inner rectangle (with padding) for embedded shape labels.
 * Guarantees all 4 corners lie strictly inside the angled edges of a diamond
 * (|dx|/rx + |dy|/ry <= 0.92 < 1) and strictly inside an ellipse curve
 * ((dx/rx)^2 + (dy/ry)^2 <= 0.88 < 1).
 */
export function getShapeLabelBox(obj, bounds) {
  const b = bounds || getObjectLocalBounds(obj);
  const type = obj?.type;
  let fw = 1;
  let fh = 1;
  let padXCap = 12;
  let padYCap = 8;
  if (type === 'diamond') {
    fw = 0.5;
    fh = 0.42;
    padXCap = 6;
    padYCap = 4;
  } else if (type === 'ellipse') {
    fw = 0.66;
    fh = 0.66;
    padXCap = 6;
    padYCap = 4;
  }
  const innerW = Math.max(4, b.width * fw);
  const innerH = Math.max(4, b.height * fh);
  const padX = Math.min(padXCap, innerW * 0.08);
  const padY = Math.min(padYCap, innerH * 0.08);
  const width = Math.max(4, innerW - padX * 2);
  const height = Math.max(4, innerH - padY * 2);
  return {
    minX: b.cx - width / 2,
    minY: b.cy - height / 2,
    maxX: b.cx + width / 2,
    maxY: b.cy + height / 2,
    width,
    height,
    cx: b.cx,
    cy: b.cy,
  };
}

export function isConnectableObject(obj) {
  return (
    Boolean(obj) &&
    (obj.type === 'rect' ||
      obj.type === 'ellipse' ||
      obj.type === 'diamond' ||
      obj.type === 'sticky' ||
      obj.type === 'image')
  );
}

export function isQuickCreateEligible(obj) {
  return (
    Boolean(obj) &&
    !obj.locked &&
    (obj.type === 'rect' ||
      obj.type === 'ellipse' ||
      obj.type === 'diamond' ||
      obj.type === 'sticky')
  );
}

export function getQuickCreateHandles(obj, zoom = 1) {
  if (!isQuickCreateEligible(obj)) {
    return [];
  }
  const safeZoom = Math.max(0.1, zoom);
  const b = getObjectLocalBounds(obj);
  const offset = QUICK_CREATE_OFFSET_PX / safeZoom;
  const topOffset = QUICK_CREATE_TOP_OFFSET_PX / safeZoom;
  const radius = QUICK_CREATE_RADIUS_PX / safeZoom;
  const raw = [
    { direction: 'top', x: b.cx, y: b.minY - topOffset },
    { direction: 'right', x: b.maxX + offset, y: b.cy },
    { direction: 'bottom', x: b.cx, y: b.maxY + offset },
    { direction: 'left', x: b.minX - offset, y: b.cy },
  ];
  return raw.map((item) => {
    const world = toWorldPoint({ x: item.x, y: item.y }, obj);
    return {
      direction: item.direction,
      x: world.x,
      y: world.y,
      radius,
    };
  });
}

export function hitTestQuickCreateHandle(worldPt, selectedObjects, zoom = 1, { touch = false } = {}) {
  if (!worldPt || !Array.isArray(selectedObjects) || selectedObjects.length !== 1) {
    return null;
  }
  const target = selectedObjects[0];
  if (!isQuickCreateEligible(target)) {
    return null;
  }
  const baseRadius = touch ? QUICK_CREATE_TOUCH_HIT_RADIUS_PX : QUICK_CREATE_HIT_RADIUS_PX;
  const hitRadius = baseRadius / Math.max(0.1, zoom);
  const handles = getQuickCreateHandles(target, zoom);
  let best = null;
  for (const h of handles) {
    const dist = Math.hypot(worldPt.x - h.x, worldPt.y - h.y);
    if (dist <= hitRadius && (!best || dist < best.dist)) {
      best = { direction: h.direction, dist };
    }
  }
  return best ? best.direction : null;
}

const OPPOSITE_ANCHOR = {
  top: 'bottom',
  right: 'left',
  bottom: 'top',
  left: 'right',
};

/**
 * Computes exact coordinates and bound anchor metadata for a quick-created sibling node
 * placed `gap` world units away from `sourceObj` in the requested cardinal direction.
 */
export function buildQuickCreatePlacement(sourceObj, direction, gap = QUICK_CREATE_GAP_PX) {
  if (!isQuickCreateEligible(sourceObj) || !OPPOSITE_ANCHOR[direction]) {
    return null;
  }
  const b = getObjectBounds(sourceObj);
  const width = Math.max(MIN_OBJECT_SIZE, Math.abs(sourceObj.width || b.width || 140));
  const height = Math.max(MIN_OBJECT_SIZE, Math.abs(sourceObj.height || b.height || 90));
  const safeGap = Math.max(24, Number(gap) || QUICK_CREATE_GAP_PX);

  let x = b.cx - width / 2;
  let y = b.cy - height / 2;
  if (direction === 'top') {
    y = b.minY - safeGap - height;
  } else if (direction === 'right') {
    x = b.maxX + safeGap;
  } else if (direction === 'bottom') {
    y = b.maxY + safeGap;
  } else if (direction === 'left') {
    x = b.minX - safeGap - width;
  }

  const targetAnchor = OPPOSITE_ANCHOR[direction];
  const srcAnchors = getConnectionAnchors(sourceObj);
  const srcPt = srcAnchors.find((a) => a.anchor === direction) || { x: b.cx, y: b.cy };

  let endPt = { x: x + width / 2, y: y + height / 2 };
  if (targetAnchor === 'top') {
    endPt = { x: x + width / 2, y };
  } else if (targetAnchor === 'right') {
    endPt = { x: x + width, y: y + height / 2 };
  } else if (targetAnchor === 'bottom') {
    endPt = { x: x + width / 2, y: y + height };
  } else if (targetAnchor === 'left') {
    endPt = { x, y: y + height / 2 };
  }

  return {
    x,
    y,
    width,
    height,
    sourceAnchor: direction,
    targetAnchor,
    startPt: { x: srcPt.x, y: srcPt.y },
    endPt,
  };
}

export function getArrowEndpointHandles(obj) {
  if (!obj || (obj.type !== 'line' && obj.type !== 'arrow')) {
    return null;
  }
  return {
    start: { x: obj.x, y: obj.y },
    end: { x: obj.x2, y: obj.y2 },
  };
}

export function getConnectionAnchors(obj) {
  if (!isConnectableObject(obj)) {
    return [];
  }
  const b = getObjectLocalBounds(obj);
  const raw = [
    { anchor: 'top', x: b.cx, y: b.minY },
    { anchor: 'right', x: b.maxX, y: b.cy },
    { anchor: 'bottom', x: b.cx, y: b.maxY },
    { anchor: 'left', x: b.minX, y: b.cy },
  ];
  return raw.map((pt) => {
    const world = toWorldPoint({ x: pt.x, y: pt.y }, obj);
    return { objectId: obj.id, anchor: pt.anchor, x: world.x, y: world.y };
  });
}

export function resolveAnchorPoint(anchorRef, objectsById) {
  if (!anchorRef || !objectsById) {
    return null;
  }
  const target = objectsById instanceof Map ? objectsById.get(anchorRef.objectId) : objectsById[anchorRef.objectId];
  if (!isConnectableObject(target)) {
    return null;
  }
  if (anchorRef.anchor === 'center') {
    const b = getObjectLocalBounds(target);
    return toWorldPoint({ x: b.cx, y: b.cy }, target);
  }
  const match = getConnectionAnchors(target).find((pt) => pt.anchor === anchorRef.anchor);
  return match ? { x: match.x, y: match.y } : null;
}

export function findNearestAnchor(worldPt, objects, zoom = 1, { maxDistancePx = 20, excludeIds = null } = {}) {
  const safeZoom = Math.max(0.1, zoom);
  const threshold = maxDistancePx / safeZoom;
  const excluded = excludeIds instanceof Set ? excludeIds : new Set(excludeIds || []);
  let best = null;

  for (const obj of objects || []) {
    if (!isConnectableObject(obj) || excluded.has(obj.id)) {
      continue;
    }
    const anchors = getConnectionAnchors(obj);
    for (const anchor of anchors) {
      const distance = Math.hypot(worldPt.x - anchor.x, worldPt.y - anchor.y);
      if (distance <= threshold && (!best || distance < best.distance)) {
        best = { ...anchor, distance };
      }
    }
  }

  return best;
}

export function getConnectedArrowUpdates(previewMap, allObjects) {
  if (!previewMap || previewMap.size === 0 || !Array.isArray(allObjects)) {
    return [];
  }

  const objectsById = new Map();
  for (const obj of allObjects) {
    objectsById.set(obj.id, previewMap.get(obj.id) || obj);
  }

  const updates = [];
  for (const obj of allObjects) {
    if ((obj.type !== 'line' && obj.type !== 'arrow') || previewMap.has(obj.id)) {
      continue;
    }
    const startRef = obj.startAnchor;
    const endRef = obj.endAnchor;
    const startMoved = Boolean(startRef && previewMap.has(startRef.objectId));
    const endMoved = Boolean(endRef && previewMap.has(endRef.objectId));
    if (!startMoved && !endMoved) {
      continue;
    }

    const patch = {};
    if (startMoved) {
      const pt = resolveAnchorPoint(startRef, objectsById);
      if (pt) {
        patch.x = pt.x;
        patch.y = pt.y;
      }
    }
    if (endMoved) {
      const pt = resolveAnchorPoint(endRef, objectsById);
      if (pt) {
        patch.x2 = pt.x;
        patch.y2 = pt.y;
      }
    }

    if (Object.keys(patch).length > 0) {
      updates.push({ id: obj.id, patch });
    }
  }

  return updates;
}

export function hitTestHandle(worldPt, selectedObjects, zoom = 1) {
  if (!selectedObjects || selectedObjects.length === 0) {
    return null;
  }

  const hitRadius = HANDLE_HIT_RADIUS_PX / Math.max(0.1, zoom);
  const isSingle = selectedObjects.length === 1;

  if (isSingle) {
    const obj = selectedObjects[0];
    if (obj.type === 'line' || obj.type === 'arrow') {
      const endpoints = getArrowEndpointHandles(obj);
      if (Math.hypot(worldPt.x - endpoints.start.x, worldPt.y - endpoints.start.y) <= hitRadius) {
        return 'start';
      }
      if (Math.hypot(worldPt.x - endpoints.end.x, worldPt.y - endpoints.end.y) <= hitRadius) {
        return 'end';
      }
      return null;
    }

    const localPt = toLocalPoint(worldPt, obj);
    const localBounds = getObjectLocalBounds(obj);
    const includeRotate = canRotateObject(obj);
    const handles = getTransformHandles(localBounds, zoom, includeRotate);

    for (const [name, handlePt] of Object.entries(handles)) {
      if (Math.hypot(localPt.x - handlePt.x, localPt.y - handlePt.y) <= hitRadius) {
        return name;
      }
    }
    return null;
  }

  const bounds = getSelectionBounds(selectedObjects);
  if (!bounds) {
    return null;
  }
  const handles = getTransformHandles(bounds, zoom, false);
  for (const [name, handlePt] of Object.entries(handles)) {
    if (Math.hypot(worldPt.x - handlePt.x, worldPt.y - handlePt.y) <= hitRadius) {
      return name;
    }
  }
  return null;
}

export function distanceToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq === 0) {
    return Math.hypot(px - x1, py - y1);
  }
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lengthSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

const ELBOW_STUB_PX = 24;
const CARDINAL_VECTORS = Object.freeze({
  top: { x: 0, y: -1 },
  right: { x: 1, y: 0 },
  bottom: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
});

function inferAnchorDirection(fromPt, toPt, anchorRef) {
  const side = anchorRef?.anchor;
  if (side && CARDINAL_VECTORS[side]) {
    return side;
  }
  const dx = toPt.x - fromPt.x;
  const dy = toPt.y - fromPt.y;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? 'right' : 'left';
  }
  return dy >= 0 ? 'bottom' : 'top';
}

function dedupePolyline(points) {
  const out = [];
  for (const pt of points) {
    const prev = out[out.length - 1];
    if (prev && Math.abs(prev.x - pt.x) < 0.5 && Math.abs(prev.y - pt.y) < 0.5) {
      continue;
    }
    out.push(pt);
    // Collapse collinear middle vertex (prev2 -> prev -> pt)
    while (out.length >= 3) {
      const c = out[out.length - 1];
      const b = out[out.length - 2];
      const a = out[out.length - 3];
      const sameX = Math.abs(a.x - b.x) < 0.5 && Math.abs(b.x - c.x) < 0.5;
      const sameY = Math.abs(a.y - b.y) < 0.5 && Math.abs(b.y - c.y) < 0.5;
      if (sameX || sameY) {
        out.splice(out.length - 2, 1);
      } else {
        break;
      }
    }
  }
  return out;
}

/**
 * Computes clean 90-degree orthogonal (elbow) polyline points between start and end
 * points respecting anchor exit/entry directions.
 */
export function computeElbowPath(obj, stubPx = ELBOW_STUB_PX) {
  const start = { x: obj.x, y: obj.y };
  const end = { x: obj.x2, y: obj.y2 };
  const dx = end.x - start.x;
  const dy = end.y - start.y;

  if (Math.hypot(dx, dy) < 1) {
    return [start, end];
  }

  const startDir = inferAnchorDirection(start, end, obj.startAnchor);
  const endDir = inferAnchorDirection(end, start, obj.endAnchor);
  const sVec = CARDINAL_VECTORS[startDir];
  const eVec = CARDINAL_VECTORS[endDir];
  const startHoriz = sVec.x !== 0;
  const endHoriz = eVec.x !== 0;

  const safeStub = Math.max(8, Math.min(stubPx, Math.max(Math.abs(dx), Math.abs(dy)) * 0.45 + 6));
  const pStart = { x: start.x + sVec.x * safeStub, y: start.y + sVec.y * safeStub };
  const pEnd = { x: end.x + eVec.x * safeStub, y: end.y + eVec.y * safeStub };

  // Directly aligned opposite faces -> crisp straight line
  if (startHoriz && endHoriz && sVec.x === -eVec.x && Math.abs(dy) < 1 && dx * sVec.x >= 0) {
    return [start, end];
  }
  if (!startHoriz && !endHoriz && sVec.y === -eVec.y && Math.abs(dx) < 1 && dy * sVec.y >= 0) {
    return [start, end];
  }

  let raw = [start];

  if (startHoriz && endHoriz) {
    const facing = sVec.x === -eVec.x && (end.x - start.x) * sVec.x >= 0;
    if (facing) {
      const midX = (start.x + end.x) / 2;
      raw.push({ x: midX, y: start.y }, { x: midX, y: end.y });
    } else if (sVec.x === eVec.x) {
      if (Math.abs(dy) < 1) {
        const detourY = start.y - Math.max(safeStub * 1.5, 28);
        const stepOutX =
          Math.abs(pEnd.x - pStart.x) >= 8
            ? pEnd.x
            : sVec.x > 0
              ? Math.max(pStart.x, pEnd.x) + 12
              : Math.min(pStart.x, pEnd.x) - 12;
        raw.push(
          pStart,
          { x: pStart.x, y: detourY },
          { x: stepOutX, y: detourY },
          { x: stepOutX, y: end.y },
        );
      } else {
        const edgeX = sVec.x > 0 ? Math.max(pStart.x, pEnd.x) : Math.min(pStart.x, pEnd.x);
        raw.push({ x: edgeX, y: start.y }, { x: edgeX, y: end.y });
      }
    } else {
      // Overlapping or reversed opposite-facing horizontal anchors: detour vertically
      // so the connector never collapses straight through shapes or flips its arrowhead.
      const detourGap = Math.max(safeStub * 1.5, 28);
      const midY = Math.abs(dy) < detourGap
        ? Math.min(start.y, end.y) - detourGap
        : (start.y + end.y) / 2;
      raw.push(pStart, { x: pStart.x, y: midY }, { x: pEnd.x, y: midY }, pEnd);
    }
  } else if (!startHoriz && !endHoriz) {
    const facing = sVec.y === -eVec.y && (end.y - start.y) * sVec.y >= 0;
    if (facing) {
      const midY = (start.y + end.y) / 2;
      raw.push({ x: start.x, y: midY }, { x: end.x, y: midY });
    } else if (sVec.y === eVec.y) {
      if (Math.abs(dx) < 1) {
        const detourX = start.x - Math.max(safeStub * 1.5, 28);
        const stepOutY =
          Math.abs(pEnd.y - pStart.y) >= 8
            ? pEnd.y
            : sVec.y > 0
              ? Math.max(pStart.y, pEnd.y) + 12
              : Math.min(pStart.y, pEnd.y) - 12;
        raw.push(
          pStart,
          { x: detourX, y: pStart.y },
          { x: detourX, y: stepOutY },
          { x: end.x, y: stepOutY },
        );
      } else {
        const edgeY = sVec.y > 0 ? Math.max(pStart.y, pEnd.y) : Math.min(pStart.y, pEnd.y);
        raw.push({ x: start.x, y: edgeY }, { x: end.x, y: edgeY });
      }
    } else {
      // Overlapping or reversed opposite-facing vertical anchors: detour horizontally.
      const detourGap = Math.max(safeStub * 1.5, 28);
      const midX = Math.abs(dx) < detourGap
        ? Math.min(start.x, end.x) - detourGap
        : (start.x + end.x) / 2;
      raw.push(pStart, { x: midX, y: pStart.y }, { x: midX, y: pEnd.y }, pEnd);
    }
  } else if (startHoriz && !endHoriz) {
    const canSingleBend =
      (end.x - start.x) * sVec.x >= 1 && (start.y - end.y) * eVec.y >= 1;
    if (canSingleBend) {
      raw.push({ x: end.x, y: start.y });
    } else {
      raw.push(pStart, { x: pStart.x, y: pEnd.y }, pEnd);
    }
  } else {
    const canSingleBend =
      (end.y - start.y) * sVec.y >= 1 && (start.x - end.x) * eVec.x >= 1;
    if (canSingleBend) {
      raw.push({ x: start.x, y: end.y });
    } else {
      raw.push(pStart, { x: pEnd.x, y: pStart.y }, pEnd);
    }
  }

  raw.push(end);
  return dedupePolyline(raw);
}

/**
 * Computes smooth cubic Bezier control points oriented along anchor directions.
 */
export function computeCurvedConnectorPoints(obj) {
  const start = { x: obj.x, y: obj.y };
  const end = { x: obj.x2, y: obj.y2 };
  const dist = Math.hypot(end.x - start.x, end.y - start.y);
  const handleLen = Math.max(28, Math.min(140, dist * 0.42));
  const startDir = inferAnchorDirection(start, end, obj.startAnchor);
  const endDir = inferAnchorDirection(end, start, obj.endAnchor);
  const sVec = CARDINAL_VECTORS[startDir];
  const eVec = CARDINAL_VECTORS[endDir];
  return {
    start,
    cp1: { x: start.x + sVec.x * handleLen, y: start.y + sVec.y * handleLen },
    cp2: { x: end.x + eVec.x * handleLen, y: end.y + eVec.y * handleLen },
    end,
  };
}

export function computeConnectorPath(obj) {
  const routing = obj?.routing || 'straight';
  const endAnchor = obj?.endAnchor || null;
  if (routing === 'elbow') {
    return { routing: 'elbow', points: computeElbowPath(obj), endAnchor };
  }
  if (routing === 'curved') {
    return { routing: 'curved', ...computeCurvedConnectorPoints(obj), endAnchor };
  }
  return {
    routing: 'straight',
    points: [
      { x: obj.x, y: obj.y },
      { x: obj.x2, y: obj.y2 },
    ],
    endAnchor,
  };
}

export function getConnectorEndTangent(path) {
  const anchorSide = path?.endAnchor?.anchor;
  const fallbackVec =
    anchorSide && CARDINAL_VECTORS[anchorSide]
      ? {
          x: -CARDINAL_VECTORS[anchorSide].x || 0,
          y: -CARDINAL_VECTORS[anchorSide].y || 0,
        }
      : { x: 1, y: 0 };
  if (!path) {
    return fallbackVec;
  }
  if (path.routing === 'curved') {
    let dx = path.end.x - path.cp2.x;
    let dy = path.end.y - path.cp2.y;
    if (Math.hypot(dx, dy) < 0.5) {
      dx = path.end.x - path.start.x;
      dy = path.end.y - path.start.y;
    }
    return Math.hypot(dx, dy) >= 0.5 ? { x: dx, y: dy } : fallbackVec;
  }
  const pts = path.points || [];
  if (pts.length >= 2) {
    const last = pts[pts.length - 1];
    for (let i = pts.length - 2; i >= 0; i -= 1) {
      const dx = last.x - pts[i].x;
      const dy = last.y - pts[i].y;
      if (Math.hypot(dx, dy) >= 0.5) {
        return { x: dx, y: dy };
      }
    }
  }
  return fallbackVec;
}

function evalCubicBezier(p0, p1, p2, p3, t) {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  return {
    x: mt2 * mt * p0.x + 3 * mt2 * t * p1.x + 3 * mt * t2 * p2.x + t2 * t * p3.x,
    y: mt2 * mt * p0.y + 3 * mt2 * t * p1.y + 3 * mt * t2 * p2.y + t2 * t * p3.y,
  };
}

export function getDiamondVertices(bounds) {
  return [
    { x: bounds.cx, y: bounds.minY },
    { x: bounds.maxX, y: bounds.cy },
    { x: bounds.cx, y: bounds.maxY },
    { x: bounds.minX, y: bounds.cy },
  ];
}

export function hitTestObject(worldPt, obj, zoom = 1) {
  const safeZoom = Math.max(0.1, zoom);
  const tol = LINE_HIT_TOLERANCE_PX / safeZoom;
  const pt = toLocalPoint(worldPt, obj);

  switch (obj.type) {
    case 'pen': {
      const pts = obj.points || [];
      if (pts.length === 0) return false;
      const threshold = tol + (obj.strokeWidth || 2) / 2;
      if (pts.length === 1) {
        return Math.hypot(pt.x - (obj.x + pts[0].x), pt.y - (obj.y + pts[0].y)) <= threshold;
      }
      for (let i = 0; i < pts.length - 1; i += 1) {
        const d = distanceToSegment(
          pt.x,
          pt.y,
          obj.x + pts[i].x,
          obj.y + pts[i].y,
          obj.x + pts[i + 1].x,
          obj.y + pts[i + 1].y,
        );
        if (d <= threshold) {
          return true;
        }
      }
      return false;
    }
    case 'line':
    case 'arrow': {
      const threshold = tol + (obj.strokeWidth || 2) / 2;
      const path = computeConnectorPath(obj);
      if (path.routing === 'elbow') {
        for (let i = 0; i < path.points.length - 1; i += 1) {
          const d = distanceToSegment(
            pt.x,
            pt.y,
            path.points[i].x,
            path.points[i].y,
            path.points[i + 1].x,
            path.points[i + 1].y,
          );
          if (d <= threshold) {
            return true;
          }
        }
        return false;
      }
      if (path.routing === 'curved') {
        const steps = 16;
        let prev = path.start;
        for (let i = 1; i <= steps; i += 1) {
          const cur = evalCubicBezier(path.start, path.cp1, path.cp2, path.end, i / steps);
          if (distanceToSegment(pt.x, pt.y, prev.x, prev.y, cur.x, cur.y) <= threshold) {
            return true;
          }
          prev = cur;
        }
        return false;
      }
      return distanceToSegment(pt.x, pt.y, obj.x, obj.y, obj.x2, obj.y2) <= threshold;
    }
    case 'rect': {
      const b = getObjectLocalBounds(obj);
      const isFilled = obj.fillColor && obj.fillColor !== 'transparent';
      if (isFilled) {
        return pt.x >= b.minX - tol / 2 && pt.x <= b.maxX + tol / 2 && pt.y >= b.minY - tol / 2 && pt.y <= b.maxY + tol / 2;
      }
      const inOuter = pt.x >= b.minX - tol && pt.x <= b.maxX + tol && pt.y >= b.minY - tol && pt.y <= b.maxY + tol;
      const inInner = pt.x > b.minX + tol && pt.x < b.maxX - tol && pt.y > b.minY + tol && pt.y < b.maxY - tol;
      return inOuter && !inInner;
    }
    case 'diamond': {
      const b = getObjectLocalBounds(obj);
      const rx = b.width / 2;
      const ry = b.height / 2;
      if (rx < 0.001 || ry < 0.001) {
        return false;
      }
      const isFilled = obj.fillColor && obj.fillColor !== 'transparent';
      if (isFilled) {
        const norm = Math.abs(pt.x - b.cx) / (rx + tol / 2) + Math.abs(pt.y - b.cy) / (ry + tol / 2);
        return norm <= 1;
      }
      const verts = getDiamondVertices(b);
      for (let i = 0; i < 4; i += 1) {
        const v1 = verts[i];
        const v2 = verts[(i + 1) % 4];
        if (distanceToSegment(pt.x, pt.y, v1.x, v1.y, v2.x, v2.y) <= tol) {
          return true;
        }
      }
      return false;
    }
    case 'sticky':
    case 'image': {
      const b = getObjectLocalBounds(obj);
      return pt.x >= b.minX && pt.x <= b.maxX && pt.y >= b.minY && pt.y <= b.maxY;
    }
    case 'frame': {
      const b = getObjectLocalBounds(obj);
      const labelBandHeight = Math.max(24 / safeZoom, 22);
      const inHeader =
        pt.x >= b.minX &&
        pt.x <= Math.min(b.maxX, b.minX + Math.max(120, b.width * 0.45)) &&
        pt.y >= b.minY - labelBandHeight &&
        pt.y <= b.minY + tol;
      if (inHeader) {
        return true;
      }
      const inOuter = pt.x >= b.minX - tol && pt.x <= b.maxX + tol && pt.y >= b.minY - tol && pt.y <= b.maxY + tol;
      const inInner = pt.x > b.minX + tol && pt.x < b.maxX - tol && pt.y > b.minY + tol && pt.y < b.maxY - tol;
      return inOuter && !inInner;
    }
    case 'ellipse': {
      const b = getObjectLocalBounds(obj);
      const rx = b.width / 2;
      const ry = b.height / 2;
      if (rx < 0.001 || ry < 0.001) {
        return false;
      }
      const dx = pt.x - b.cx;
      const dy = pt.y - b.cy;
      const isFilled = obj.fillColor && obj.fillColor !== 'transparent';
      if (isFilled) {
        const erx = rx + tol / 2;
        const ery = ry + tol / 2;
        return (dx * dx) / (erx * erx) + (dy * dy) / (ery * ery) <= 1;
      }
      const outer = (dx * dx) / ((rx + tol) * (rx + tol)) + (dy * dy) / ((ry + tol) * (ry + tol));
      const innerRx = Math.max(0.1, rx - tol);
      const innerRy = Math.max(0.1, ry - tol);
      const inner = (dx * dx) / (innerRx * innerRx) + (dy * dy) / (innerRy * innerRy);
      return outer <= 1 && (rx <= tol || ry <= tol || inner >= 1);
    }
    case 'text': {
      const b = getObjectLocalBounds(obj);
      const pad = 4 / safeZoom;
      return pt.x >= b.minX - pad && pt.x <= b.maxX + pad && pt.y >= b.minY - pad && pt.y <= b.maxY + pad;
    }
    default:
      return false;
  }
}

export function hitTestTopObject(worldPt, objects, zoom = 1) {
  for (let i = objects.length - 1; i >= 0; i -= 1) {
    if (hitTestObject(worldPt, objects[i], zoom)) {
      return objects[i];
    }
  }
  return null;
}

export function boundsIntersect(a, b) {
  return !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY);
}

export function doesObjectIntersectMarquee(obj, marquee) {
  const b = getObjectBounds(obj);
  return boundsIntersect(b, marquee);
}

export function translateObjectPatch(obj, dx, dy) {
  if (!isFiniteNumber(dx) || !isFiniteNumber(dy)) {
    return null;
  }
  const patch = {
    x: obj.x + dx,
    y: obj.y + dy,
  };
  if (obj.type === 'line' || obj.type === 'arrow') {
    patch.x2 = obj.x2 + dx;
    patch.y2 = obj.y2 + dy;
  }
  return patch;
}

export function computeResizedBounds(startBounds, handle, dx, dy, preserveAspect = false) {
  let { minX, minY, maxX, maxY } = startBounds;

  if (handle.includes('w')) minX += dx;
  if (handle.includes('e')) maxX += dx;
  if (handle.includes('n')) minY += dy;
  if (handle.includes('s')) maxY += dy;

  if (maxX - minX < MIN_OBJECT_SIZE) {
    if (handle.includes('w')) minX = maxX - MIN_OBJECT_SIZE;
    else maxX = minX + MIN_OBJECT_SIZE;
  }

  if (maxY - minY < MIN_OBJECT_SIZE) {
    if (handle.includes('n')) minY = maxY - MIN_OBJECT_SIZE;
    else maxY = minY + MIN_OBJECT_SIZE;
  }

  if (preserveAspect && startBounds.width > 0 && startBounds.height > 0) {
    const ratio = startBounds.width / startBounds.height;
    const width = maxX - minX;
    const height = maxY - minY;
    if (width / height > ratio) {
      const targetHeight = width / ratio;
      if (handle.includes('n')) minY = maxY - targetHeight;
      else maxY = minY + targetHeight;
    } else {
      const targetWidth = height * ratio;
      if (handle.includes('w')) minX = maxX - targetWidth;
      else maxX = minX + targetWidth;
    }
  }

  return normalizeBounds({ minX, minY, maxX, maxY });
}

export function resizeObjectPatch(obj, startBounds, nextBounds) {
  const sx = startBounds.width > 0.001 ? nextBounds.width / startBounds.width : 1;
  const sy = startBounds.height > 0.001 ? nextBounds.height / startBounds.height : 1;

  switch (obj.type) {
    case 'rect':
    case 'ellipse':
    case 'diamond':
    case 'sticky':
    case 'image':
    case 'frame': {
      const relX = (obj.x - startBounds.minX) * sx;
      const relY = (obj.y - startBounds.minY) * sy;
      return {
        x: nextBounds.minX + relX,
        y: nextBounds.minY + relY,
        width: Math.max(MIN_OBJECT_SIZE, Math.abs(obj.width) * sx),
        height: Math.max(MIN_OBJECT_SIZE, Math.abs(obj.height) * sy),
      };
    }
    case 'line':
    case 'arrow': {
      return {
        x: nextBounds.minX + (obj.x - startBounds.minX) * sx,
        y: nextBounds.minY + (obj.y - startBounds.minY) * sy,
        x2: nextBounds.minX + (obj.x2 - startBounds.minX) * sx,
        y2: nextBounds.minY + (obj.y2 - startBounds.minY) * sy,
      };
    }
    case 'pen': {
      const points = (obj.points || []).map((pt) => ({
        x: pt.x * sx,
        y: pt.y * sy,
      }));
      return {
        x: nextBounds.minX + (obj.x - startBounds.minX) * sx,
        y: nextBounds.minY + (obj.y - startBounds.minY) * sy,
        points,
      };
    }
    case 'text': {
      const scale = Math.max(0.4, (sx + sy) / 2);
      const nextFontSize = Math.min(96, Math.max(10, Math.round((obj.fontSize || 18) * scale)));
      return {
        x: nextBounds.minX + (obj.x - startBounds.minX) * sx,
        y: nextBounds.minY + (obj.y - startBounds.minY) * sy,
        fontSize: nextFontSize,
      };
    }
    default:
      return null;
  }
}

export function getStickyTextInset() {
  return STICKY_PADDING;
}

export function getCursorForHandle(handle) {
  switch (handle) {
    case 'nw':
    case 'se':
      return 'nwse-resize';
    case 'ne':
    case 'sw':
      return 'nesw-resize';
    case 'n':
    case 's':
      return 'ns-resize';
    case 'e':
    case 'w':
      return 'ew-resize';
    case 'rotate':
      return 'grab';
    case 'start':
    case 'end':
      return 'crosshair';
    case 'quick-create':
      return 'pointer';
    default:
      return null;
  }
}

/**
 * Computes smart alignment snap offsets and guide lines between a moving or resizing
 * bounding box and nearby visible static objects. Snaps left/center/right (X) and
 * top/center/bottom (Y). Pass activeEdgesX / activeEdgesY when resizing so only
 * the dragged edges snap while the opposite anchored edges stay fixed.
 */
export function computeSmartAlignmentGuides(
  movingBounds,
  otherObjects = [],
  { tolerance = 6, excludeIds = null, activeEdgesX = null, activeEdgesY = null } = {},
) {
  if (!movingBounds || !Array.isArray(otherObjects) || otherObjects.length === 0) {
    return { dx: 0, dy: 0, guides: [] };
  }
  const excluded = excludeIds instanceof Set ? excludeIds : new Set(excludeIds || []);
  const allX = [
    { key: 'minX', val: movingBounds.minX },
    { key: 'cx', val: movingBounds.cx },
    { key: 'maxX', val: movingBounds.maxX },
  ];
  const allY = [
    { key: 'minY', val: movingBounds.minY },
    { key: 'cy', val: movingBounds.cy },
    { key: 'maxY', val: movingBounds.maxY },
  ];
  const mX = Array.isArray(activeEdgesX)
    ? allX.filter((edge) => activeEdgesX.includes(edge.key))
    : allX;
  const mY = Array.isArray(activeEdgesY)
    ? allY.filter((edge) => activeEdgesY.includes(edge.key))
    : allY;

  let bestX = null;
  let bestY = null;

  for (const obj of otherObjects) {
    if (!obj || excluded.has(obj.id)) {
      continue;
    }
    const b = getObjectBounds(obj);
    const tX = [b.minX, b.cx, b.maxX];
    const tY = [b.minY, b.cy, b.maxY];

    for (const mp of mX) {
      for (const tx of tX) {
        const delta = tx - mp.val;
        const abs = Math.abs(delta);
        if (abs <= tolerance && (!bestX || abs < bestX.abs)) {
          bestX = {
            abs,
            dx: delta,
            pos: tx,
            minY: Math.min(movingBounds.minY, b.minY),
            maxY: Math.max(movingBounds.maxY, b.maxY),
          };
        }
      }
    }

    for (const mp of mY) {
      for (const ty of tY) {
        const delta = ty - mp.val;
        const abs = Math.abs(delta);
        if (abs <= tolerance && (!bestY || abs < bestY.abs)) {
          bestY = {
            abs,
            dy: delta,
            pos: ty,
            minX: Math.min(movingBounds.minX, b.minX),
            maxX: Math.max(movingBounds.maxX, b.maxX),
          };
        }
      }
    }
  }

  const guides = [];
  if (bestX) {
    guides.push({
      orientation: 'vertical',
      pos: bestX.pos,
      start: bestX.minY - 12,
      end: bestX.maxY + 12,
    });
  }
  if (bestY) {
    guides.push({
      orientation: 'horizontal',
      pos: bestY.pos,
      start: bestY.minX - 12,
      end: bestY.maxX + 12,
    });
  }

  return {
    dx: bestX ? bestX.dx : 0,
    dy: bestY ? bestY.dy : 0,
    guides,
  };
}

/**
 * Computes a subtly cascaded world insertion point when existing board objects
 * already occupy the exact requested center, preventing invisible exact stacking.
 */
export function computeCascadedInsertCenter(
  baseCenter,
  existingObjects = [],
  { stepPx = 36, maxSteps = 6, matchTolerancePx = 12 } = {},
) {
  const bx = Number(baseCenter?.x) || 0;
  const by = Number(baseCenter?.y) || 0;
  if (!Array.isArray(existingObjects) || existingObjects.length === 0) {
    return { x: bx, y: by };
  }

  // Track exact bounding-box centers of top-level frames and single shapes near the target
  const existingCenters = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const obj of existingObjects) {
    if (!obj) continue;
    const b = getObjectBounds(obj);
    if (!b) continue;
    if (obj.type === 'frame') {
      existingCenters.push({ x: b.cx, y: b.cy });
    }
    minX = Math.min(minX, b.minX);
    minY = Math.min(minY, b.minY);
    maxX = Math.max(maxX, b.maxX);
    maxY = Math.max(maxY, b.maxY);
  }
  if (Number.isFinite(minX)) {
    existingCenters.push({ x: (minX + maxX) / 2, y: (minY + maxY) / 2 });
  }

  const isOccupied = (cx, cy) =>
    existingCenters.some(
      (pt) => Math.abs(pt.x - cx) <= matchTolerancePx && Math.abs(pt.y - cy) <= matchTolerancePx,
    );

  for (let step = 0; step < maxSteps; step += 1) {
    const cx = bx + step * stepPx;
    const cy = by + step * stepPx;
    if (!isOccupied(cx, cy)) {
      return { x: cx, y: cy };
    }
  }
  return { x: bx + maxSteps * stepPx, y: by + maxSteps * stepPx };
}


