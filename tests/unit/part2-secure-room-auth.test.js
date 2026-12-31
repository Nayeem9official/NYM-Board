import { describe, expect, it, vi } from 'vitest';
import worker, { SignalingRoom } from '../../worker/signaling.js';
import {
  AUTH_CHALLENGE_TIMEOUT_MS,
  ROOM_CREATE_RATE_LIMIT_MAX,
} from '../../worker/constants.js';
import {
  generateHostKeypair,
  generateEd25519Keypair,
  exportPublicKeySpki,
  exportEd25519PublicKeySpki,
  signEd25519Canonical,
  signEcdsaCanonicalEnvelope,
  canonicalJson,
  sha256Hex,
} from '../../src/utils/crypto.js';
import { PeerSecurityManager } from '../../src/collaboration/peer-security.js';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { CollabSession } from '../../src/collaboration/collab-session.js';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import { getSignalingHttpUrl } from '../../src/networking/signaling-config.js';
import { buildSignedInviteLink, parseInviteInput } from '../../src/networking/room-api-client.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function createFakeSocket() {
  const listeners = new Map();
  const sent = [];
  let closed = null;
  return {
    sent,
    get closed() {
      return closed;
    },
    accept() {},
    send(data) {
      sent.push(JSON.parse(data));
    },
    close(code, reason) {
      closed = { code, reason };
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };
}

async function signedHostRequest(url, roomId, hostKeypair, action, epoch = 1, actionParams = {}) {
  const timestamp = Math.floor(Date.now() / 1000);
  const requestId = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const payloadHash = await sha256Hex(canonicalJson(actionParams));
  const envelope = { requestId, roomId, action, epoch, timestamp, payloadHash };
  const hostSignature = await signEcdsaCanonicalEnvelope(hostKeypair.privateKey, envelope);
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...envelope, actionParams, hostSignature }),
  });
}

describe('Part 2 — Worker CORS, Unlock Role Restore, Timeouts, Rate Limits & Key Endpoint', () => {
  it('handles OPTIONS preflight and exact-origin CORS headers for /api/rooms/* (never wildcard)', async () => {
    const allowedOrigin = 'https://nym-board.pages.dev';
    const env = { ALLOWED_ORIGINS: 'https://nym-board.pages.dev,https://nayeem9official.github.io' };

    const preflightOk = await worker.fetch(
      new Request('https://nym-board-signaling.nym-tech.workers.dev/api/rooms', {
        method: 'OPTIONS',
        headers: { Origin: allowedOrigin },
      }),
      env,
    );
    expect(preflightOk.status).toBe(204);
    expect(preflightOk.headers.get('Access-Control-Allow-Origin')).toBe(allowedOrigin);
    expect(preflightOk.headers.get('Vary')).toBe('Origin');

    const preflightBad = await worker.fetch(
      new Request('https://nym-board-signaling.nym-tech.workers.dev/api/rooms', {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example' },
      }),
      env,
    );
    expect(preflightBad.status).toBe(403);
    expect(preflightBad.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('returns algorithm and keySource metadata on GET /api/auth/pubkey and handles OPTIONS', async () => {
    const kp = await generateEd25519Keypair();
    const pubSpki = await exportEd25519PublicKeySpki(kp.publicKey);
    const res = await worker.fetch(
      new Request('https://nym-board-signaling.nym-tech.workers.dev/api/auth/pubkey'),
      { ED25519_PUBLIC_KEY: pubSpki },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, algorithm: 'Ed25519', keySource: 'env', serverPublicKey: pubSpki });

    const opt = await worker.fetch(
      new Request('https://nym-board-signaling.nym-tech.workers.dev/api/auth/pubkey', { method: 'OPTIONS' }),
      {},
    );
    expect(opt.status).toBe(204);
  });

  it('restores invitedRole (editor vs viewer) and epoch on active sockets when handleTriggerUnlock runs', async () => {
    const room = new SignalingRoom({}, {});
    await room._initPromise;
    const host = await generateHostKeypair(true);
    const hostPub = await exportPublicKeySpki(host.publicKey);
    const roomId = 'unlock-role-room';

    const createRes = await room.fetch(
      new Request('https://worker.test/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId, title: 'Test', hostPublicKey: hostPub }),
      }),
    );
    expect(createRes.status).toBe(200);

    const editorWs = createFakeSocket();
    const viewerWs = createFakeSocket();
    room.attachSocket('peer_editor1', editorWs, { roomId, role: 'editor', invitedRole: 'editor', epoch: 1 });
    room.attachSocket('peer_viewer1', viewerWs, { roomId, role: 'viewer', invitedRole: 'viewer', epoch: 1 });

    const lockRes = await room.fetch(
      await signedHostRequest(`https://worker.test/api/rooms/${roomId}/lockdown`, roomId, host, 'lockdown', 1, { reason: 'audit' }),
    );
    expect(lockRes.status).toBe(200);
    expect(room._sessions.get('peer_editor1').role).toBe('viewer');
    expect(room._sessions.get('peer_editor1').lockedDown).toBe(true);
    expect(room._sessions.get('peer_viewer1').role).toBe('viewer');

    const unlockRes = await room.fetch(
      await signedHostRequest(`https://worker.test/api/rooms/${roomId}/unlock`, roomId, host, 'unlock', 1, {}),
    );
    expect(unlockRes.status).toBe(200);
    const unlockJson = await unlockRes.json();

    expect(room._sessions.get('peer_editor1').role).toBe('editor');
    expect(room._sessions.get('peer_editor1').lockedDown).toBe(false);
    expect(room._sessions.get('peer_editor1').epoch).toBe(unlockJson.newEpoch);
    expect(room._sessions.get('peer_viewer1').role).toBe('viewer');
    expect(room._sessions.get('peer_viewer1').lockedDown).toBe(false);
  });

  it('closes unauthenticated WebSocket connections after AUTH_CHALLENGE_TIMEOUT_MS and revokes reserved token', async () => {
    vi.useFakeTimers();
    try {
      const room = new SignalingRoom({}, {});
      await room._initPromise;
      const ws = createFakeSocket();
      const jti = 'jti_timeout_test_001';
      room.reserveToken(jti, 'timeout-room', 'editor', 'sock_1', 'hash_1');

      room.attachSocket('peer_slow1', ws, {
        roomId: 'timeout-room',
        role: 'editor',
        epoch: 1,
        jti,
        socketId: 'sock_1',
        requirePop: true,
        peerPublicKey: 'dummy_key',
      });
      expect(room._sessions.has('peer_slow1')).toBe(true);

      vi.advanceTimersByTime(AUTH_CHALLENGE_TIMEOUT_MS + 50);
      expect(ws.closed?.code).toBe(4403);
      expect(room._sessions.has('peer_slow1')).toBe(false);
      const tokenRow = room._executeSql('SELECT status FROM consumed_tokens WHERE jti = ?', jti).one();
      expect(tokenRow?.status).toBe('REVOKED');
    } finally {
      vi.useRealTimers();
    }
  });

  it('rate-limits excessive room creation requests with HTTP 429 and Retry-After', async () => {
    const room = new SignalingRoom({}, {});
    await room._initPromise;
    const host = await generateHostKeypair(true);
    const hostPub = await exportPublicKeySpki(host.publicKey);

    let lastStatus = 200;
    let retryAfter = null;
    for (let i = 0; i <= ROOM_CREATE_RATE_LIMIT_MAX; i += 1) {
      const res = await room.handleCreateRoom(
        new Request('https://worker.test/api/rooms', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomId: `rate-room-${i}`, title: 'T', hostPublicKey: hostPub }),
        }),
      );
      lastStatus = res.status;
      retryAfter = res.headers.get('Retry-After');
    }
    expect(lastStatus).toBe(429);
    expect(Number(retryAfter)).toBeGreaterThan(0);
  });
});

describe('Part 2 — Server Public Key Pinning, Viewer-Initiator Fix & BroadcastChannel Guard', () => {
  it('pins server Ed25519 key via TOFU on first welcome and rejects mismatched keys thereafter', async () => {
    const storage = createMemoryStorage();
    const serverA = await generateEd25519Keypair();
    const pubA = await exportEd25519PublicKeySpki(serverA.publicKey);
    const serverB = await generateEd25519Keypair();
    const pubB = await exportEd25519PublicKeySpki(serverB.publicKey);
    const now = Math.floor(Date.now() / 1000);

    const mgr = new PeerSecurityManager({
      roomId: 'pin-room-1',
      peerId: 'peer_pin1',
      storage,
      indexedDB: undefined,
      serverPinScope: 'wss://nym-board-signaling.nym-tech.workers.dev',
    });

    const ticketA = {
      aud: 'nym-board-client',
      roomId: 'pin-room-1',
      peerId: 'peer_pin1',
      role: 'editor',
      epoch: 1,
      exp: now + 3600,
    };
    const sigA = await signEd25519Canonical(serverA.privateKey, ticketA);
    const first = await mgr.processWelcomePayload({
      serverTime: now,
      serverPublicKey: pubA,
      role: 'editor',
      epoch: 1,
      sessionTicket: ticketA,
      serverSignature: sigA,
    });
    expect(first.valid).toBe(true);
    expect(mgr.getServerKeyStatus()).toMatchObject({ pinned: true, source: 'tofu', serverPublicKey: pubA });

    const ticketB = { ...ticketA };
    const sigB = await signEd25519Canonical(serverB.privateKey, ticketB);
    const spoofed = await mgr.processWelcomePayload({
      serverTime: now,
      serverPublicKey: pubB,
      role: 'editor',
      epoch: 1,
      sessionTicket: ticketB,
      serverSignature: sigB,
    });
    expect(spoofed.valid).toBe(false);
    expect(spoofed.keyMismatch).toBe(true);
  });

  it('rejects welcome when explicit configured pin does not match server key', async () => {
    const serverA = await generateEd25519Keypair();
    const pubA = await exportEd25519PublicKeySpki(serverA.publicKey);
    const serverB = await generateEd25519Keypair();
    const pubB = await exportEd25519PublicKeySpki(serverB.publicKey);

    const mgr = new PeerSecurityManager({
      roomId: 'pin-room-2',
      peerId: 'peer_pin2',
      storage: createMemoryStorage(),
      indexedDB: undefined,
      pinnedServerPublicKey: pubA,
    });
    const res = await mgr.processWelcomePayload({ serverPublicKey: pubB, role: 'editor', epoch: 1 });
    expect(res.valid).toBe(false);
    expect(res.keyMismatch).toBe(true);
    expect(mgr.getServerKeyStatus().source).toBe('config');
  });

  it('has existing unlocked editor initiate WebRTC offer when a viewer joins (fixes viewer-initiator bug)', () => {
    const store = new DocStore('viewer-init-room');
    const session = new CollabSession({
      docStore: store,
      signalingConfig: { signalingUrl: '', isWorkerConfigured: false, iceServers: [], hasTurnServer: false },
      role: 'editor',
      BroadcastChannelImpl: undefined,
      PeerConnectionImpl: undefined,
    });

    const ensurePeer = vi.fn();
    const destroy = vi.fn();
    session._webrtc = { ensurePeer, destroy };
    session._handleSignalingEvent({ type: 'peer-joined', peerId: 'peer_view99', role: 'viewer' });
    expect(ensurePeer).toHaveBeenCalledWith('peer_view99', { initiator: true });

    ensurePeer.mockClear();
    session._handleSignalingEvent({ type: 'peer-joined', peerId: 'peer_edit99', role: 'editor' });
    expect(ensurePeer).toHaveBeenCalledWith('peer_edit99', { initiator: false });

    session.destroy();
    expect(destroy).toHaveBeenCalledTimes(1);
    store.destroy();
  });

  it('propagates invite, epoch, and role securityParams when switchDocStore switches rooms', () => {
    const storeA = new DocStore('switch-room-a');
    const storeB = new DocStore('switch-room-b');
    const session = new CollabSession({
      docStore: storeA,
      signalingConfig: { signalingUrl: '', isWorkerConfigured: false, iceServers: [], hasTurnServer: false },
      securityParams: { role: 'editor', pinnedServerPublicKey: 'pin-abc' },
      BroadcastChannelImpl: undefined,
      PeerConnectionImpl: undefined,
    });

    session.switchDocStore(storeB, { role: 'viewer', invite: 'signed_invite_token_123456', epoch: 4 });
    expect(session.docStore.roomId).toBe('switch-room-b');
    expect(session._securityParams).toEqual({
      role: 'viewer',
      invite: 'signed_invite_token_123456',
      epoch: 4,
      pinnedServerPublicKey: 'pin-abc',
    });
    expect(session.security.getLocalRole()).toBe('viewer');
    expect(storeB.isReadOnly()).toBe(true);

    session.destroy();
    storeA.destroy();
    storeB.destroy();
  });

  it('blocks incoming BroadcastChannel Yjs mutations while room is in lockdown', () => {
    const store = new DocStore('bc-guard-room');
    const otherStore = new DocStore('bc-guard-room');
    const events = [];
    const session = new CollabSession({
      docStore: store,
      signalingConfig: { signalingUrl: '', isWorkerConfigured: false, iceServers: [], hasTurnServer: false },
      BroadcastChannelImpl: undefined,
      PeerConnectionImpl: undefined,
      onSecurityEvent: (ev) => events.push(ev),
    });

    session.security._lockdownState = { active: true, lockdownId: 'lock_1', epoch: 1 };
    otherStore.addObject(createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_bad1', x: 0, y: 0, width: 50, height: 50 }));
    const update = otherStore.encodeState();

    session._handleIncomingMessage(
      { v: 1, type: 'yjs-update', senderId: 'peer_tab2', msgId: 'msg_1', ts: Date.now() },
      update,
      'peer_tab2',
      'broadcast',
    );
    expect(store.getObject('rect_bad1')).toBeNull();
    expect(events.some((ev) => ev.type === 'lockdown-mutation-blocked')).toBe(true);

    session.destroy();
    store.destroy();
    otherStore.destroy();
  });

  it('parses and builds signed invite links and HTTP API base URLs accurately', () => {
    expect(getSignalingHttpUrl('wss://nym-board-signaling.nym-tech.workers.dev/ws')).toBe(
      'https://nym-board-signaling.nym-tech.workers.dev',
    );
    const link = buildSignedInviteLink({
      origin: 'https://nym-board.pages.dev',
      pathname: '/',
      roomId: 'team-alpha',
      role: 'viewer',
      inviteToken: 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
      epoch: 3,
    });
    const parsed = parseInviteInput(link);
    expect(parsed.valid).toBe(true);
    expect(parsed.roomId).toBe('team-alpha');
    expect(parsed.role).toBe('viewer');
    expect(parsed.securityParams).toEqual({
      role: 'viewer',
      invite: 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
      epoch: 3,
    });
  });
});
