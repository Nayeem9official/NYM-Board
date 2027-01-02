import {
  renderObject,
  renderSelectionOverlay,
  renderRemoteCursors,
  renderSnapGuides,
  renderAlignmentGuides,
  renderQuickCreateHandles,
  renderLaserTrails,
} from './object-renderer.js';
import { getObjectBounds } from '../objects/object-geometry.js';
import { imageCache } from './image-cache.js';
import { getCanvasThemeColors, normalizeTheme } from './theme-palette.js';

const GRID_BASE_STEP = 24;
const GRID_MAJOR_MULTIPLIER = 5;
const CULL_BASE_PADDING_PX = 28;

export function boundsIntersect(a, b) {
  if (!a || !b) {
    return false;
  }
  return a.maxX >= b.minX && a.minX <= b.maxX && a.maxY >= b.minY && a.minY <= b.maxY;
}

export function expandBounds(bounds, padding) {
  const pad = Math.max(0, Number(padding) || 0);
  return {
    minX: bounds.minX - pad,
    minY: bounds.minY - pad,
    maxX: bounds.maxX + pad,
    maxY: bounds.maxY + pad,
  };
}

/**
 * Computes extra visual bleed padding around an object's geometric bounds so
 * thick strokes, sticky drop shadows, arrowheads, and frame headers never clip during culling.
 */
export function getObjectCullPadding(obj, basePadding = 0) {
  let pad = Math.max(0, Number(basePadding) || 0);
  if (!obj) {
    return pad;
  }
  const strokeHalf = Math.max(0, Number(obj.strokeWidth) || 0) / 2;
  pad = Math.max(pad, strokeHalf + 4);
  if (obj.type === 'arrow') {
    const headLen = 10 + (Number(obj.strokeWidth) || 2) * 2.5;
    pad = Math.max(pad, headLen + strokeHalf + 4);
  } else if (obj.type === 'sticky') {
    // Sticky notes draw shadowBlur: 12, shadowOffsetY: 4
    pad = Math.max(pad, 20);
  } else if (obj.type === 'frame') {
    // Frames render label tab above minY
    pad = Math.max(pad, 34);
  }
  return pad;
}

/**
 * Filters board objects to only those whose world bounding box intersects the active viewport.
 */
export function cullObjectsToBounds(objects, viewBounds, padding = 0) {
  if (!Array.isArray(objects) || objects.length === 0 || !viewBounds) {
    return [];
  }
  const visible = [];
  for (const obj of objects) {
    if (!obj) {
      continue;
    }
    const worldBounds = getObjectBounds(obj);
    const objPad = getObjectCullPadding(obj, padding);
    const padded = objPad > 0 ? expandBounds(worldBounds, objPad) : worldBounds;
    if (boundsIntersect(padded, viewBounds)) {
      visible.push(obj);
    }
  }
  return visible;
}

/**
 * High-DPI HTML5 Canvas 2D renderer using dirty-flag requestAnimationFrame scheduling,
 * bounding-box viewport culling, and an isolated overlay canvas layer for remote cursors.
 * Moving remote cursors only redraws the lightweight overlay layer—never the full board.
 */
export class CanvasRenderer {
  constructor({ canvas, overlayCanvas = null, viewport, docStore, theme = 'light', onRender = null }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.overlayCanvas = overlayCanvas;
    this.overlayCtx = overlayCanvas ? overlayCanvas.getContext('2d') : null;
    this.viewport = viewport;
    this.docStore = docStore;
    this._theme = normalizeTheme(theme);
    this._onRender = typeof onRender === 'function' ? onRender : null;
    this.width = 0;
    this.height = 0;
    this.dpr = 1;
    this.scaleX = 1;
    this.scaleY = 1;
    this._dirty = true;
    this._cursorDirty = false;
    this._rafId = null;
    this._cursorRafId = null;
    this._destroyed = false;
    this._lastViewportKey = '';
    this._laserTrails = new Map();
    this._overlay = {
      draftObject: null,
      previewOverrides: null,
      hiddenObjectId: null,
      selectedIds: [],
      hoveredObject: null,
      marquee: null,
      eraserMode: false,
      remoteCursors: [],
      showSnapAnchors: false,
      activeAnchor: null,
      alignmentGuides: [],
      quickCreateHovered: null,
      isDragging: false,
      isFollowing: false,
      showQuickCreate: true,
    };
    this.lastRenderStats = {
      totalObjects: 0,
      renderedObjects: 0,
      culledObjects: 0,
      boardRenderCount: 0,
      cursorRenderCount: 0,
    };

    this._unsubImageCache = imageCache.onReady(() => this.requestRender());
    this._resizeObserver = new ResizeObserver(() => this.resize());
    this._resizeObserver.observe(this.canvas.parentElement || this.canvas);

    this.resize();
    this.viewport.reset(this.width, this.height);
    this.requestRender();
  }

  setDocStore(nextDocStore) {
    this.docStore = nextDocStore;
    this.requestRender();
  }

  setTheme(nextTheme) {
    const normalized = normalizeTheme(nextTheme);
    if (normalized === this._theme) {
      return;
    }
    this._theme = normalized;
    this.requestRender();
    if (this.overlayCtx) {
      this.requestCursorRender();
    }
  }

  setOverlay(patch) {
    const keys = Object.keys(patch || {});
    this._overlay = { ...this._overlay, ...patch };
    const overlayOnlyKeys = new Set([
      'remoteCursors',
      'alignmentGuides',
      'quickCreateHovered',
      'isDragging',
      'isFollowing',
    ]);
    const isOverlayOnly = keys.length > 0 && keys.every((k) => overlayOnlyKeys.has(k));
    if (isOverlayOnly && this.overlayCtx) {
      this.requestCursorRender();
      return;
    }
    this.requestRender();
    if (this.overlayCtx) {
      this.requestCursorRender();
    }
  }

  getVisibleObjects(objects = null) {
    const list = Array.isArray(objects) ? objects : this.getRenderedObjects();
    const viewBounds = this.viewport.getVisibleBounds(this.width, this.height);
    const cullPadding = Math.max(24, CULL_BASE_PADDING_PX / Math.max(0.1, this.viewport.zoom));
    return cullObjectsToBounds(list, viewBounds, cullPadding);
  }

  getRenderedObjects() {
    const overrides = this._overlay.previewOverrides;
    const base = this.docStore.getAllObjects();
    if (!overrides || overrides.size === 0) {
      return base;
    }
    return base.map((obj) => overrides.get(obj.id) || obj);
  }

  resize() {
    const rect = (this.canvas.parentElement || this.canvas).getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width));
    const height = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const pixelWidth = Math.max(1, Math.round(width * dpr));
    const pixelHeight = Math.max(1, Math.round(height * dpr));

    this.width = width;
    this.height = height;
    this.dpr = dpr;
    this.scaleX = pixelWidth / width;
    this.scaleY = pixelHeight / height;

    this.canvas.width = pixelWidth;
    this.canvas.height = pixelHeight;
    if (this.overlayCanvas) {
      this.overlayCanvas.width = pixelWidth;
      this.overlayCanvas.height = pixelHeight;
    }
    this.requestRender();
  }

  requestRender() {
    if (this._destroyed) {
      return;
    }
    this._dirty = true;
    if (this._rafId === null) {
      this._rafId = window.requestAnimationFrame(() => {
        this._rafId = null;
        if (this._destroyed) {
          return;
        }
        if (this._dirty) {
          this._dirty = false;
          this.render();
        }
      });
    }
  }

  requestCursorRender() {
    if (this._destroyed) {
      return;
    }
    if (!this.overlayCtx) {
      this.requestRender();
      return;
    }
    this._cursorDirty = true;
    if (this._cursorRafId === null) {
      this._cursorRafId = window.requestAnimationFrame(() => {
        this._cursorRafId = null;
        if (this._destroyed) {
          return;
        }
        if (this._cursorDirty) {
          this._cursorDirty = false;
          this.renderCursors();
        }
      });
    }
  }

  pushLaserPoint(peerId, worldPoint, color = '#ef4444') {
    if (!peerId || !worldPoint || !Number.isFinite(worldPoint.x) || !Number.isFinite(worldPoint.y)) {
      return;
    }
    const now = performance.now();
    let entry = this._laserTrails.get(peerId);
    if (!entry) {
      entry = { color, points: [] };
      this._laserTrails.set(peerId, entry);
    }
    entry.color = color || '#ef4444';
    const last = entry.points[entry.points.length - 1];
    if (last && Math.hypot(worldPoint.x - last.x, worldPoint.y - last.y) < 1.2 && now - last.t < 24) {
      last.t = now;
    } else {
      entry.points.push({ x: worldPoint.x, y: worldPoint.y, t: now });
      if (entry.points.length > 64) {
        entry.points.shift();
      }
    }
    this.requestCursorRender();
  }

  clearLaserTrails() {
    this._laserTrails.clear();
    this.requestCursorRender();
  }

  render() {
    const ctx = this.ctx;
    if (!ctx) {
      return;
    }
    const palette = getCanvasThemeColors(this._theme);

    ctx.save();
    ctx.setTransform(this.scaleX, 0, 0, this.scaleY, 0, 0);

    // Workspace canvas surface
    ctx.fillStyle = palette.background;
    ctx.fillRect(0, 0, this.width, this.height);

    this._renderDotGrid(ctx, palette);
    this._renderOriginCrosshair(ctx, palette);

    ctx.save();
    ctx.translate(this.viewport.offsetX, this.viewport.offsetY);
    ctx.scale(this.viewport.zoom, this.viewport.zoom);
    this._renderObjectsAndOverlays(ctx);
    ctx.restore();

    ctx.restore();
    this.lastRenderStats.boardRenderCount += 1;

    // Keep the isolated cursor layer synced whenever viewport pan/zoom/size changes
    if (this.overlayCtx) {
      const vpKey = `${this.viewport.offsetX}:${this.viewport.offsetY}:${this.viewport.zoom}:${this.width}x${this.height}`;
      if (vpKey !== this._lastViewportKey) {
        this._lastViewportKey = vpKey;
        this.renderCursors();
      }
    }

    if (this._onRender) {
      this._onRender();
    }
  }

  renderCursors() {
    const octx = this.overlayCtx;
    if (!octx) {
      return;
    }
    octx.save();
    octx.setTransform(this.scaleX, 0, 0, this.scaleY, 0, 0);
    octx.clearRect(0, 0, this.width, this.height);

    const cursors = this._overlay.remoteCursors;
    const hasCursors = Array.isArray(cursors) && cursors.length > 0;
    const hasTrails = this._laserTrails.size > 0;
    const isReadOnly = Boolean(this.docStore?.isReadOnly?.());
    const isFollowing = Boolean(this._overlay.isFollowing);
    const guides = isFollowing || isReadOnly ? [] : this._overlay.alignmentGuides;
    const hasGuides = Array.isArray(guides) && guides.length > 0;
    const selectedIds = this._overlay.selectedIds || [];
    const showQuickCreate = Boolean(
      !isReadOnly &&
      !isFollowing &&
      this._overlay.showQuickCreate &&
      !this._overlay.isDragging &&
      !this._overlay.draftObject &&
      !this._overlay.marquee &&
      selectedIds.length === 1,
    );
    const selectedObjects = showQuickCreate
      ? [this.docStore.getObject(selectedIds[0])].filter(Boolean)
      : [];
    const hasQuickCreate = selectedObjects.length === 1;
    let trailsStillActive = false;

    if (hasCursors || hasTrails || hasGuides || hasQuickCreate) {
      octx.translate(this.viewport.offsetX, this.viewport.offsetY);
      octx.scale(this.viewport.zoom, this.viewport.zoom);
      if (hasGuides) {
        renderAlignmentGuides(octx, guides, this.viewport.zoom, this._theme);
      }
      if (hasQuickCreate) {
        renderQuickCreateHandles(octx, selectedObjects, {
          hoveredDirection: this._overlay.quickCreateHovered,
          isDragging: this._overlay.isDragging,
          zoom: this.viewport.zoom,
          theme: this._theme,
        });
      }
      if (hasCursors) {
        renderRemoteCursors(octx, cursors, this.viewport.zoom, this._theme);
      }
      if (hasTrails) {
        trailsStillActive = renderLaserTrails(octx, this._laserTrails, performance.now(), this.viewport.zoom);
      }
    }

    octx.restore();
    this.lastRenderStats.cursorRenderCount += 1;

    if (trailsStillActive && !this._destroyed) {
      this.requestCursorRender();
    }
  }

  _renderDotGrid(ctx, palette = getCanvasThemeColors(this._theme)) {
    const { zoom } = this.viewport;
    let worldStep = GRID_BASE_STEP;
    while (worldStep * zoom < 14) {
      worldStep *= GRID_MAJOR_MULTIPLIER;
    }

    const bounds = this.viewport.getVisibleBounds(this.width, this.height);
    const startX = Math.floor(bounds.minX / worldStep) * worldStep;
    const endX = Math.ceil(bounds.maxX / worldStep) * worldStep;
    const startY = Math.floor(bounds.minY / worldStep) * worldStep;
    const endY = Math.ceil(bounds.maxY / worldStep) * worldStep;

    const majorStep = worldStep * GRID_MAJOR_MULTIPLIER;
    const minorRadius = zoom < 0.5 ? 0.9 : 1.1;
    const majorRadius = 1.5;

    ctx.fillStyle = palette.gridMinor;
    ctx.beginPath();
    for (let x = startX; x <= endX; x += worldStep) {
      if (Math.abs(x % majorStep) < 0.001) {
        continue;
      }
      for (let y = startY; y <= endY; y += worldStep) {
        if (Math.abs(y % majorStep) < 0.001) {
          continue;
        }
        const screen = this.viewport.worldToScreen(x, y);
        ctx.moveTo(screen.x + minorRadius, screen.y);
        ctx.arc(screen.x, screen.y, minorRadius, 0, Math.PI * 2);
      }
    }
    ctx.fill();

    ctx.fillStyle = palette.gridMajor;
    ctx.beginPath();
    for (let x = startX; x <= endX; x += worldStep) {
      for (let y = startY; y <= endY; y += worldStep) {
        const isMajorX = Math.abs(x % majorStep) < 0.001;
        const isMajorY = Math.abs(y % majorStep) < 0.001;
        if (!isMajorX && !isMajorY) {
          continue;
        }
        const screen = this.viewport.worldToScreen(x, y);
        ctx.moveTo(screen.x + majorRadius, screen.y);
        ctx.arc(screen.x, screen.y, majorRadius, 0, Math.PI * 2);
      }
    }
    ctx.fill();
  }

  _renderOriginCrosshair(ctx, palette = getCanvasThemeColors(this._theme)) {
    const origin = this.viewport.worldToScreen(0, 0);
    if (origin.x < -20 || origin.x > this.width + 20 || origin.y < -20 || origin.y > this.height + 20) {
      return;
    }

    ctx.strokeStyle = palette.originCrosshair;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(origin.x - 10, origin.y);
    ctx.lineTo(origin.x + 10, origin.y);
    ctx.moveTo(origin.x, origin.y - 10);
    ctx.lineTo(origin.x, origin.y + 10);
    ctx.stroke();
  }

  _renderObjectsAndOverlays(ctx) {
    const objects = this.getRenderedObjects();
    const viewBounds = this.viewport.getVisibleBounds(this.width, this.height);
    const cullPadding = Math.max(24, CULL_BASE_PADDING_PX / Math.max(0.1, this.viewport.zoom));
    const visibleObjects = cullObjectsToBounds(objects, viewBounds, cullPadding);

    const hiddenId = this._overlay.hiddenObjectId;
    const selectedSet = new Set(this._overlay.selectedIds || []);
    const selectedObjects = [];
    let renderedCount = 0;

    // Render Frames/Sections first so contained content sits cleanly on top
    for (const obj of visibleObjects) {
      if (obj.type === 'frame' && obj.id !== hiddenId) {
        renderObject(ctx, obj, { theme: this._theme });
        renderedCount += 1;
      }
    }
    for (const obj of visibleObjects) {
      if (obj.type !== 'frame' && obj.id !== hiddenId) {
        renderObject(ctx, obj, { theme: this._theme });
        renderedCount += 1;
      }
    }

    if (selectedSet.size > 0) {
      for (const obj of objects) {
        if (selectedSet.has(obj.id)) {
          selectedObjects.push(obj);
        }
      }
    }

    this.lastRenderStats.totalObjects = objects.length;
    this.lastRenderStats.renderedObjects = renderedCount;
    this.lastRenderStats.culledObjects = Math.max(0, objects.length - visibleObjects.length);

    if (this._overlay.showSnapAnchors || this._overlay.activeAnchor) {
      renderSnapGuides(ctx, visibleObjects, this._overlay.activeAnchor, this.viewport.zoom, this._theme);
    }

    if (!this.overlayCtx && this._overlay.alignmentGuides?.length) {
      renderAlignmentGuides(ctx, this._overlay.alignmentGuides, this.viewport.zoom, this._theme);
    }

    if (this._overlay.draftObject) {
      renderObject(ctx, this._overlay.draftObject, { theme: this._theme });
    }

    renderSelectionOverlay(
      ctx,
      {
        selectedObjects,
        hoveredObject: this._overlay.hoveredObject,
        marquee: this._overlay.marquee,
        eraserMode: this._overlay.eraserMode,
      },
      this.viewport.zoom,
      this._theme,
    );

    if (!this.overlayCtx) {
      if (
        !this.docStore?.isReadOnly?.() &&
        !this._overlay.isFollowing &&
        this._overlay.showQuickCreate &&
        !this._overlay.isDragging &&
        !this._overlay.draftObject &&
        !this._overlay.marquee &&
        selectedObjects.length === 1
      ) {
        renderQuickCreateHandles(ctx, selectedObjects, {
          hoveredDirection: this._overlay.quickCreateHovered,
          isDragging: this._overlay.isDragging,
          zoom: this.viewport.zoom,
          theme: this._theme,
        });
      }
      renderRemoteCursors(ctx, this._overlay.remoteCursors, this.viewport.zoom, this._theme);
      this.lastRenderStats.cursorRenderCount += 1;
    }
  }

  destroy() {
    this._destroyed = true;
    this._dirty = false;
    this._cursorDirty = false;
    this._laserTrails.clear();
    this._unsubImageCache?.();
    this._resizeObserver.disconnect();
    if (this._rafId !== null) {
      window.cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    if (this._cursorRafId !== null) {
      window.cancelAnimationFrame(this._cursorRafId);
      this._cursorRafId = null;
    }
  }
}
