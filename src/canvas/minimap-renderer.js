import { getObjectBounds } from '../objects/object-geometry.js';
import { getCanvasThemeColors, mapColorForTheme, normalizeTheme } from './theme-palette.js';

/**
 * Pure coordinate transform helper for mapping world bounds and viewport
 * into a compact minimap canvas (100% unit-testable without DOM).
 */
export function computeMinimapTransform(objects, viewBounds, mapWidth, mapHeight, padding = 10) {
  let minX = viewBounds ? viewBounds.minX : -400;
  let minY = viewBounds ? viewBounds.minY : -300;
  let maxX = viewBounds ? viewBounds.maxX : 400;
  let maxY = viewBounds ? viewBounds.maxY : 300;

  if (Array.isArray(objects)) {
    for (const obj of objects) {
      if (!obj) continue;
      const b = getObjectBounds(obj);
      if (b.minX < minX) minX = b.minX;
      if (b.minY < minY) minY = b.minY;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.maxY > maxY) maxY = b.maxY;
    }
  }

  const worldW = Math.max(100, maxX - minX);
  const worldH = Math.max(100, maxY - minY);
  const innerW = Math.max(1, mapWidth - padding * 2);
  const innerH = Math.max(1, mapHeight - padding * 2);
  const scale = Math.min(innerW / worldW, innerH / worldH);

  const offsetX = padding + (innerW - worldW * scale) / 2 - minX * scale;
  const offsetY = padding + (innerH - worldH * scale) / 2 - minY * scale;

  return {
    scale,
    offsetX,
    offsetY,
    worldToMap(wx, wy) {
      return { x: wx * scale + offsetX, y: wy * scale + offsetY };
    },
    mapToWorld(mx, my) {
      return { x: (mx - offsetX) / scale, y: (my - offsetY) / scale };
    },
  };
}

/**
 * Lightweight click-and-drag Minimap canvas for rapid navigation on large boards.
 * Uses zero inline styles and minimal CPU overhead.
 */
export class MinimapRenderer {
  constructor({ canvas, viewport, docStore, getStageSize, theme = 'light', onNavigate = () => {} }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.viewport = viewport;
    this.docStore = docStore;
    this._getStageSize = getStageSize;
    this._theme = normalizeTheme(theme);
    this._onNavigate = onNavigate;
    this._dragging = false;
    this._lastTransform = null;

    this._onPointerDown = (event) => {
      event.stopPropagation();
      this._dragging = true;
      try {
        this.canvas.setPointerCapture(event.pointerId);
      } catch {
        // Ignore synthetic events.
      }
      this._jumpToEvent(event);
    };
    this._onPointerMove = (event) => {
      if (!this._dragging) return;
      event.stopPropagation();
      this._jumpToEvent(event);
    };
    this._onPointerUp = (event) => {
      this._dragging = false;
      try {
        if (this.canvas.hasPointerCapture(event.pointerId)) {
          this.canvas.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore synthetic events.
      }
    };

    this.canvas.addEventListener('pointerdown', this._onPointerDown);
    this.canvas.addEventListener('pointermove', this._onPointerMove);
    this.canvas.addEventListener('pointerup', this._onPointerUp);
    this.canvas.addEventListener('pointercancel', this._onPointerUp);
  }

  setDocStore(nextDocStore) {
    this.docStore = nextDocStore;
    this.render();
  }

  setTheme(nextTheme) {
    const normalized = normalizeTheme(nextTheme);
    if (normalized === this._theme) {
      return;
    }
    this._theme = normalized;
    this.render();
  }

  _jumpToEvent(event) {
    if (!this._lastTransform) {
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    const mx = event.clientX - rect.left;
    const my = event.clientY - rect.top;
    const targetWorld = this._lastTransform.mapToWorld(mx, my);
    const { width, height } = this._getStageSize();
    this.viewport.offsetX = width / 2 - targetWorld.x * this.viewport.zoom;
    this.viewport.offsetY = height / 2 - targetWorld.y * this.viewport.zoom;
    this._onNavigate();
  }

  render() {
    if (!this.ctx || !this.canvas || this.canvas.offsetParent === null) {
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    const width = Math.max(1, Math.floor(rect.width));
    const height = Math.max(1, Math.floor(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    if (this.canvas.width !== Math.floor(width * dpr) || this.canvas.height !== Math.floor(height * dpr)) {
      this.canvas.width = Math.floor(width * dpr);
      this.canvas.height = Math.floor(height * dpr);
    }

    const stage = this._getStageSize();
    const viewBounds = this.viewport.getVisibleBounds(stage.width, stage.height);
    const objects = this.docStore.getAllObjects();
    const tf = computeMinimapTransform(objects, viewBounds, width, height, 8);
    this._lastTransform = tf;

    const palette = getCanvasThemeColors(this._theme);
    const ctx = this.ctx;
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    ctx.fillStyle = palette.minimapBg;
    ctx.fillRect(0, 0, width, height);

    // Draw scaled object thumbnails (frames behind content to match main canvas)
    const orderedObjects = [
      ...objects.filter((obj) => obj && obj.type === 'frame'),
      ...objects.filter((obj) => obj && obj.type !== 'frame'),
    ];
    for (const obj of orderedObjects) {
      const b = getObjectBounds(obj);
      const p1 = tf.worldToMap(b.minX, b.minY);
      const w = Math.max(2, b.width * tf.scale);
      const h = Math.max(2, b.height * tf.scale);
      if (obj.type === 'frame') {
        ctx.strokeStyle = palette.minimapFrameStroke;
        ctx.lineWidth = 1;
        ctx.strokeRect(p1.x, p1.y, w, h);
      } else if (obj.type === 'sticky') {
        ctx.fillStyle =
          obj.fillColor && obj.fillColor !== 'transparent'
            ? mapColorForTheme(obj.fillColor, this._theme, 'stickyFill')
            : palette.defaultStickyFill;
        ctx.fillRect(p1.x, p1.y, w, h);
      } else {
        ctx.fillStyle =
          obj.strokeColor && obj.strokeColor !== 'transparent'
            ? mapColorForTheme(obj.strokeColor, this._theme, 'stroke')
            : palette.minimapFallbackFill;
        ctx.globalAlpha = 0.65;
        ctx.fillRect(p1.x, p1.y, w, h);
        ctx.globalAlpha = 1;
      }
    }

    // Active viewport rectangle
    const vp1 = tf.worldToMap(viewBounds.minX, viewBounds.minY);
    const vpW = Math.max(6, (viewBounds.maxX - viewBounds.minX) * tf.scale);
    const vpH = Math.max(6, (viewBounds.maxY - viewBounds.minY) * tf.scale);
    ctx.fillStyle = palette.minimapViewportFill;
    ctx.strokeStyle = palette.minimapViewportStroke;
    ctx.lineWidth = 1.25;
    ctx.fillRect(vp1.x, vp1.y, vpW, vpH);
    ctx.strokeRect(vp1.x, vp1.y, vpW, vpH);

    ctx.restore();
  }

  destroy() {
    this.canvas.removeEventListener('pointerdown', this._onPointerDown);
    this.canvas.removeEventListener('pointermove', this._onPointerMove);
    this.canvas.removeEventListener('pointerup', this._onPointerUp);
    this.canvas.removeEventListener('pointercancel', this._onPointerUp);
  }
}
