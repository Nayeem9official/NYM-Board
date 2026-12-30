/**
 * NYM Board — Cloudflare Worker + Durable Objects WebSocket Signaling Server
 *
 * Responsibilities:
 * - Room discovery (welcome / peer-joined / peer-left).
 * - Point-to-point WebRTC SDP offer/answer & ICE candidate relay.
 * - Room ID, peer ID, Origin allow-list, payload schema/size, and rate-limit enforcement.
 *
 * Non-responsibilities:
 * - Does NOT render the canvas.
 * - Does NOT store or resolve Yjs document state (Yjs CRDT lives on peers).
 * - Does NOT store credentials or secrets.
 */

export const ROOM_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{3,47}$/i;
export const PEER_ID_PATTERN = /^[a-zA-Z0-9_-]{4,80}$/;
export const MAX_PEERS_PER_ROOM = 24;
export const MAX_MESSAGE_BYTES = 64 * 1024;
export const RATE_LIMIT_MAX_MESSAGES = 40;
export const RATE_LIMIT_WINDOW_MS = 5000;

const ALLOWED_SIGNAL_SUBTYPES = new Set(['offer', 'answer', 'ice-candidate']);

export function isValidRoomId(roomId) {
  return typeof roomId === 'string' && ROOM_ID_PATTERN.test(roomId.trim());
}

export function isValidPeerId(peerId) {
  return typeof peerId === 'string' && PEER_ID_PATTERN.test(peerId.trim());
}

export function isOriginAllowed(originHeader, allowedOriginsEnv = '') {
  const configured = String(allowedOriginsEnv || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (configured.length === 0) {
    return true;
  }
  if (!originHeader) {
    return false;
  }
  return configured.includes(originHeader.trim());
}

export function validateClientSignalingMessage(rawText) {
  if (typeof rawText !== 'string' || rawText.length === 0) {
    return { valid: false, reason: 'Empty message.' };
  }
  if (rawText.length > MAX_MESSAGE_BYTES) {
    return { valid: false, reason: 'Message exceeds 64 KB limit.' };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { valid: false, reason: 'Invalid JSON payload.' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, reason: 'Payload must be a JSON object.' };
  }

  if (parsed.type === 'ping') {
    return { valid: true, message: { type: 'ping', ts: Date.now() } };
  }

  if (parsed.type === 'signal') {
    if (!isValidPeerId(parsed.targetId)) {
      return { valid: false, reason: 'Invalid targetId.' };
    }
    const signal = parsed.signal;
    if (!signal || typeof signal !== 'object' || Array.isArray(signal)) {
      return { valid: false, reason: 'Signal object is required.' };
    }
    if (!ALLOWED_SIGNAL_SUBTYPES.has(signal.type)) {
      return { valid: false, reason: 'Unsupported signal type.' };
    }
    if (signal.type === 'offer' || signal.type === 'answer') {
      if (!signal.sdp || typeof signal.sdp !== 'object' || typeof signal.sdp.sdp !== 'string') {
        return { valid: false, reason: 'SDP description is required for offer/answer.' };
      }
    }
    if (signal.type === 'ice-candidate') {
      if (!signal.candidate || typeof signal.candidate !== 'object') {
        return { valid: false, reason: 'ICE candidate object is required.' };
      }
    }
    return {
      valid: true,
      message: {
        type: 'signal',
        targetId: parsed.targetId.trim(),
        signal,
      },
    };
  }

  return { valid: false, reason: `Unsupported message type: ${String(parsed.type)}` };
}

export class RateLimiter {
  constructor(maxMessages = RATE_LIMIT_MAX_MESSAGES, windowMs = RATE_LIMIT_WINDOW_MS) {
    this.maxMessages = maxMessages;
    this.windowMs = windowMs;
    this._timestamps = [];
  }

  allow(now = Date.now()) {
    const cutoff = now - this.windowMs;
    while (this._timestamps.length > 0 && this._timestamps[0] <= cutoff) {
      this._timestamps.shift();
    }
    if (this._timestamps.length >= this.maxMessages) {
      return false;
    }
    this._timestamps.push(now);
    return true;
  }
}

/**
 * Durable Object representing a single NYM Board signaling room.
 * Holds only ephemeral socket sessions in memory; no board content is persisted here.
 */
export class SignalingRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env || {};
    this._sessions = new Map(); // peerId -> { ws, limiter }
  }

  async fetch(request) {
    const upgrade = request.headers.get('Upgrade');
    if (!upgrade || upgrade.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade.', { status: 426 });
    }

    const url = new URL(request.url);
    const roomId = url.searchParams.get('room') || '';
    const peerId = url.searchParams.get('peerId') || '';

    if (!isValidRoomId(roomId)) {
      return new Response('Invalid room ID.', { status: 400 });
    }
    if (!isValidPeerId(peerId)) {
      return new Response('Invalid peer ID.', { status: 400 });
    }

    if (this._sessions.size >= MAX_PEERS_PER_ROOM && !this._sessions.has(peerId)) {
      return new Response('Room is full.', { status: 429 });
    }

    const WebSocketPairImpl = this.env?.WebSocketPairImpl || globalThis.WebSocketPair;
    const pair = new WebSocketPairImpl();
    const clientSocket = pair[0];
    const serverSocket = pair[1];

    this.attachSocket(peerId, serverSocket);

    return new Response(null, {
      status: 101,
      webSocket: clientSocket,
    });
  }

  attachSocket(peerId, ws) {
    if (typeof ws.accept === 'function') {
      ws.accept();
    }

    // Replace any stale session with the same peerId cleanly.
    const existing = this._sessions.get(peerId);
    if (existing) {
      this._removePeer(peerId, existing.ws, { closeCode: 1000, closeReason: 'Replaced by new connection' });
    }

    const existingPeers = Array.from(this._sessions.keys());
    const limiter = new RateLimiter();
    this._sessions.set(peerId, { ws, limiter });

    ws.addEventListener('message', (event) => {
      this.handleMessage(peerId, ws, event.data);
    });
    ws.addEventListener('close', () => {
      this._removePeer(peerId, ws, { closeSocket: false });
    });
    ws.addEventListener('error', () => {
      this._removePeer(peerId, ws, { closeSocket: true });
    });

    this._sendJson(ws, {
      type: 'welcome',
      peerId,
      peers: existingPeers,
      maxPeers: MAX_PEERS_PER_ROOM,
    });

    this._broadcastExcept(peerId, {
      type: 'peer-joined',
      peerId,
    });
  }

  handleMessage(peerId, ws, rawData) {
    const session = this._sessions.get(peerId);
    if (!session || session.ws !== ws) {
      return;
    }

    if (!session.limiter.allow()) {
      this._sendJson(ws, { type: 'error', message: 'Rate limit exceeded. Slow down.' });
      return;
    }

    if (typeof rawData !== 'string') {
      this._sendJson(ws, { type: 'error', message: 'Binary signaling frames are not supported.' });
      return;
    }

    const check = validateClientSignalingMessage(rawData);
    if (!check.valid) {
      this._sendJson(ws, { type: 'error', message: check.reason });
      return;
    }

    const msg = check.message;
    if (msg.type === 'ping') {
      this._sendJson(ws, { type: 'pong', ts: Date.now() });
      return;
    }

    if (msg.type === 'signal') {
      const target = this._sessions.get(msg.targetId);
      if (!target) {
        this._sendJson(ws, { type: 'error', message: 'Target peer is not in this room.' });
        return;
      }
      // Stamp verified sender peerId server-side to prevent spoofing.
      this._sendJson(target.ws, {
        type: 'signal',
        fromId: peerId,
        signal: msg.signal,
      });
    }
  }

  _removePeer(peerId, ws, { closeSocket = true, closeCode = 1000, closeReason = 'Closed' } = {}) {
    const current = this._sessions.get(peerId);
    if (!current || current.ws !== ws) {
      return;
    }
    this._sessions.delete(peerId);

    if (closeSocket) {
      try {
        ws.close(closeCode, closeReason);
      } catch {
        // Ignore already-closed socket errors.
      }
    }

    this._broadcastExcept(peerId, {
      type: 'peer-left',
      peerId,
    });
  }

  _sendJson(ws, payload) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore send failure on closing socket.
    }
  }

  _broadcastExcept(excludePeerId, payload) {
    const encoded = JSON.stringify(payload);
    for (const [peerId, session] of this._sessions.entries()) {
      if (peerId === excludePeerId) {
        continue;
      }
      try {
        session.ws.send(encoded);
      } catch {
        // Socket cleanup will happen via close/error handler.
      }
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';

    if (url.pathname === '/health') {
      return new Response(
        JSON.stringify({ ok: true, service: 'nym-board-signaling' }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        },
      );
    }

    if (url.pathname !== '/ws') {
      return new Response('Not found.', { status: 404 });
    }

    if (!isOriginAllowed(origin, env?.ALLOWED_ORIGINS)) {
      return new Response('Origin not allowed.', { status: 403 });
    }

    const roomId = url.searchParams.get('room') || '';
    const peerId = url.searchParams.get('peerId') || '';
    if (!isValidRoomId(roomId)) {
      return new Response('Invalid room ID.', { status: 400 });
    }
    if (!isValidPeerId(peerId)) {
      return new Response('Invalid peer ID.', { status: 400 });
    }

    if (!env?.SIGNALING_ROOM) {
      return new Response('Durable Object binding SIGNALING_ROOM is not configured.', {
        status: 500,
      });
    }

    const stubId = env.SIGNALING_ROOM.idFromName(roomId.toLowerCase());
    const stub = env.SIGNALING_ROOM.get(stubId);
    return stub.fetch(request);
  },
};
