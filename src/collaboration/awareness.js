import { isFiniteNumber, isValidColor } from '../utils/validation.js';
import { createId } from '../utils/ids.js';

export const COLLABORATOR_COLORS = Object.freeze([
  '#2563eb',
  '#059669',
  '#d97706',
  '#dc2626',
  '#7c3aed',
  '#0891b2',
  '#be123c',
  '#4f46e5',
]);

export const DEFAULT_CURSOR_THROTTLE_MS = 50;
export const DEFAULT_VIEWPORT_THROTTLE_MS = 100;
export const DEFAULT_PRESENCE_TIMEOUT_MS = 15000;
export const DEFAULT_PRUNE_INTERVAL_MS = 3000;

export function sanitizeViewport(viewport) {
  if (!viewport || typeof viewport !== 'object') {
    return null;
  }
  if (
    !isFiniteNumber(viewport.x) ||
    !isFiniteNumber(viewport.y) ||
    !isFiniteNumber(viewport.zoom)
  ) {
    return null;
  }
  const zoom = Math.min(5.0, Math.max(0.1, viewport.zoom));
  return {
    x: Math.round(viewport.x * 10) / 10,
    y: Math.round(viewport.y * 10) / 10,
    zoom: Math.round(zoom * 1000) / 1000,
  };
}

function pickCollaboratorColor(seed) {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return COLLABORATOR_COLORS[hash % COLLABORATOR_COLORS.length];
}

export function sanitizeDisplayName(name, fallback = 'Collaborator') {
  if (typeof name !== 'string') {
    return fallback;
  }
  const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 32);
  return cleaned || fallback;
}

export function createLocalProfile(overrides = {}) {
  const peerId =
    typeof overrides.peerId === 'string' && overrides.peerId.trim().length >= 4
      ? overrides.peerId.trim().slice(0, 64)
      : createId('peer');
  const shortTag = peerId.replace(/[^a-z0-9]/gi, '').slice(-4).toUpperCase() || '0000';
  const name = sanitizeDisplayName(overrides.name, `Guest ${shortTag}`);
  const color = isValidColor(overrides.color) && overrides.color !== 'transparent'
    ? overrides.color
    : pickCollaboratorColor(peerId);

  return { peerId, name, color };
}

/**
 * Ephemeral collaborator presence and cursor store.
 * Keeps live cursors completely outside the Yjs CRDT document history.
 */
export class AwarenessStore {
  constructor({
    profile = null,
    cursorThrottleMs = DEFAULT_CURSOR_THROTTLE_MS,
    viewportThrottleMs = DEFAULT_VIEWPORT_THROTTLE_MS,
    presenceTimeoutMs = DEFAULT_PRESENCE_TIMEOUT_MS,
    pruneIntervalMs = DEFAULT_PRUNE_INTERVAL_MS,
    onBroadcast = () => {},
  } = {}) {
    this.profile = createLocalProfile(profile || {});
    this.cursorThrottleMs = cursorThrottleMs;
    this.viewportThrottleMs = viewportThrottleMs;
    this.presenceTimeoutMs = presenceTimeoutMs;
    this._onBroadcast = onBroadcast;

    this._localCursor = null;
    this._localLaser = false;
    this._localViewport = null;
    this._localSpotlight = false;
    this._remotePeers = new Map();
    this._listeners = new Set();

    this._lastSentAt = 0;
    this._lastViewportSentAt = 0;
    this._throttleTimer = null;
    this._viewportThrottleTimer = null;
    this._pendingCursorBroadcast = false;
    this._pendingViewportBroadcast = false;
    this._destroyed = false;

    this._pruneTimer =
      pruneIntervalMs > 0
        ? setInterval(() => this.pruneStale(), pruneIntervalMs)
        : null;
  }

  getLocalProfile() {
    return { ...this.profile };
  }

  getLocalPeerId() {
    return this.profile.peerId;
  }

  subscribe(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _emit() {
    const snapshot = this.getSnapshot();
    for (const listener of this._listeners) {
      listener(snapshot);
    }
  }

  getSnapshot() {
    return {
      local: {
        ...this.profile,
        cursor: this._localCursor ? { ...this._localCursor } : null,
        viewport: this._localViewport ? { ...this._localViewport } : null,
        spotlight: this._localSpotlight,
      },
      remotePeers: this.getRemotePeers(),
      participants: this.getParticipants(),
    };
  }

  getRemotePeers() {
    return Array.from(this._remotePeers.values()).map((peer) => ({
      ...peer,
      cursor: peer.cursor ? { ...peer.cursor } : null,
      viewport: peer.viewport ? { ...peer.viewport } : null,
      spotlight: Boolean(peer.spotlight),
    }));
  }

  getParticipants() {
    return [
      {
        peerId: this.profile.peerId,
        name: this.profile.name,
        color: this.profile.color,
        isLocal: true,
        cursor: this._localCursor ? { ...this._localCursor } : null,
        viewport: this._localViewport ? { ...this._localViewport } : null,
        spotlight: this._localSpotlight,
        transport: 'local',
      },
      ...this.getRemotePeers().map((peer) => ({
        ...peer,
        isLocal: false,
      })),
    ];
  }

  buildPresencePayload(
    cursor = this._localCursor,
    laser = this._localLaser,
    viewport = this._localViewport,
    spotlight = this._localSpotlight,
  ) {
    const validCursor =
      cursor && isFiniteNumber(cursor.x) && isFiniteNumber(cursor.y)
        ? { x: Math.round(cursor.x * 10) / 10, y: Math.round(cursor.y * 10) / 10 }
        : null;
    const validViewport = sanitizeViewport(viewport);

    const payload = {
      peerId: this.profile.peerId,
      name: this.profile.name,
      color: this.profile.color,
      cursor: validCursor,
      ts: Date.now(),
    };
    if (laser && validCursor) {
      payload.laser = true;
    }
    if (validViewport) {
      payload.viewport = validViewport;
    }
    if (spotlight) {
      payload.spotlight = true;
    }
    return payload;
  }

  setLocalCursor(worldPoint, { laser = false } = {}) {
    if (this._destroyed) {
      return;
    }

    if (!worldPoint || !isFiniteNumber(worldPoint.x) || !isFiniteNumber(worldPoint.y)) {
      this.clearLocalCursor();
      return;
    }

    this._localCursor = { x: worldPoint.x, y: worldPoint.y };
    this._localLaser = Boolean(laser);
    this._scheduleBroadcast(Boolean(laser));
  }

  clearLocalCursor() {
    if (this._destroyed || this._localCursor === null) {
      return;
    }
    this._localCursor = null;
    this._localLaser = false;
    this._scheduleBroadcast(true);
  }

  setLocalViewport(viewportState, { immediate = false } = {}) {
    if (this._destroyed) {
      return;
    }
    const clean = sanitizeViewport(viewportState);
    if (!clean) {
      return;
    }
    this._localViewport = clean;

    const now = Date.now();
    const elapsed = now - this._lastViewportSentAt;
    if (immediate || elapsed >= this.viewportThrottleMs) {
      this._clearViewportThrottleTimer();
      this._pendingViewportBroadcast = false;
      this._lastViewportSentAt = now;
      this._lastSentAt = now;
      this._onBroadcast(this.buildPresencePayload());
      return;
    }

    this._pendingViewportBroadcast = true;
    if (this._viewportThrottleTimer === null) {
      this._viewportThrottleTimer = setTimeout(() => {
        this._viewportThrottleTimer = null;
        if (this._pendingViewportBroadcast && !this._destroyed) {
          this._pendingViewportBroadcast = false;
          const sentAt = Date.now();
          this._lastViewportSentAt = sentAt;
          this._lastSentAt = sentAt;
          this._onBroadcast(this.buildPresencePayload());
        }
      }, Math.max(10, this.viewportThrottleMs - elapsed));
    }
  }

  setLocalSpotlight(enabled) {
    if (this._destroyed) {
      return;
    }
    const next = Boolean(enabled);
    if (this._localSpotlight === next) {
      return;
    }
    this._localSpotlight = next;
    this.broadcastNow();
    this._emit();
  }

  isLocalSpotlight() {
    return this._localSpotlight;
  }

  broadcastNow() {
    if (this._destroyed) {
      return;
    }
    this._clearThrottleTimer();
    this._clearViewportThrottleTimer();
    this._pendingCursorBroadcast = false;
    this._pendingViewportBroadcast = false;
    const now = Date.now();
    this._lastSentAt = now;
    if (this._localViewport) {
      this._lastViewportSentAt = now;
    }
    this._onBroadcast(this.buildPresencePayload());
  }

  _scheduleBroadcast(immediate) {
    const now = Date.now();
    const elapsed = now - this._lastSentAt;

    if (immediate || elapsed >= this.cursorThrottleMs) {
      this.broadcastNow();
      return;
    }

    this._pendingCursorBroadcast = true;
    if (this._throttleTimer === null) {
      this._throttleTimer = setTimeout(() => {
        this._throttleTimer = null;
        if (this._pendingCursorBroadcast && !this._destroyed) {
          this.broadcastNow();
        }
      }, Math.max(10, this.cursorThrottleMs - elapsed));
    }
  }

  updateRemote(payload, { transport = 'unknown', now = Date.now() } = {}) {
    if (!payload || typeof payload !== 'object') {
      return false;
    }

    const peerId = typeof payload.peerId === 'string' ? payload.peerId.trim() : '';
    if (!peerId || peerId === this.profile.peerId || peerId.length > 64) {
      return false;
    }

    const cursor =
      payload.cursor &&
      isFiniteNumber(payload.cursor.x) &&
      isFiniteNumber(payload.cursor.y)
        ? { x: payload.cursor.x, y: payload.cursor.y }
        : null;

    const existing = this._remotePeers.get(peerId);
    const incomingViewport = sanitizeViewport(payload.viewport);
    const nextEntry = {
      peerId,
      name: sanitizeDisplayName(payload.name, existing?.name || 'Collaborator'),
      color:
        isValidColor(payload.color) && payload.color !== 'transparent'
          ? payload.color
          : existing?.color || pickCollaboratorColor(peerId),
      cursor,
      laser: Boolean(payload.laser && cursor),
      viewport: incomingViewport || existing?.viewport || null,
      spotlight: Boolean(payload.spotlight),
      transport: transport === 'webrtc' ? 'webrtc' : existing?.transport || transport,
      lastSeen: now,
    };

    this._remotePeers.set(peerId, nextEntry);
    this._emit();
    return true;
  }

  removeRemote(peerId) {
    if (this._remotePeers.delete(peerId)) {
      this._emit();
      return true;
    }
    return false;
  }

  pruneStale(now = Date.now()) {
    let removed = false;
    for (const [peerId, peer] of this._remotePeers.entries()) {
      if (now - peer.lastSeen > this.presenceTimeoutMs) {
        this._remotePeers.delete(peerId);
        removed = true;
      }
    }
    if (removed) {
      this._emit();
    }
    return removed;
  }

  clearRemote() {
    if (this._remotePeers.size > 0) {
      this._remotePeers.clear();
      this._emit();
    }
  }

  _clearThrottleTimer() {
    if (this._throttleTimer !== null) {
      clearTimeout(this._throttleTimer);
      this._throttleTimer = null;
    }
  }

  _clearViewportThrottleTimer() {
    if (this._viewportThrottleTimer !== null) {
      clearTimeout(this._viewportThrottleTimer);
      this._viewportThrottleTimer = null;
    }
  }

  destroy() {
    this._destroyed = true;
    this._clearThrottleTimer();
    this._clearViewportThrottleTimer();
    if (this._pruneTimer !== null) {
      clearInterval(this._pruneTimer);
      this._pruneTimer = null;
    }
    this._remotePeers.clear();
    this._listeners.clear();
  }
}
