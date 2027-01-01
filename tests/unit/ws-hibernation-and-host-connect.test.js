import { describe, expect, it, vi } from 'vitest';
import { SignalingRoom } from '../../worker/signaling.js';
import { PeerSecurityManager, HostKeyStore } from '../../src/collaboration/peer-security.js';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { CollabSession } from '../../src/collaboration/collab-session.js';
import {
  bytesToBase64Url,
  exportEd25519PublicKeySpki,
  exportPublicKeySpki,
  generateEd25519Keypair,
  generateHostKeypair,
  generateSessionKeypair,
  signEcdsaCanonicalEnvelope,
  utf8ToBytes,
} from '../../src/utils/crypto.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function createHibernatingState() {
  const accepted = new Map();
  const kv = new Map();
  return {
    _accepted: accepted,
    acceptWebSocket(ws, tags = []) {
      accepted.set(ws, { ws, tags });
    },
    getWebSockets() {
      return Array.from(accepted.keys()).filter((ws) => !ws.closed);
    },
    storage: {
      async get(key) {
        return kv.get(key);
      },
      async put(key, val) {
        kv.set(key, val);
      },
      setAlarm() {},
    },
  };
}

function createHibernatingWsPair() {
  const makeSide = () => {
    const sent = [];
    let attachment = null;
    let closed = null;
    const listeners = new Map();
    return {
      readyState: 1,
      sent,
      get closed() {
        return closed;
      },
      serializeAttachment(data) {
        attachment = structuredClone(data);
      },
      deserializeAttachment() {
        return attachment ? structuredClone(attachment) : null;
      },
      send(raw) {
        sent.push(JSON.parse(raw));
      },
      close(code, reason) {
        closed = { code, reason };
        this.readyState = 3;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
    };
  };
  const client = makeSide();
  const server = makeSide();
  return {
    0: client,
    1: server,
    client,
    server,
  };
}

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe('Live WebSocket Hibernation Resumption, Host Auto-Connect & Server Key Pinning', () => {
  it('supports pre-auth challenge recovery, host-signed invite PoP, and Ed25519 sessionTicket resumption on /ws', async () => {
    const state = createHibernatingState();
    let activePair = null;
    class PairImpl {
      constructor() {
        activePair = createHibernatingWsPair();
        return activePair;
      }
    }

    const room = new SignalingRoom(state, { WebSocketPairImpl: PairImpl });
    await room._initPromise;

    const roomId = 'host-hibernation-room';
    const host = await generateHostKeypair(true);
    const hostPub = await exportPublicKeySpki(host.publicKey);
    const createRes = await room.fetch(
      new Request('https://nym-board-signaling.nym-tech.workers.dev/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId, title: 'Hibernation Board', hostPublicKey: hostPub }),
      }),
    );
    expect(createRes.status).toBe(200);

    const peerKp = await generateSessionKeypair();
    const peerPub = await exportPublicKeySpki(peerKp.publicKey);
    const peerId = 'peer_host_ws_1';

    // 1. Unauthenticated WS without invite or ticket MUST remain 401
    const unauthRes = await room.fetch(
      new Request(
        `https://nym-board-signaling.nym-tech.workers.dev/ws?room=${roomId}&peerId=${peerId}&pubkey=${encodeURIComponent(peerPub)}`,
        { headers: { Upgrade: 'websocket' } },
      ),
    );
    expect(unauthRes.status).toBe(401);

    // 2. Host mints offline host-signed invite via PeerSecurityManager and connects
    const clientSec = new PeerSecurityManager({
      roomId,
      peerId,
      storage: createMemoryStorage(),
      indexedDB: undefined,
    });
    const hostInvite = await clientSec.createHostSignedInvite(host, {
      role: 'editor',
      ttlSeconds: 3600,
      epoch: 1,
    });

    const connectRes = await room.fetch(
      new Request(
        `https://nym-board-signaling.nym-tech.workers.dev/ws?room=${roomId}&peerId=${peerId}&pubkey=${encodeURIComponent(peerPub)}&epoch=1&invite=${encodeURIComponent(hostInvite.inviteToken)}`,
        { headers: { Upgrade: 'websocket' } },
      ),
    );
    expect(connectRes.status).toBe(101);
    const ws1 = activePair.server;
    expect(ws1.sent[0].type).toBe('auth-challenge');

    // Simulate hibernation wakeup: clear in-memory _sessions map!
    room._sessions.clear();

    // Pre-auth auth-challenge-request safely re-emits auth-challenge without 4403
    await room.webSocketMessage(ws1, JSON.stringify({ type: 'auth-challenge-request' }));
    expect(ws1.sent[1].type).toBe('auth-challenge');
    expect(ws1.sent[1].challengeNonce).toBe(ws1.sent[0].challengeNonce);
    expect(ws1.closed).toBeNull();

    // Pre-auth ping still closes 4403 (verify on separate check using wrong message type won't close, ping DOES close 4403)
    const chal = ws1.sent[1];
    const popSig = await signEcdsaCanonicalEnvelope(peerKp.privateKey, {
      challenge: `NYM_CHALLENGE:${chal.challengeNonce}:${chal.sessionId}`,
    });
    await room.webSocketMessage(ws1, JSON.stringify({ type: 'auth-challenge-response', signature: popSig }));

    const welcomeMsg = ws1.sent.find((m) => m.type === 'welcome');
    expect(welcomeMsg).toBeTruthy();
    expect(welcomeMsg.role).toBe('editor');
    expect(welcomeMsg.sessionTicket.jti).toBe(hostInvite.invite.jti);

    // 3. Replaying the same single-use invite MUST fail 409
    const replayRes = await room.fetch(
      new Request(
        `https://nym-board-signaling.nym-tech.workers.dev/ws?room=${roomId}&peerId=${peerId}&pubkey=${encodeURIComponent(peerPub)}&epoch=1&invite=${encodeURIComponent(hostInvite.inviteToken)}`,
        { headers: { Upgrade: 'websocket' } },
      ),
    );
    expect(replayRes.status).toBe(409);

    // 4. Resuming with Ed25519-signed sessionTicket MUST succeed & enforce PoP
    const ticketEnvelope = bytesToBase64Url(
      utf8ToBytes(
        JSON.stringify({
          ticket: welcomeMsg.sessionTicket,
          serverSignature: welcomeMsg.serverSignature,
        }),
      ),
    );
    const resumeRes = await room.fetch(
      new Request(
        `https://nym-board-signaling.nym-tech.workers.dev/ws?room=${roomId}&peerId=${peerId}&pubkey=${encodeURIComponent(peerPub)}&epoch=1&ticket=${encodeURIComponent(ticketEnvelope)}`,
        { headers: { Upgrade: 'websocket' } },
      ),
    );
    expect(resumeRes.status).toBe(101);
    const ws2 = activePair.server;
    expect(ws2.sent[0].type).toBe('auth-challenge');

    const popSig2 = await signEcdsaCanonicalEnvelope(peerKp.privateKey, {
      challenge: `NYM_CHALLENGE:${ws2.sent[0].challengeNonce}:${ws2.sent[0].sessionId}`,
    });
    await room.webSocketMessage(ws2, JSON.stringify({ type: 'auth-challenge-response', signature: popSig2 }));
    const welcome2 = ws2.sent.find((m) => m.type === 'welcome');
    expect(welcome2).toBeTruthy();
    expect(welcome2.sessionTicket.jti).toBe(hostInvite.invite.jti);

    // 5. Resuming with a DIFFERENT peerPublicKey MUST fail 401
    const impostorKp = await generateSessionKeypair();
    const impostorPub = await exportPublicKeySpki(impostorKp.publicKey);
    const impostorRes = await room.fetch(
      new Request(
        `https://nym-board-signaling.nym-tech.workers.dev/ws?room=${roomId}&peerId=${peerId}&pubkey=${encodeURIComponent(impostorPub)}&epoch=1&ticket=${encodeURIComponent(ticketEnvelope)}`,
        { headers: { Upgrade: 'websocket' } },
      ),
    );
    expect(impostorRes.status).toBe(401);

    // 6. Revoking epoch MUST invalidate the old sessionTicket immediately (401)
    const nowSec = Math.floor(Date.now() / 1000);
    const reqId = `req_rev_${nowSec}`;
    const payloadHash = await (async () => {
      const { canonicalJson, sha256Hex } = await import('../../src/utils/crypto.js');
      return sha256Hex(canonicalJson({}));
    })();
    const revEnv = { requestId: reqId, roomId, action: 'revoke_epoch', epoch: 1, timestamp: nowSec, payloadHash };
    const revSig = await signEcdsaCanonicalEnvelope(host.privateKey, revEnv);
    const revRes = await room.fetch(
      new Request(`https://nym-board-signaling.nym-tech.workers.dev/api/rooms/${roomId}/actions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...revEnv, actionParams: {}, hostSignature: revSig }),
      }),
    );
    expect(revRes.status).toBe(200);

    const revokedTicketRes = await room.fetch(
      new Request(
        `https://nym-board-signaling.nym-tech.workers.dev/ws?room=${roomId}&peerId=${peerId}&pubkey=${encodeURIComponent(peerPub)}&ticket=${encodeURIComponent(ticketEnvelope)}`,
        { headers: { Upgrade: 'websocket' } },
      ),
    );
    expect(revokedTicketRes.status).toBe(401);
  });

  it('pins fetched server public key via verifyAndPinServerPublicKey and deletes host keys cleanly', async () => {
    const serverA = await generateEd25519Keypair();
    const pubA = await exportEd25519PublicKeySpki(serverA.publicKey);
    const serverB = await generateEd25519Keypair();
    const pubB = await exportEd25519PublicKeySpki(serverB.publicKey);

    const mgr = new PeerSecurityManager({
      roomId: 'pubkey-pin-test',
      peerId: 'peer_pin_check',
      storage: createMemoryStorage(),
      indexedDB: undefined,
      serverPinScope: 'wss://nym-board-signaling.nym-tech.workers.dev',
    });

    const first = mgr.verifyAndPinServerPublicKey(pubA);
    expect(first).toMatchObject({ valid: true, pinned: true, source: 'tofu', serverPublicKey: pubA });

    const repeat = mgr.verifyAndPinServerPublicKey(pubA);
    expect(repeat).toMatchObject({ valid: true, pinned: true, source: 'tofu' });

    const spoof = mgr.verifyAndPinServerPublicKey(pubB);
    expect(spoof.valid).toBe(false);
    expect(spoof.keyMismatch).toBe(true);

    const keystore = new HostKeyStore(undefined);
    const hostKp = await generateHostKeypair(false);
    await keystore.saveHostKeypair('pubkey-pin-test', hostKp);
    expect(await keystore.getHostKeypair('pubkey-pin-test')).toBe(hostKp);
    await keystore.deleteHostKeypair('pubkey-pin-test');
    expect(await keystore.getHostKeypair('pubkey-pin-test')).toBeNull();
  });

  it('CollabSession skips unauthenticated /ws attempts, connects cleanly once hostKeypair is set, and reconnects using sessionTicket', async () => {
    const sockets = [];
    class FakeClientWebSocket {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.sent = [];
        this.listeners = new Map();
        sockets.push(this);
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(fn);
      }
      removeEventListener(type, fn) {
        this.listeners.get(type)?.delete(fn);
      }
      send(raw) {
        this.sent.push(JSON.parse(raw));
      }
      close(code = 1000, reason = '') {
        this.readyState = 3;
        this._emit('close', { code, reason });
      }
      _open() {
        this.readyState = 1;
        this._emit('open', {});
      }
      _receive(obj) {
        this._emit('message', { data: JSON.stringify(obj) });
      }
      _emit(type, ev) {
        for (const fn of this.listeners.get(type) || []) {
          fn(ev);
        }
      }
    }

    const state = createHibernatingState();
    let serverPair = null;
    class ServerPairImpl {
      constructor() {
        serverPair = createHibernatingWsPair();
        return serverPair;
      }
    }
    const room = new SignalingRoom(state, { WebSocketPairImpl: ServerPairImpl });
    await room._initPromise;

    const roomId = 'collab-host-flow';
    const host = await generateHostKeypair(true);
    const hostPub = await exportPublicKeySpki(host.publicKey);
    await room.fetch(
      new Request('https://nym-board-signaling.nym-tech.workers.dev/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId, title: 'Live Room', hostPublicKey: hostPub }),
      }),
    );

    const store = new DocStore(roomId);
    const statuses = [];
    const session = new CollabSession({
      docStore: store,
      signalingConfig: {
        signalingUrl: 'wss://nym-board-signaling.nym-tech.workers.dev',
        isWorkerConfigured: true,
        iceServers: [],
        hasTurnServer: false,
      },
      WebSocketImpl: FakeClientWebSocket,
      BroadcastChannelImpl: undefined,
      PeerConnectionImpl: undefined,
      onStatusChange: (s) => statuses.push(s),
    });

    await flushMicrotasks();
    // No invite, no hostKey -> MUST NOT spam unauthenticated /ws requests!
    expect(sockets.length).toBe(0);
    expect(session.getStatus().authRequired).toBe(true);
    expect(session.getStatus().label).toBe('Host setup needed');
    expect(session.getStatus().lastError).toBeNull();

    // Simulate clicking Register as Host -> setHostKeypair connects immediately
    session.setHostKeypair(host, { connect: true });
    await vi.waitFor(() => {
      expect(sockets.length).toBe(1);
    });

    const clientWs = sockets[0];
    expect(clientWs.url).toContain('invite=');

    // Bridge clientWs <-> DO room.fetch!
    const upgradeRes = await room.fetch(
      new Request(clientWs.url.replace(/^wss:/, 'https:'), {
        headers: { Upgrade: 'websocket' },
      }),
    );
    expect(upgradeRes.status).toBe(101);
    const serverWs = serverPair.server;

    clientWs._open();
    // Opened WS before PoP welcome MUST show 'Authenticating…', NOT 'Room ready'
    expect(session.getStatus().mode).toBe('connecting');
    expect(session.getStatus().label).toBe('Authenticating…');

    // Deliver server's auth-challenge to client, then forward response to server DO
    clientWs._receive(serverWs.sent[0]);
    await vi.waitFor(() => {
      expect(clientWs.sent.some((m) => m.type === 'auth-challenge-response')).toBe(true);
    });
    const challengeResp = clientWs.sent.find((m) => m.type === 'auth-challenge-response');
    await room.webSocketMessage(serverWs, JSON.stringify(challengeResp));

    const welcomeFrame = serverWs.sent.find((m) => m.type === 'welcome');
    expect(welcomeFrame).toBeTruthy();
    clientWs._receive(welcomeFrame);

    await vi.waitFor(() => {
      expect(session.getStatus().mode).toBe('connected');
      expect(session.security.getSessionTicketEnvelope()).not.toBe('');
    });
    expect(session.getStatus().label).toBe('Room ready');
    expect(session.security.getServerKeyStatus().pinned).toBe(true);

    // Simulate unexpected WebSocket disconnect (code 1006) -> reconnect MUST send ticket= instead of replaying invite=!
    clientWs._emit('close', { code: 1006, reason: 'Drop' });
    await vi.waitFor(
      () => {
        expect(sockets.length).toBe(2);
      },
      { timeout: 4000 },
    );
    expect(sockets[1].url).toContain('ticket=');
    expect(sockets[1].url).not.toContain('invite=');

    session.destroy();
    store.destroy();
  });
});
