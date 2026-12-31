import {
  renderObject,
  renderSelectionOverlay,
  renderRemoteCursors,
  renderSnapGuides,
} from './object-renderer.js';
import { imageCache } from './image-cache.js';

const GRID_BASE_STEP = 24;
const GRID_MAJOR_MULTIPLIER = 5;

/**
 * High-DPI HTML5 Canvas 2D renderer using dirty-flag requestAnimationFrame scheduling.
 * Document geometry is read strictly from DocStore; ephemeral drag/draft previews live
 * in overlayState so interactions stay smooth without spamming CRDT updates.
 */
export class CanvasRenderer {
  constructor({ canvas, viewport, docStore }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.viewport = viewport;
    this.docStore = docStore;
    this.width = 0;
    this.height = 0;
    this.dpr = 1;
    this._dirty = true;
    this._rafId = null;
    this._destroyed = false;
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

  setOverlay(patch) {
    this._overlay = { ...this._overlay, ...patch };
    this.requestRender();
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
    const width = Math.max(1, Math.floor(rect.width));
    const height = Math.max(1, Math.floor(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.width = width;
    this.height = height;
    this.dpr = dpr;

    this.canvas.width = Math.floor(width * dpr);
    this.canvas.height = Math.floor(height * dpr);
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
        if (this._dirty) {
          this._dirty = false;
          this.render();
        }
      });
    }
  }

  render() {
    const ctx = this.ctx;
    if (!ctx) {
      return;
    }

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    // Light neutral workspace surface
    ctx.fillStyle = '#f6f7f9';
    ctx.fillRect(0, 0, this.width, this.height);

    this._renderDotGrid(ctx);
    this._renderOriginCrosshair(ctx);

    ctx.save();
    ctx.translate(this.viewport.offsetX, this.viewport.offsetY);
    ctx.scale(this.viewport.zoom, this.viewport.zoom);
    this._renderObjectsAndOverlays(ctx);
    ctx.restore();

    ctx.restore();
  }

  _renderDotGrid(ctx) {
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

    ctx.fillStyle = '#d2d8e2';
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

    ctx.fillStyle = '#b4becd';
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

  _renderOriginCrosshair(ctx) {
    const origin = this.viewport.worldToScreen(0, 0);
    if (origin.x < -20 || origin.x > this.width + 20 || origin.y < -20 || origin.y > this.height + 20) {
      return;
    }

    ctx.strokeStyle = 'rgba(37, 99, 235, 0.28)';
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
    const hiddenId = this._overlay.hiddenObjectId;
    const selectedSet = new Set(this._overlay.selectedIds || []);
    const selectedObjects = [];

    for (const obj of objects) {
      if (obj.id !== hiddenId) {
        renderObject(ctx, obj);
      }
      if (selectedSet.has(obj.id)) {
        selectedObjects.push(obj);
      }
    }

    if (this._overlay.showSnapAnchors || this._overlay.activeAnchor) {
      renderSnapGuides(ctx, objects, this._overlay.activeAnchor, this.viewport.zoom);
    }

    if (this._overlay.draftObject) {
      renderObject(ctx, this._overlay.draftObject);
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
    );

    renderRemoteCursors(ctx, this._overlay.remoteCursors, this.viewport.zoom);
  }

  destroy() {
    this._destroyed = true;
    this._unsubImageCache?.();
    this._resizeObserver.disconnect();
    if (this._rafId !== null) {
      window.cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
  }
}
