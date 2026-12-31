import { isValidRoomId } from '../utils/validation.js';
import { buildSignalingWebSocketUrl } from './signaling-config.js';

export const MAX_SIGNALING_MESSAGE_BYTES = 64 * 1024;
export const DEFAULT_CONNECT_TIMEOUT_MS = 15000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 25000;
export const DEFAULT_CHALLENGE_REQUEST_DELAY_MS = 1500;
export const DEFAULT_MAX_RECONNECT_ATTEMPTS = 6;
export const DEFAULT_BASE_BACKOFF_MS = 1000;
export const DEFAULT_MAX_BACKOFF_MS = 15000;

const PEER_ID_PATTERN = /^[a-zA-Z0-9_-]{4,80}$/;
const ALLOWED_SERVER_TYPES = new Set([
  'welcome',
  'peer-joined',
  'peer-left',
  'signal',
  'pong',
  'error',
  'auth-challenge',
  'SYSTEM_LOCKDOWN',
  'SYSTEM_UNLOCK',
]);

export function validateIncomingSignalingMessage(rawText) {
  if (typeof rawText !== 'string' || rawText.length === 0) {
    return { valid: false, reason: 'Empty signaling message.' };
  }
  if (rawText.length > MAX_SIGNALING_MESSAGE_BYTES) {
    return { valid: false, reason: 'Signaling message exceeds maximum allowed size.' };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { valid: false, reason: 'Signaling message is not valid JSON.' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, reason: 'Signaling message must be a JSON object.' };
  }

  if (!ALLOWED_SERVER_TYPES.has(parsed.type)) {
    return { valid: false, reason: `Unsupported signaling message type: ${String(parsed.type)}` };
  }

  if (parsed.type === 'peer-joined' || parsed.type === 'peer-left') {
    if (typeof parsed.peerId !== 'string' || !PEER_ID_PATTERN.test(parsed.peerId)) {
      return { valid: false, reason: 'Invalid peerId in signaling message.' };
    }
  }

  if (parsed.type === 'welcome') {
    if (!Array.isArray(parsed.peers)) {
      return { valid: false, reason: 'Welcome message must contain a peers array.' };
    }
    const validPeers = parsed.peers.filter(
      (id) => typeof id === 'string' && PEER_ID_PATTERN.test(id),
    );
    return { valid: true, message: { ...parsed, peers: validPeers } };
  }

  if (parsed.type === 'signal') {
    if (typeof parsed.fromId !== 'string' || !PEER_ID_PATTERN.test(parsed.fromId)) {
      return { valid: false, reason: 'Invalid signal fromId.' };
    }
    if (!parsed.signal || typeof parsed.signal !== 'object' || Array.isArray(parsed.signal)) {
      return { valid: false, reason: 'Signal payload must be an object.' };
    }
    if (!['offer', 'answer', 'ice-candidate'].includes(parsed.signal.type)) {
      return { valid: false, reason: 'Unsupported signal subtype.' };
    }
  }

  return { valid: true, message: parsed };
}

/**
 * WebSocket signaling client for NYM Board's Cloudflare Worker Durable Object.
 * Manages validation, timeouts, heartbeats, exponential backoff, and listener cleanup.
 */
export class SignalingClient {
  constructor({
    signalingUrl,
    roomId,
    peerId,
    securityParams = null,
    WebSocketImpl = globalThis.WebSocket,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
    challengeRequestDelayMs = DEFAULT_CHALLENGE_REQUEST_DELAY_MS,
    maxReconnectAttempts = DEFAULT_MAX_RECONNECT_ATTEMPTS,
    baseBackoffMs = DEFAULT_BASE_BACKOFF_MS,
    maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
    prepareCredentials = null,
    onEvent = () => {},
  }) {
    if (!isValidRoomId(roomId)) {
      throw new Error('Cannot connect signaling client with an invalid room ID.');
    }
    if (typeof peerId !== 'string' || !PEER_ID_PATTERN.test(peerId)) {
      throw new Error('Cannot connect signaling client with an invalid peer ID.');
    }

    this.signalingUrl = signalingUrl;
    this.roomId = roomId;
    this.peerId = peerId;
    this.securityParams = securityParams || {};
    this._WebSocket = WebSocketImpl;
    this.connectTimeoutMs = connectTimeoutMs;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.challengeRequestDelayMs = challengeRequestDelayMs;
    this.maxReconnectAttempts = maxReconnectAttempts;
    this.baseBackoffMs = baseBackoffMs;
    this.maxBackoffMs = maxBackoffMs;
    this._prepareCredentials = typeof prepareCredentials === 'function' ? prepareCredentials : null;
    this._onEvent = onEvent;

    this._ws = null;
    this._state = 'idle'; // 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed'
    this._reconnectAttempts = 0;
    this._connectTimer = null;
    this._heartbeatTimer = null;
    this._reconnectTimer = null;
    this._challengeWaitTimer = null;
    this._challengeReceived = false;
    this._connectGeneration = 0;
    this._manualClose = false;
  }

  setSecurityParams(params) {
    this.securityParams = { ...(this.securityParams || {}), ...(params || {}) };
  }

  getState() {
    return this._state;
  }

  isOpen() {
    return this._state === 'open' && this._ws && this._ws.readyState === 1;
  }

  connect() {
    if (this._manualClose || !this._WebSocket) {
      return false;
    }
    if (this._state === 'connecting' || this._state === 'open') {
      return true;
    }

    const gen = ++this._connectGeneration;
    this._clearTimers();
    this._state = this._reconnectAttempts > 0 ? 'reconnecting' : 'connecting';
    this._emit('state', { state: this._state });

    if (this._prepareCredentials) {
      Promise.resolve()
        .then(() => this._prepareCredentials())
        .then((patch) => {
          if (gen !== this._connectGeneration || this._manualClose) {
            return;
          }
          if (patch && typeof patch === 'object') {
            this.setSecurityParams(patch);
          }
          this._openSocket();
        })
        .catch((error) => {
          if (gen !== this._connectGeneration || this._manualClose) {
            return;
          }
          this._handleSocketFailure(error?.message || 'Failed to prepare signaling credentials.');
        });
      return true;
    }

    return this._openSocket();
  }

  reconnectNow() {
    this._connectGeneration += 1;
    this._manualClose = false;
    this._reconnectAttempts = 0;
    this._clearTimers();
    const existing = this._ws;
    this._detachSocketListeners();
    this._ws = null;
    if (existing) {
      try {
        existing.close(1000, 'Reconnecting');
      } catch {
        // Ignore close errors.
      }
    }
    this._state = 'idle';
    return this.connect();
  }

  _openSocket() {
    let wsUrl;
    try {
      wsUrl = buildSignalingWebSocketUrl(this.signalingUrl, this.roomId, this.peerId);
      const sp = this.securityParams || {};
      const extraParams = [];
      if (sp.ticket) {
        extraParams.push(`ticket=${encodeURIComponent(sp.ticket)}`);
      } else if (sp.invite) {
        extraParams.push(`invite=${encodeURIComponent(sp.invite)}`);
      }
      if (sp.pubkey) extraParams.push(`pubkey=${encodeURIComponent(sp.pubkey)}`);
      if (sp.epoch !== undefined && sp.epoch !== null) {
        extraParams.push(`epoch=${encodeURIComponent(String(sp.epoch))}`);
      }
      if (extraParams.length > 0) {
        wsUrl += `&${extraParams.join('&')}`;
      }
    } catch (error) {
      this._state = 'closed';
      this._emit('error', { message: error.message });
      return false;
    }

    let ws;
    try {
      ws = new this._WebSocket(wsUrl);
    } catch (error) {
      this._handleSocketFailure(error?.message || 'Failed to open signaling socket.');
      return false;
    }

    this._ws = ws;
    this._connectTimer = setTimeout(() => {
      this._connectTimer = null;
      if (this._ws === ws && this._state !== 'open') {
        try {
          ws.close(4000, 'Connection timeout');
        } catch {
          // Ignore close errors.
        }
        this._handleSocketFailure('Signaling connection timed out.');
      }
    }, this.connectTimeoutMs);

    ws.addEventListener('open', this._onSocketOpen);
    ws.addEventListener('message', this._onSocketMessage);
    ws.addEventListener('error', this._onSocketError);
    ws.addEventListener('close', this._onSocketClose);
    return true;
  }

  _onSocketOpen = () => {
    this._clearConnectTimer();
    this._clearChallengeWaitTimer();
    this._challengeReceived = false;
    this._state = 'open';
    this._reconnectAttempts = 0;
    this._startHeartbeat();
    if (this.challengeRequestDelayMs > 0) {
      this._challengeWaitTimer = setTimeout(() => {
        this._challengeWaitTimer = null;
        if (!this._challengeReceived && this.isOpen()) {
          this._sendRaw({ type: 'auth-challenge-request' });
        }
      }, this.challengeRequestDelayMs);
    }
    this._emit('state', { state: 'open' });
    this._emit('open', {});
  };

  _onSocketMessage = (event) => {
    const check = validateIncomingSignalingMessage(
      typeof event.data === 'string' ? event.data : '',
    );
    if (!check.valid) {
      this._emit('error', { message: check.reason, nonFatal: true });
      return;
    }

    const msg = check.message;
    if (msg.type === 'auth-challenge' || msg.type === 'welcome') {
      this._challengeReceived = true;
      this._clearChallengeWaitTimer();
    }
    if (msg.type === 'pong') {
      return;
    }
    this._emit(msg.type, msg);
  };

  _onSocketError = () => {
    this._emit('error', { message: 'Signaling WebSocket error.', nonFatal: true });
  };

  _onSocketClose = (event) => {
    this._detachSocketListeners();
    this._clearTimers();
    this._ws = null;

    const code = event?.code ?? 1006;
    if (this._manualClose || code === 4401 || code === 4402 || code === 4403) {
      this._state = 'closed';
      this._emit('state', { state: 'closed' });
      if (code === 4401 || code === 4402 || code === 4403) {
        this._emit('security-close', { code, reason: event?.reason || 'Session terminated by security policy.' });
      }
      this._emit('close', { clean: this._manualClose, code, reason: event?.reason });
      return;
    }

    this._scheduleReconnect(`Signaling disconnected (code ${code}).`);
  };

  _handleSocketFailure(reason) {
    this._detachSocketListeners();
    this._clearTimers();
    this._ws = null;
    this._emit('error', { message: reason });
    if (!this._manualClose) {
      this._scheduleReconnect(reason);
    }
  }

  _scheduleReconnect(reason) {
    if (this._reconnectAttempts >= this.maxReconnectAttempts) {
      this._state = 'closed';
      this._emit('state', { state: 'closed' });
      this._emit('close', { clean: false, exhausted: true, reason });
      return;
    }

    const delay = Math.min(
      this.maxBackoffMs,
      this.baseBackoffMs * 2 ** this._reconnectAttempts,
    );
    this._reconnectAttempts += 1;
    this._state = 'reconnecting';
    this._emit('state', { state: 'reconnecting', attempt: this._reconnectAttempts, delayMs: delay });
    this._emit('reconnecting', { attempt: this._reconnectAttempts, delayMs: delay, reason });

    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this.connect();
    }, delay);
  }

  _startHeartbeat() {
    this._clearHeartbeatTimer();
    if (this.heartbeatIntervalMs <= 0) {
      return;
    }
    this._heartbeatTimer = setInterval(() => {
      if (this.isOpen()) {
        this._sendRaw({ type: 'ping', ts: Date.now() });
      }
    }, this.heartbeatIntervalMs);
  }

  sendAuthChallengeResponse(signature) {
    if (!this.isOpen() || typeof signature !== 'string' || !signature) {
      return false;
    }
    return this._sendRaw({
      type: 'auth-challenge-response',
      signature,
    });
  }

  sendSignal(targetId, signal) {
    if (!this.isOpen()) {
      return false;
    }
    if (typeof targetId !== 'string' || !PEER_ID_PATTERN.test(targetId)) {
      return false;
    }
    if (!signal || typeof signal !== 'object') {
      return false;
    }
    return this._sendRaw({
      type: 'signal',
      targetId,
      signal,
    });
  }

  _sendRaw(payload) {
    try {
      const encoded = JSON.stringify(payload);
      if (encoded.length > MAX_SIGNALING_MESSAGE_BYTES) {
        this._emit('error', { message: 'Outbound signaling payload exceeded size limit.', nonFatal: true });
        return false;
      }
      this._ws.send(encoded);
      return true;
    } catch {
      return false;
    }
  }

  _emit(type, detail) {
    this._onEvent({ type, ...detail });
  }

  _detachSocketListeners() {
    if (!this._ws) {
      return;
    }
    this._ws.removeEventListener('open', this._onSocketOpen);
    this._ws.removeEventListener('message', this._onSocketMessage);
    this._ws.removeEventListener('error', this._onSocketError);
    this._ws.removeEventListener('close', this._onSocketClose);
  }

  _clearConnectTimer() {
    if (this._connectTimer !== null) {
      clearTimeout(this._connectTimer);
      this._connectTimer = null;
    }
  }

  _clearHeartbeatTimer() {
    if (this._heartbeatTimer !== null) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer !== null) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _clearChallengeWaitTimer() {
    if (this._challengeWaitTimer !== null) {
      clearTimeout(this._challengeWaitTimer);
      this._challengeWaitTimer = null;
    }
  }

  _clearTimers() {
    this._clearConnectTimer();
    this._clearHeartbeatTimer();
    this._clearReconnectTimer();
    this._clearChallengeWaitTimer();
  }

  close() {
    this._connectGeneration += 1;
    this._manualClose = true;
    this._clearTimers();
    const ws = this._ws;
    this._detachSocketListeners();
    this._ws = null;
    if (ws) {
      try {
        ws.close(1000, 'Client closed');
      } catch {
        // Ignore close errors.
      }
    }
    this._state = 'closed';
  }
}
