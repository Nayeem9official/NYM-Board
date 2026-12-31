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
export const DEFAULT_PRESENCE_TIMEOUT_MS = 15000;
export const DEFAULT_PRUNE_INTERVAL_MS = 3000;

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
    presenceTimeoutMs = DEFAULT_PRESENCE_TIMEOUT_MS,
    pruneIntervalMs = DEFAULT_PRUNE_INTERVAL_MS,
    onBroadcast = () => {},
  } = {}) {
    this.profile = createLocalProfile(profile || {});
    this.cursorThrottleMs = cursorThrottleMs;
    this.presenceTimeoutMs = presenceTimeoutMs;
    this._onBroadcast = onBroadcast;

    this._localCursor = null;
    this._localLaser = false;
    this._remotePeers = new Map();
    this._listeners = new Set();

    this._lastSentAt = 0;
    this._throttleTimer = null;
    this._pendingCursorBroadcast = false;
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
      local: { ...this.profile, cursor: this._localCursor ? { ...this._localCursor } : null },
      remotePeers: this.getRemotePeers(),
      participants: this.getParticipants(),
    };
  }

  getRemotePeers() {
    return Array.from(this._remotePeers.values()).map((peer) => ({
      ...peer,
      cursor: peer.cursor ? { ...peer.cursor } : null,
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
        transport: 'local',
      },
      ...this.getRemotePeers().map((peer) => ({
        ...peer,
        isLocal: false,
      })),
    ];
  }

  buildPresencePayload(cursor = this._localCursor, laser = this._localLaser) {
    const validCursor =
      cursor && isFiniteNumber(cursor.x) && isFiniteNumber(cursor.y)
        ? { x: Math.round(cursor.x * 10) / 10, y: Math.round(cursor.y * 10) / 10 }
        : null;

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

  broadcastNow() {
    if (this._destroyed) {
      return;
    }
    this._clearThrottleTimer();
    this._pendingCursorBroadcast = false;
    this._lastSentAt = Date.now();
    this._onBroadcast(this.buildPresencePayload(this._localCursor));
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
    const nextEntry = {
      peerId,
      name: sanitizeDisplayName(payload.name, existing?.name || 'Collaborator'),
      color:
        isValidColor(payload.color) && payload.color !== 'transparent'
          ? payload.color
          : existing?.color || pickCollaboratorColor(peerId),
      cursor,
      laser: Boolean(payload.laser && cursor),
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

  destroy() {
    this._destroyed = true;
    this._clearThrottleTimer();
    if (this._pruneTimer !== null) {
      clearInterval(this._pruneTimer);
      this._pruneTimer = null;
    }
    this._remotePeers.clear();
    this._listeners.clear();
  }
}
