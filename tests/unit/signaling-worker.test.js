import { describe, expect, it } from 'vitest';
import * as signalingEntry from '../../worker/signaling.js';
import worker, {
  RateLimiter,
  SignalingRoom,
  isOriginAllowed,
  isValidRoomId,
  validateClientSignalingMessage,
} from '../../worker/signaling.js';
import { MAX_MESSAGE_BYTES, ALLOWED_ORIGINS } from '../../worker/constants.js';

class MockWorkerSocket {
  constructor() {
    this.accepted = false;
    this.sent = [];
    this.closed = false;
    this._listeners = new Map();
  }

  accept() {
    this.accepted = true;
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }

  send(data) {
    if (this.closed) throw new Error('Closed');
    this.sent.push(JSON.parse(data));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this._listeners.get('close') || []) {
      fn();
    }
  }

  emitMessage(data) {
    for (const fn of this._listeners.get('message') || []) {
      fn({ data });
    }
  }
}

describe('worker/signaling', () => {
  it('only exports functions/classes and default ExportedHandler from the Worker entry module for workerd compatibility', () => {
    for (const [name, value] of Object.entries(signalingEntry)) {
      if (name === 'default') {
        expect(typeof value).toBe('object');
        expect(typeof value.fetch).toBe('function');
      } else {
        expect(typeof value).toBe('function');
      }
    }
  });

  it('validates room IDs and optional Origin allow-lists', () => {
    expect(isValidRoomId('abcd-1234-efgh')).toBe(true);
    expect(isValidRoomId('ab')).toBe(false);
    expect(isValidRoomId('../evil')).toBe(false);

    expect(isOriginAllowed('https://example.com', '')).toBe(true);
    expect(isOriginAllowed('https://app.example', 'https://app.example,http://localhost:3000')).toBe(true);
    expect(isOriginAllowed('https://evil.example', 'https://app.example')).toBe(false);
    expect(isOriginAllowed('', 'https://app.example')).toBe(false);
    expect(isOriginAllowed('https://app.example/', 'https://app.example')).toBe(false);
    expect(isOriginAllowed('https://app.example/nym-board', 'https://app.example')).toBe(false);
  });

  it('validates client signaling message schemas and enforces 64 KB limit', () => {
    expect(validateClientSignalingMessage(JSON.stringify({ type: 'ping' })).valid).toBe(true);
    expect(
      validateClientSignalingMessage(
        JSON.stringify({
          type: 'signal',
          targetId: 'peer_abc1',
          signal: { type: 'offer', sdp: { type: 'offer', sdp: 'v=0' } },
        }),
      ).valid,
    ).toBe(true);

    expect(validateClientSignalingMessage('not json').valid).toBe(false);
    expect(validateClientSignalingMessage(JSON.stringify({ type: 'unknown' })).valid).toBe(false);
    expect(
      validateClientSignalingMessage(
        JSON.stringify({ type: 'signal', targetId: 'x', signal: { type: 'offer', sdp: { sdp: 'v=0' } } }),
      ).valid,
    ).toBe(false);
    expect(validateClientSignalingMessage('x'.repeat(MAX_MESSAGE_BYTES + 1)).valid).toBe(false);
  });

  it('enforces sliding-window rate limiting', () => {
    const limiter = new RateLimiter(3, 1000);
    expect(limiter.allow(100)).toBe(true);
    expect(limiter.allow(200)).toBe(true);
    expect(limiter.allow(300)).toBe(true);
    expect(limiter.allow(400)).toBe(false);
    expect(limiter.allow(1200)).toBe(true);
  });

  it('coordinates room discovery, relays SDP point-to-point with server-stamped fromId, and cleans up disconnects', () => {
    const room = new SignalingRoom({}, {});
    const wsA = new MockWorkerSocket();
    const wsB = new MockWorkerSocket();

    room.attachSocket('peer_alpha1', wsA);
    expect(wsA.sent[0]).toMatchObject({ type: 'welcome', peerId: 'peer_alpha1', peers: [] });

    room.attachSocket('peer_beta2', wsB);
    expect(wsB.sent[0]).toMatchObject({ type: 'welcome', peerId: 'peer_beta2', peers: ['peer_alpha1'] });
    expect(wsA.sent[1]).toMatchObject({ type: 'peer-joined', peerId: 'peer_beta2' });

    // Relay signal and verify spoofed fromId is ignored
    wsA.emitMessage(
      JSON.stringify({
        type: 'signal',
        fromId: 'peer_spoofed',
        targetId: 'peer_beta2',
        signal: { type: 'offer', sdp: { type: 'offer', sdp: 'v=0-offer' } },
      }),
    );

    expect(wsB.sent[1]).toMatchObject({
      type: 'signal',
      fromId: 'peer_alpha1',
      signal: { type: 'offer' },
    });

    wsB.close();
    expect(wsA.sent[2]).toMatchObject({ type: 'peer-left', peerId: 'peer_beta2' });
  });

  it('serves /health and rejects unauthorized, malformed, or non-WebSocket /ws requests', async () => {
    const health = await worker.fetch(new Request('https://signal.example/health'), {});
    expect(health.status).toBe(200);
    expect(health.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(health.headers.get('cache-control')).toBe('no-store');
    expect(await health.json()).toEqual({ ok: true, service: 'nym-board-signaling' });

    const forbidden = await worker.fetch(
      new Request('https://signal.example/ws?room=room-1234&peerId=peer_a111', {
        headers: { Origin: 'https://evil.example', Upgrade: 'websocket' },
      }),
      { ALLOWED_ORIGINS: 'https://trusted.example' },
    );
    expect(forbidden.status).toBe(403);

    const missingOrigin = await worker.fetch(
      new Request('https://signal.example/ws?room=room-1234&peerId=peer_a111', {
        headers: { Upgrade: 'websocket' },
      }),
      { ALLOWED_ORIGINS: 'https://trusted.example' },
    );
    expect(missingOrigin.status).toBe(403);

    const badRoom = await worker.fetch(
      new Request('https://signal.example/ws?room=bad&peerId=peer_a111', {
        headers: { Origin: 'https://nym-board.pages.dev' },
      }),
      {},
    );
    expect(badRoom.status).toBe(400);

    // Default ALLOWED_ORIGINS fallback permits both production origins and blocks unlisted origins.
    expect(isOriginAllowed('https://nym-board.pages.dev', ALLOWED_ORIGINS)).toBe(true);
    expect(isOriginAllowed('https://nayeem9official.github.io', ALLOWED_ORIGINS)).toBe(true);
    expect(isOriginAllowed('https://evil.example', ALLOWED_ORIGINS)).toBe(false);

    const defaultBlocked = await worker.fetch(
      new Request('https://signal.example/ws?room=room-1234&peerId=peer_a111', {
        headers: { Origin: 'https://evil.example', Upgrade: 'websocket' },
      }),
      {},
    );
    expect(defaultBlocked.status).toBe(403);

    const defaultGhPages = await worker.fetch(
      new Request('https://signal.example/ws?room=bad&peerId=peer_a111', {
        headers: { Origin: 'https://nayeem9official.github.io' },
      }),
      {},
    );
    expect(defaultGhPages.status).toBe(400);

    const nonWs = await worker.fetch(
      new Request('https://signal.example/ws?room=room-1234&peerId=peer_a111', {
        headers: { Origin: 'https://trusted.example' },
      }),
      {
        ALLOWED_ORIGINS: 'https://trusted.example',
        SIGNALING_ROOM: {
          idFromName: () => 'id',
          get: () => new SignalingRoom({}, {}),
        },
      },
    );
    expect(nonWs.status).toBe(426);
  });
});
