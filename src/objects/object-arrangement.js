import {
  getObjectBounds,
  getSelectionBounds,
  translateObjectPatch,
  getConnectedArrowUpdates,
} from './object-geometry.js';

export const ALIGNMENTS = Object.freeze({
  LEFT: 'left',
  CENTER: 'center',
  RIGHT: 'right',
  TOP: 'top',
  MIDDLE: 'middle',
  BOTTOM: 'bottom',
});

export const DISTRIBUTIONS = Object.freeze({
  HORIZONTAL: 'horizontal',
  VERTICAL: 'vertical',
});

const ALIGNMENT_SET = new Set(Object.values(ALIGNMENTS));
const DISTRIBUTION_SET = new Set(Object.values(DISTRIBUTIONS));

function resolveUnlockedSelection(selectedIds, allObjects) {
  if (!Array.isArray(selectedIds) || !Array.isArray(allObjects)) {
    return { movable: [], lockedCount: 0 };
  }
  const byId = new Map();
  for (const obj of allObjects) {
    if (obj?.id) {
      byId.set(obj.id, obj);
    }
  }
  const seen = new Set();
  const movable = [];
  let lockedCount = 0;

  for (const id of selectedIds) {
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const obj = byId.get(id);
    if (!obj) {
      continue;
    }
    if (obj.locked) {
      lockedCount += 1;
      continue;
    }
    movable.push(obj);
  }
  return { movable, lockedCount };
}

function finalizeBatchPatches(movable, deltasById, allObjects) {
  const previewMap = new Map();
  const entries = [];

  for (const obj of movable) {
    const delta = deltasById.get(obj.id);
    if (!delta) {
      continue;
    }
    const { dx, dy } = delta;
    if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) {
      continue;
    }
    const patch = translateObjectPatch(obj, dx, dy);
    if (!patch) {
      continue;
    }
    if ((obj.type === 'line' || obj.type === 'arrow') && (obj.startAnchor || obj.endAnchor)) {
      patch.startAnchor = null;
      patch.endAnchor = null;
    }
    previewMap.set(obj.id, { ...obj, ...patch });
    entries.push({ id: obj.id, patch });
  }

  if (entries.length === 0) {
    return { patches: [], movedCount: 0 };
  }

  const arrowUpdates = getConnectedArrowUpdates(previewMap, allObjects);
  const byId = new Map(allObjects.map((o) => [o.id, o]));
  for (const update of arrowUpdates) {
    const arrowObj = byId.get(update.id);
    if (arrowObj && !arrowObj.locked) {
      entries.push(update);
    }
  }

  return {
    patches: entries,
    movedCount: previewMap.size,
  };
}

/**
 * Computes CRDT update patches to align 2+ unlocked selected objects relative to
 * their collective bounding box, plus updates for any attached unlocked connectors.
 */
export function computeAlignPatches(selectedIds, allObjects, alignment) {
  if (!ALIGNMENT_SET.has(alignment)) {
    return { patches: [], movedCount: 0, lockedCount: 0 };
  }
  const { movable, lockedCount } = resolveUnlockedSelection(selectedIds, allObjects);
  if (movable.length < 2) {
    return { patches: [], movedCount: 0, lockedCount };
  }

  const selectionBounds = getSelectionBounds(movable);
  if (!selectionBounds) {
    return { patches: [], movedCount: 0, lockedCount };
  }

  const deltasById = new Map();
  for (const obj of movable) {
    const b = getObjectBounds(obj);
    let dx = 0;
    let dy = 0;

    switch (alignment) {
      case ALIGNMENTS.LEFT:
        dx = selectionBounds.minX - b.minX;
        break;
      case ALIGNMENTS.CENTER:
        dx = selectionBounds.cx - b.cx;
        break;
      case ALIGNMENTS.RIGHT:
        dx = selectionBounds.maxX - b.maxX;
        break;
      case ALIGNMENTS.TOP:
        dy = selectionBounds.minY - b.minY;
        break;
      case ALIGNMENTS.MIDDLE:
        dy = selectionBounds.cy - b.cy;
        break;
      case ALIGNMENTS.BOTTOM:
        dy = selectionBounds.maxY - b.maxY;
        break;
      default:
        break;
    }

    deltasById.set(obj.id, { dx, dy });
  }

  const result = finalizeBatchPatches(movable, deltasById, allObjects);
  return { ...result, lockedCount };
}

/**
 * Computes CRDT update patches to distribute 3+ unlocked selected objects evenly
 * horizontally or vertically while preserving outer anchor objects.
 */
export function computeDistributePatches(selectedIds, allObjects, axis) {
  if (!DISTRIBUTION_SET.has(axis)) {
    return { patches: [], movedCount: 0, lockedCount: 0 };
  }
  const { movable, lockedCount } = resolveUnlockedSelection(selectedIds, allObjects);
  if (movable.length < 3) {
    return { patches: [], movedCount: 0, lockedCount };
  }

  const items = movable.map((obj, index) => ({
    obj,
    index,
    bounds: getObjectBounds(obj),
  }));

  if (axis === DISTRIBUTIONS.HORIZONTAL) {
    items.sort((a, b) => {
      const cDiff = a.bounds.cx - b.bounds.cx;
      if (Math.abs(cDiff) > 0.01) return cDiff;
      const mDiff = a.bounds.minX - b.bounds.minX;
      if (Math.abs(mDiff) > 0.01) return mDiff;
      return a.index - b.index;
    });
  } else {
    items.sort((a, b) => {
      const cDiff = a.bounds.cy - b.bounds.cy;
      if (Math.abs(cDiff) > 0.01) return cDiff;
      const mDiff = a.bounds.minY - b.bounds.minY;
      if (Math.abs(mDiff) > 0.01) return mDiff;
      return a.index - b.index;
    });
  }

  const first = items[0];
  const last = items[items.length - 1];
  const deltasById = new Map();

  if (axis === DISTRIBUTIONS.HORIZONTAL) {
    const outerSpan = last.bounds.maxX - first.bounds.minX;
    const totalWidths = items.reduce((sum, item) => sum + item.bounds.width, 0);
    if (last.bounds.maxX > first.bounds.maxX + 0.01) {
      const gap = (outerSpan - totalWidths) / (items.length - 1);
      let cursorX = first.bounds.maxX + gap;
      for (let i = 1; i < items.length - 1; i += 1) {
        const item = items[i];
        deltasById.set(item.obj.id, { dx: cursorX - item.bounds.minX, dy: 0 });
        cursorX += item.bounds.width + gap;
      }
    } else {
      const step = (last.bounds.cx - first.bounds.cx) / (items.length - 1);
      for (let i = 1; i < items.length - 1; i += 1) {
        const item = items[i];
        const targetCx = first.bounds.cx + step * i;
        deltasById.set(item.obj.id, { dx: targetCx - item.bounds.cx, dy: 0 });
      }
    }
  } else {
    const outerSpan = last.bounds.maxY - first.bounds.minY;
    const totalHeights = items.reduce((sum, item) => sum + item.bounds.height, 0);
    if (last.bounds.maxY > first.bounds.maxY + 0.01) {
      const gap = (outerSpan - totalHeights) / (items.length - 1);
      let cursorY = first.bounds.maxY + gap;
      for (let i = 1; i < items.length - 1; i += 1) {
        const item = items[i];
        deltasById.set(item.obj.id, { dx: 0, dy: cursorY - item.bounds.minY });
        cursorY += item.bounds.height + gap;
      }
    } else {
      const step = (last.bounds.cy - first.bounds.cy) / (items.length - 1);
      for (let i = 1; i < items.length - 1; i += 1) {
        const item = items[i];
        const targetCy = first.bounds.cy + step * i;
        deltasById.set(item.obj.id, { dx: 0, dy: targetCy - item.bounds.cy });
      }
    }
  }

  const result = finalizeBatchPatches(movable, deltasById, allObjects);
  return { ...result, lockedCount };
}
