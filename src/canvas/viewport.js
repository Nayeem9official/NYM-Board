import { clamp, isFiniteNumber } from '../utils/validation.js';

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 5.0;
export const DEFAULT_ZOOM = 1.0;
export const ZOOM_STEP = 1.15;

/**
 * Pure coordinate transformation model separating world space from screen pixels.
 */
export class Viewport {
  constructor({ offsetX = 0, offsetY = 0, zoom = DEFAULT_ZOOM } = {}) {
    this.offsetX = isFiniteNumber(offsetX) ? offsetX : 0;
    this.offsetY = isFiniteNumber(offsetY) ? offsetY : 0;
    this.zoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
  }

  screenToWorld(screenX, screenY) {
    return {
      x: (screenX - this.offsetX) / this.zoom,
      y: (screenY - this.offsetY) / this.zoom,
    };
  }

  worldToScreen(worldX, worldY) {
    return {
      x: worldX * this.zoom + this.offsetX,
      y: worldY * this.zoom + this.offsetY,
    };
  }

  panBy(deltaX, deltaY) {
    if (isFiniteNumber(deltaX)) {
      this.offsetX += deltaX;
    }
    if (isFiniteNumber(deltaY)) {
      this.offsetY += deltaY;
    }
  }

  zoomAt(screenX, screenY, nextZoom) {
    const clampedZoom = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM);
    if (clampedZoom === this.zoom) {
      return false;
    }

    const anchorWorld = this.screenToWorld(screenX, screenY);
    this.zoom = clampedZoom;
    this.offsetX = screenX - anchorWorld.x * this.zoom;
    this.offsetY = screenY - anchorWorld.y * this.zoom;
    return true;
  }

  reset(centerWidth = 0, centerHeight = 0) {
    this.zoom = DEFAULT_ZOOM;
    this.offsetX = centerWidth / 2;
    this.offsetY = centerHeight / 2;
  }

  getVisibleBounds(viewWidth, viewHeight) {
    const topLeft = this.screenToWorld(0, 0);
    const bottomRight = this.screenToWorld(viewWidth, viewHeight);
    return {
      minX: topLeft.x,
      minY: topLeft.y,
      maxX: bottomRight.x,
      maxY: bottomRight.y,
      width: bottomRight.x - topLeft.x,
      height: bottomRight.y - topLeft.y,
    };
  }

  getTransform() {
    return {
      offsetX: this.offsetX,
      offsetY: this.offsetY,
      zoom: this.zoom,
    };
  }
}
