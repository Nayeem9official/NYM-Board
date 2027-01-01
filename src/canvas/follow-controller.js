import { clamp, isFiniteNumber } from '../utils/validation.js';
import { MAX_ZOOM, MIN_ZOOM } from './viewport.js';

export const DEFAULT_FOLLOW_LERP = 0.2;
const CONVERGE_PX = 0.35;
const CONVERGE_ZOOM = 0.002;

/**
 * Converts a local Viewport transform + stage size into a screen-independent
 * world-center descriptor ({ x, y, zoom }) so peers with different screen sizes
 * frame the exact same region of the board.
 */
export function viewportToWorldCenter(viewport, viewWidth, viewHeight) {
  const width = Math.max(1, Number(viewWidth) || 1);
  const height = Math.max(1, Number(viewHeight) || 1);
  const center = viewport.screenToWorld(width / 2, height / 2);
  return {
    x: center.x,
    y: center.y,
    zoom: clamp(viewport.zoom, MIN_ZOOM, MAX_ZOOM),
  };
}

/**
 * Converts a remote world-center descriptor ({ x, y, zoom }) back into a local
 * Viewport transform ({ offsetX, offsetY, zoom }) centered on the local stage.
 */
export function worldCenterToViewportOffset(target, viewWidth, viewHeight) {
  const width = Math.max(1, Number(viewWidth) || 1);
  const height = Math.max(1, Number(viewHeight) || 1);
  const zoom = clamp(target.zoom, MIN_ZOOM, MAX_ZOOM);
  return {
    offsetX: width / 2 - target.x * zoom,
    offsetY: height / 2 - target.y * zoom,
    zoom,
  };
}

/**
 * Manages live Follow-User & host Spotlight smooth camera interpolation.
 * Keeps camera writes isolated from user-initiated pan/zoom callbacks so
 * manual interaction always cleanly disengages follow mode without echo loops.
 */
export class FollowController {
  constructor({
    viewport,
    getStageSize,
    onApplyViewport = () => {},
    onStateChange = () => {},
    lerpFactor = DEFAULT_FOLLOW_LERP,
    requestFrame = null,
    cancelFrame = null,
  }) {
    this.viewport = viewport;
    this.getStageSize = getStageSize;
    this.onApplyViewport = onApplyViewport;
    this.onStateChange = onStateChange;
    this.lerpFactor = clamp(lerpFactor, 0.05, 1);

    this._requestFrame =
      requestFrame ||
      ((cb) =>
        typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
          ? window.requestAnimationFrame(cb)
          : setTimeout(cb, 16));
    this._cancelFrame =
      cancelFrame ||
      ((id) => {
        if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(id);
        } else {
          clearTimeout(id);
        }
      });

    this._followingPeerId = null;
    this._followingPeerName = '';
    this._targetViewport = null;
    this._dismissedSpotlightPeerId = null;
    this._rafId = null;
    this._isApplying = false;
    this._destroyed = false;
  }

  getFollowingPeerId() {
    return this._followingPeerId;
  }

  getFollowingPeerName() {
    return this._followingPeerName;
  }

  isApplying() {
    return this._isApplying;
  }

  startFollowing(peerId, { name = '', viewport = null, auto = false } = {}) {
    if (this._destroyed || !peerId) {
      return false;
    }
    if (!auto) {
      this._dismissedSpotlightPeerId = null;
    }
    const changed =
      this._followingPeerId !== peerId || (name && name !== this._followingPeerName);
    this._followingPeerId = peerId;
    if (name) {
      this._followingPeerName = name;
    }
    if (viewport && isFiniteNumber(viewport.x) && isFiniteNumber(viewport.y) && isFiniteNumber(viewport.zoom)) {
      this._targetViewport = {
        x: viewport.x,
        y: viewport.y,
        zoom: clamp(viewport.zoom, MIN_ZOOM, MAX_ZOOM),
      };
      this._scheduleTick();
    }
    if (changed) {
      this._emitState('start');
    }
    return true;
  }

  stopFollowing(reason = 'manual') {
    if (!this._followingPeerId && this._rafId === null) {
      return false;
    }
    const prevPeerId = this._followingPeerId;
    if (reason === 'manual' && prevPeerId) {
      this._dismissedSpotlightPeerId = prevPeerId;
    }
    this._followingPeerId = null;
    this._followingPeerName = '';
    this._targetViewport = null;
    this._cancelTick();
    if (prevPeerId) {
      this._emitState(reason);
    }
    return true;
  }

  handleUserInteraction() {
    if (this._isApplying || !this._followingPeerId) {
      return false;
    }
    return this.stopFollowing('manual');
  }

  updateRemotePeers(remotePeers = []) {
    if (this._destroyed) {
      return;
    }
    const list = Array.isArray(remotePeers) ? remotePeers : [];

    // Clear dismissal once the spotlighting peer turns spotlight off or leaves
    if (this._dismissedSpotlightPeerId) {
      const dismissedPeer = list.find((p) => p.peerId === this._dismissedSpotlightPeerId);
      if (!dismissedPeer || !dismissedPeer.spotlight) {
        this._dismissedSpotlightPeerId = null;
      }
    }

    if (this._followingPeerId) {
      const targetPeer = list.find((p) => p.peerId === this._followingPeerId);
      if (!targetPeer) {
        this.stopFollowing('peer-left');
        return;
      }
      if (targetPeer.name && targetPeer.name !== this._followingPeerName) {
        this._followingPeerName = targetPeer.name;
        this._emitState('rename');
      }
      if (
        targetPeer.viewport &&
        isFiniteNumber(targetPeer.viewport.x) &&
        isFiniteNumber(targetPeer.viewport.y) &&
        isFiniteNumber(targetPeer.viewport.zoom)
      ) {
        this._targetViewport = {
          x: targetPeer.viewport.x,
          y: targetPeer.viewport.y,
          zoom: clamp(targetPeer.viewport.zoom, MIN_ZOOM, MAX_ZOOM),
        };
        this._scheduleTick();
      }
      return;
    }

    // Auto-follow a host who activates Spotlight unless the user manually detached
    const spotlightPeer = list.find(
      (p) => p.spotlight && p.peerId !== this._dismissedSpotlightPeerId,
    );
    if (spotlightPeer) {
      this.startFollowing(spotlightPeer.peerId, {
        name: spotlightPeer.name || 'Host',
        viewport: spotlightPeer.viewport || null,
        auto: true,
      });
    }
  }

  step(alpha = this.lerpFactor) {
    if (this._destroyed || !this._followingPeerId || !this._targetViewport) {
      return false;
    }
    const { width, height } = this.getStageSize();
    const desired = worldCenterToViewportOffset(this._targetViewport, width, height);
    const t = clamp(alpha, 0.05, 1);

    const dx = desired.offsetX - this.viewport.offsetX;
    const dy = desired.offsetY - this.viewport.offsetY;
    const dz = desired.zoom - this.viewport.zoom;

    const converged =
      Math.abs(dx) < CONVERGE_PX &&
      Math.abs(dy) < CONVERGE_PX &&
      Math.abs(dz) < CONVERGE_ZOOM;

    this._isApplying = true;
    try {
      if (converged) {
        this.viewport.offsetX = desired.offsetX;
        this.viewport.offsetY = desired.offsetY;
        this.viewport.zoom = desired.zoom;
      } else {
        this.viewport.offsetX += dx * t;
        this.viewport.offsetY += dy * t;
        this.viewport.zoom = clamp(this.viewport.zoom + dz * t, MIN_ZOOM, MAX_ZOOM);
      }
      this.onApplyViewport(this.viewport.getTransform());
    } finally {
      this._isApplying = false;
    }

    return !converged;
  }

  _scheduleTick() {
    if (this._destroyed || this._rafId !== null) {
      return;
    }
    this._rafId = this._requestFrame(() => {
      this._rafId = null;
      const keepGoing = this.step(this.lerpFactor);
      if (keepGoing && this._followingPeerId && !this._destroyed) {
        this._scheduleTick();
      }
    });
  }

  _cancelTick() {
    if (this._rafId !== null) {
      this._cancelFrame(this._rafId);
      this._rafId = null;
    }
  }

  _emitState(reason) {
    this.onStateChange({
      peerId: this._followingPeerId,
      peerName: this._followingPeerName,
      reason,
    });
  }

  destroy() {
    this._destroyed = true;
    this._cancelTick();
    this._followingPeerId = null;
    this._followingPeerName = '';
    this._targetViewport = null;
  }
}
