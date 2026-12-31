import { MIN_ZOOM, MAX_ZOOM } from './viewport.js';
import { clamp } from '../utils/validation.js';
import { getObjectBounds } from '../objects/object-geometry.js';

const ROW_BUCKET_TOLERANCE_PX = 80;
const DEFAULT_TRANSITION_MS = 420;

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/**
 * Returns Frame objects sorted in natural reading order (top-to-bottom rows, left-to-right).
 */
export function getSortedFrames(objects = []) {
  const frames = (Array.isArray(objects) ? objects : []).filter(
    (obj) => obj && obj.type === 'frame',
  );
  return frames.sort((a, b) => {
    const ba = getObjectBounds(a);
    const bb = getObjectBounds(b);
    if (Math.abs(ba.minY - bb.minY) > ROW_BUCKET_TOLERANCE_PX) {
      return ba.minY - bb.minY;
    }
    if (Math.abs(ba.minX - bb.minX) > 1) {
      return ba.minX - bb.minX;
    }
    return String(a.id).localeCompare(String(b.id));
  });
}

/**
 * Computes the camera transform ({ offsetX, offsetY, zoom }) that fits a frame
 * neatly inside the viewport with comfortable presentation padding.
 */
export function computeFrameCamera(frame, viewWidth, viewHeight, padding = 56) {
  const b = getObjectBounds(frame);
  const safeW = Math.max(1, viewWidth - padding * 2);
  const safeH = Math.max(1, viewHeight - padding * 2);
  const frameW = Math.max(40, b.width);
  const frameH = Math.max(40, b.height + 28); // Account for top section header label
  const zoom = clamp(Math.min(safeW / frameW, safeH / frameH), MIN_ZOOM, Math.min(2.5, MAX_ZOOM));
  const centerY = (b.minY - 22 + b.maxY) / 2;
  return {
    zoom,
    offsetX: viewWidth / 2 - b.cx * zoom,
    offsetY: viewHeight / 2 - centerY * zoom,
  };
}

/**
 * Smooth animated Frame-to-Slide presentation controller.
 */
export class PresentationController {
  constructor({ viewport, renderer, getDocStore, onStateChange = () => {} }) {
    this.viewport = viewport;
    this.renderer = renderer;
    this._getDocStore = getDocStore;
    this._onStateChange = onStateChange;

    this._active = false;
    this._frames = [];
    this._index = 0;
    this._animRafId = null;
    this._previousTransform = null;
  }

  isActive() {
    return this._active;
  }

  getState() {
    const current = this._frames[this._index] || null;
    return {
      active: this._active,
      index: this._index,
      total: this._frames.length,
      label: current ? String(current.label || `Slide ${this._index + 1}`) : '',
    };
  }

  start(startFrameId = null) {
    const docStore = this._getDocStore();
    const frames = getSortedFrames(docStore ? docStore.getAllObjects() : []);
    if (frames.length === 0) {
      return { started: false, reason: 'Add at least one Frame (F) to present slides.' };
    }

    this._frames = frames;
    this._previousTransform = this.viewport.getTransform();
    const startIdx = startFrameId
      ? Math.max(0, frames.findIndex((f) => f.id === startFrameId))
      : 0;
    this._index = startIdx;
    this._active = true;
    this._emit();
    this._animateToFrame(this._frames[this._index]);
    return { started: true, total: frames.length, index: this._index };
  }

  stop({ restoreCamera = true } = {}) {
    if (!this._active) {
      return;
    }
    this._active = false;
    this._cancelAnimation();
    if (restoreCamera && this._previousTransform) {
      this._animateToTransform(this._previousTransform, 280);
    }
    this._previousTransform = null;
    this._frames = [];
    this._index = 0;
    this._emit();
  }

  next() {
    if (!this._active || this._frames.length === 0) {
      return false;
    }
    return this.goTo(Math.min(this._frames.length - 1, this._index + 1));
  }

  prev() {
    if (!this._active || this._frames.length === 0) {
      return false;
    }
    return this.goTo(Math.max(0, this._index - 1));
  }

  goTo(nextIndex) {
    if (!this._active || this._frames.length === 0) {
      return false;
    }
    const clamped = clamp(nextIndex, 0, this._frames.length - 1);
    if (clamped === this._index) {
      return false;
    }
    this._index = clamped;
    this._emit();
    this._animateToFrame(this._frames[this._index]);
    return true;
  }

  _emit() {
    this._onStateChange(this.getState());
  }

  _animateToFrame(frame) {
    if (!frame) return;
    const target = computeFrameCamera(frame, this.renderer.width, this.renderer.height, 60);
    this._animateToTransform(target, DEFAULT_TRANSITION_MS);
  }

  _animateToTransform(target, durationMs) {
    this._cancelAnimation();
    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;

    if (prefersReduced || durationMs <= 0) {
      this.viewport.offsetX = target.offsetX;
      this.viewport.offsetY = target.offsetY;
      this.viewport.zoom = target.zoom;
      this.renderer.requestRender();
      return;
    }

    const start = this.viewport.getTransform();
    const startTime = performance.now();

    const step = (now) => {
      const t = clamp((now - startTime) / durationMs, 0, 1);
      const eased = easeInOutCubic(t);
      this.viewport.offsetX = start.offsetX + (target.offsetX - start.offsetX) * eased;
      this.viewport.offsetY = start.offsetY + (target.offsetY - start.offsetY) * eased;
      this.viewport.zoom = start.zoom + (target.zoom - start.zoom) * eased;
      this.renderer.requestRender();

      if (t < 1) {
        this._animRafId = window.requestAnimationFrame(step);
      } else {
        this._animRafId = null;
      }
    };

    this._animRafId = window.requestAnimationFrame(step);
  }

  _cancelAnimation() {
    if (this._animRafId !== null) {
      window.cancelAnimationFrame(this._animRafId);
      this._animRafId = null;
    }
  }

  destroy() {
    this._cancelAnimation();
    this._active = false;
  }
}
