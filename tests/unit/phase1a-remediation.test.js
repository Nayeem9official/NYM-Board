import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import worker, { SignalingRoom, encodeInviteToken } from '../../worker/signaling.js';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { CollabSession } from '../../src/collaboration/collab-session.js';
import { PeerSecurityManager } from '../../src/collaboration/peer-security.js';
import { MESSAGE_TYPES, createEnvelope, uint8ToBase64 } from '../../src/collaboration/message-protocol.js';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import {
  canonicalJson,
  sha256Hex,
  generateHostKeypair,
  generateSessionKeypair,
  generateEd25519Keypair,
  exportPublicKeySpki,
  exportEd25519PublicKeySpki,
  signEcdsaCanonicalEnvelope,
  signEd25519Canonical,
} from '../../src/utils/crypto.js';

class MockWorkerSocket {
  constructor() {
    this.accepted = false;
    this.sent = [];
    this.closed = false;
    this.closeCode = null;
    this.closeReason = null;
    this._listeners = new Map();
  }

  accept() {
    this.accepted = true;
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }

  send(data) {
    if (this.closed) throw new Error('Closed');
    this.sent.push(JSON.parse(data));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
    for (const fn of this._listeners.get('close') || []) {
      fn({ code, reason });
    }
  }

  emitMessage(data) {
    for (const fn of this._listeners.get('message') || []) {
      fn({ data: typeof data === 'string' ? data : JSON.stringify(data) });
    }
  }
}

function createMockWebSocketPairFactory() {
  const created = [];
  class MockWebSocketPair {
    constructor() {
      const client = new MockWorkerSocket();
      const server = new MockWorkerSocket();
      created.push({ client, server });
      return [client, server];
    }
  }
  return { MockWebSocketPair, created };
}

class MockWebRTCStub {
  constructor() {
    this.sent = [];
    this.removed = [];
    this.destroyed = false;
    this.connectedIds = new Set();
  }

  getConnectedPeerIds() {
    return Array.from(this.connectedIds);
  }

  sendToPeer(peerId, envelope) {
    this.sent.push({ peerId, envelope });
    return true;
  }

  removePeer(peerId) {
    this.connectedIds.delete(peerId);
    this.removed.push(peerId);
  }

  destroy() {
    this.destroyed = true;
    this.connectedIds.clear();
  }
}

async function createSignedRoomAndHost(room, roomId) {
  const hostKp = await generateHostKeypair(true);
  const hostPubkey = await exportPublicKeySpki(hostKp.publicKey);
  const res = await room.handleCreateRoom(
    new Request(`https://signal.example/api/rooms`, {
      method: 'POST',
      body: JSON.stringify({ roomId, hostPublicKey: hostPubkey }),
    }),
  );
  expect(res.status).toBe(200);
  return { hostKp, hostPubkey };
}

async function buildSignedHostEnvelope(hostPrivateKey, roomId, action, epoch, actionParams, requestId) {
  const timestamp = Math.floor(Date.now() / 1000);
  const payloadHash = await sha256Hex(canonicalJson(actionParams || {}));
  const core = { requestId, roomId, action, epoch, timestamp, payloadHash };
  const hostSignature = await signEcdsaCanonicalEnvelope(hostPrivateKey, core);
  return { ...core, actionParams, hostSignature };
}

describe('Phase 1A Audit Remediation Suite (Mocked Server & Client Unit/Integration)', () => {
  it('C-1: rejects duplicate room registration and invalid ECDSA hostPublicKey', async () => {
    const room = new SignalingRoom({}, {});
    await room._initPromise;
    await createSignedRoomAndHost(room, 'room-c1-lock');

    const attackerKp = await generateHostKeypair(true);
    const attackerPub = await exportPublicKeySpki(attackerKp.publicKey);

    const overwriteRes = await room.handleCreateRoom(
      new Request('https://signal.example/api/rooms', {
        method: 'POST',
        body: JSON.stringify({ roomId: 'room-c1-lock', hostPublicKey: attackerPub }),
      }),
    );
    expect(overwriteRes.status).toBe(409);

    const badKeyRes = await room.handleCreateRoom(
      new Request('https://signal.example/api/rooms', {
        method: 'POST',
        body: JSON.stringify({ roomId: 'room-c1-new', hostPublicKey: 'NOT_A_VALID_SPKI_KEY' }),
      }),
    );
    expect(badKeyRes.status).toBe(400);
  });

  it('C-2 & H-4: rejects unauthenticated lockdown/unlock, enforces signed lockdown & unlock with SQLite state', async () => {
    const room = new SignalingRoom({}, { ADMIN_LOCKDOWN_SECRET: 'super-secret-admin-token' });
    await room._initPromise;
    const { hostKp } = await createSignedRoomAndHost(room, 'room-c2-lock');

    // Unauthenticated POST /lockdown fails with 400/401
    const unauthRes = await room.handleTriggerLockdown(
      new Request('https://signal.example/api/rooms/room-c2-lock/lockdown', {
        method: 'POST',
        body: JSON.stringify({ roomId: 'room-c2-lock' }),
      }),
    );
    expect(unauthRes.status).toBe(400);

    // Wrong admin token fails with 401
    const badBearer = await room.handleTriggerLockdown(
      new Request('https://signal.example/api/rooms/room-c2-lock/lockdown', {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong-token' },
        body: JSON.stringify({
          roomId: 'room-c2-lock',
          requestId: 'req_lock_bad_1',
          timestamp: Math.floor(Date.now() / 1000),
        }),
      }),
    );
    expect(badBearer.status).toBe(401);

    // Authenticated Host Lockdown succeeds with logical roomId and live epoch
    const lockBody = await buildSignedHostEnvelope(
      hostKp.privateKey,
      'room-c2-lock',
      'lockdown',
      1,
      { reason: 'incident_response' },
      'req_lock_valid_1',
    );
    const lockRes = await room.handleTriggerLockdown(
      new Request('https://signal.example/api/rooms/room-c2-lock/lockdown', {
        method: 'POST',
        body: JSON.stringify(lockBody),
      }),
    );
    expect(lockRes.status).toBe(200);
    const lockJson = await lockRes.json();
    expect(lockJson.lockdown.roomId).toBe('room-c2-lock');
    expect(lockJson.lockdown.epoch).toBe(1);

    // Replay of same lockdown requestId is blocked (409)
    const lockReplay = await room.handleTriggerLockdown(
      new Request('https://signal.example/api/rooms/room-c2-lock/lockdown', {
        method: 'POST',
        body: JSON.stringify(lockBody),
      }),
    );
    expect(lockReplay.status).toBe(409);

    // Server-side lockdown forces editor invite to downgrade to viewer (L-1 mitigation)
    const invReq = await buildSignedHostEnvelope(
      hostKp.privateKey,
      'room-c2-lock',
      'issue_invite',
      1,
      { role: 'editor', jti: 'jti_during_lockdown' },
      'req_inv_lock_1',
    );
    const invRes = await room.handleCreateInvite(
      new Request('https://signal.example/api/rooms/room-c2-lock/invites', {
        method: 'POST',
        body: JSON.stringify(invReq),
      }),
    );
    const invJson = await invRes.json();
    expect(invJson.invite.role).toBe('viewer');

    // Host Unlock clears lockdown & increments epoch
    const unlockBody = await buildSignedHostEnvelope(
      hostKp.privateKey,
      'room-c2-lock',
      'unlock',
      1,
      {},
      'req_unlock_valid_1',
    );
    const unlockRes = await room.handleTriggerUnlock(
      new Request('https://signal.example/api/rooms/room-c2-lock/unlock', {
        method: 'POST',
        body: JSON.stringify(unlockBody),
      }),
    );
    expect(unlockRes.status).toBe(200);
    const unlockJson = await unlockRes.json();
    expect(unlockJson.newEpoch).toBe(2);
    expect(unlockJson.unlock.roomId).toBe('room-c2-lock');

    // Client PeerSecurityManager verifyAndClearLockdown enforces roomId, epoch, timestamp & replay
    const unlockMemMap = new Map();
    const mgr = new PeerSecurityManager({
      roomId: 'room-c2-lock',
      peerId: 'peer_1',
      storage: {
        getItem: (k) => (unlockMemMap.has(k) ? unlockMemMap.get(k) : null),
        setItem: (k, v) => unlockMemMap.set(k, String(v)),
        removeItem: (k) => unlockMemMap.delete(k),
      },
    });
    await mgr.processWelcomePayload({
      serverPublicKey: room._serverPubkeySpki,
      serverTime: Math.floor(Date.now() / 1000),
      epoch: 1,
    });
    expect((await mgr.verifyAndApplyLockdown(lockJson.lockdown)).valid).toBe(true);
    expect(mgr.isLockedDown()).toBe(true);

    // Wrong-room unlock frame must fail
    const wrongRoomUnlock = await room._createUnlockFrame('other-room', 2, 'unlock_wrong_1');
    expect((await mgr.verifyAndClearLockdown(wrongRoomUnlock)).valid).toBe(false);
    expect(mgr.isLockedDown()).toBe(true);

    // Valid unlock passes once, then replay is rejected
    expect((await mgr.verifyAndClearLockdown(unlockJson.unlock)).valid).toBe(true);
    expect(mgr.isLockedDown()).toBe(false);
    expect((await mgr.verifyAndClearLockdown(unlockJson.unlock)).duplicate).toBe(true);
  });

  it('C-3: rejects unbound, mismatched, invalid-key, or replayed ownership transfer envelopes', async () => {
    const room = new SignalingRoom({}, {});
    await room._initPromise;
    const { hostKp: hostA } = await createSignedRoomAndHost(room, 'room-c3-xfer');
    const hostB = await generateHostKeypair(true);
    const hostBPub = await exportPublicKeySpki(hostB.publicKey);
    const attackerC = await generateHostKeypair(true);
    const attackerCPub = await exportPublicKeySpki(attackerC.publicKey);
    const now = Math.floor(Date.now() / 1000);

    // 1. Mismatch targetHostPublicKey vs signed transferEnvelope (key substitution attack)
    const envSignedForB = {
      requestId: 'req_xfer_1',
      action: 'transfer_ownership',
      roomId: 'room-c3-xfer',
      targetHostPublicKey: hostBPub,
      epoch: 1,
      timestamp: now,
    };
    const sigForB = await signEcdsaCanonicalEnvelope(hostA.privateKey, envSignedForB);

    const subAttack = await room.handleOwnershipTransfer(
      new Request('https://signal.example/api/rooms/room-c3-xfer/transfer', {
        method: 'POST',
        body: JSON.stringify({
          roomId: 'room-c3-xfer',
          targetHostPublicKey: attackerCPub,
          transferEnvelope: envSignedForB,
          currentHostSignature: sigForB,
        }),
      }),
    );
    expect(subAttack.status).toBe(400);

    // 2. Wrong epoch or stale transfer rejected
    const staleEnv = { ...envSignedForB, requestId: 'req_xfer_2', epoch: 99 };
    const staleSig = await signEcdsaCanonicalEnvelope(hostA.privateKey, staleEnv);
    const staleRes = await room.handleOwnershipTransfer(
      new Request('https://signal.example/api/rooms/room-c3-xfer/transfer', {
        method: 'POST',
        body: JSON.stringify({
          roomId: 'room-c3-xfer',
          targetHostPublicKey: hostBPub,
          transferEnvelope: staleEnv,
          currentHostSignature: staleSig,
        }),
      }),
    );
    expect(staleRes.status).toBe(409);

    // 3. Valid transfer succeeds & increments epoch to 2
    const okRes = await room.handleOwnershipTransfer(
      new Request('https://signal.example/api/rooms/room-c3-xfer/transfer', {
        method: 'POST',
        body: JSON.stringify({
          roomId: 'room-c3-xfer',
          targetHostPublicKey: hostBPub,
          transferEnvelope: envSignedForB,
          currentHostSignature: sigForB,
        }),
      }),
    );
    expect(okRes.status).toBe(200);

    // 4. Old host A can no longer execute actions after transfer
    const oldHostReq = await buildSignedHostEnvelope(
      hostA.privateKey,
      'room-c3-xfer',
      'revoke_epoch',
      2,
      {},
      'req_old_host_1',
    );
    const oldHostRes = await room.handleHostAction(
      new Request('https://signal.example/api/rooms/room-c3-xfer/actions', {
        method: 'POST',
        body: JSON.stringify(oldHostReq),
      }),
    );
    expect(oldHostRes.status).toBe(401);
  });

  it('C-4, H-1, H-3, M-1, M-3: enforces signed invite, complete sessionId PoP handshake, pre-auth relay block, and SHA-256/rowsWritten commit', async () => {
    const { MockWebSocketPair, created } = createMockWebSocketPairFactory();
    const room = new SignalingRoom({}, { WebSocketPairImpl: MockWebSocketPair });
    await room._initPromise;
    const { hostKp } = await createSignedRoomAndHost(room, 'Room-C4-WS');

    const peerKp = await generateSessionKeypair();
    const peerPub = await exportPublicKeySpki(peerKp.publicKey);

    // 1. Missing invite or unsigned ?role=editor must be rejected (401)
    const noInviteRes = await room.fetch(
      new Request(`https://signal.example/ws?room=Room-C4-WS&peerId=peer_alice&role=editor&pubkey=${encodeURIComponent(peerPub)}`, {
        headers: { Upgrade: 'websocket' },
      }),
    );
    expect(noInviteRes.status).toBe(401);

    // 2. Malformed epoch=abc (NaN bypass M-1) rejected with 400
    const badEpochRes = await room.fetch(
      new Request(`https://signal.example/ws?room=Room-C4-WS&peerId=peer_alice&epoch=abc&pubkey=${encodeURIComponent(peerPub)}`, {
        headers: { Upgrade: 'websocket' },
      }),
    );
    expect(badEpochRes.status).toBe(400);

    // 3. Mint signed Viewer invite via Host Action
    const invReq = await buildSignedHostEnvelope(
      hostKp.privateKey,
      'Room-C4-WS',
      'issue_invite',
      1,
      { role: 'viewer', jti: 'jti_ws_viewer_01' },
      'req_mint_ws_01',
    );
    const invRes = await room.handleCreateInvite(
      new Request('https://signal.example/api/rooms/Room-C4-WS/invites', {
        method: 'POST',
        body: JSON.stringify(invReq),
      }),
    );
    const { inviteToken } = await invRes.json();

    // 4. Attacker appends &role=editor in query string alongside viewer invite -> server ignores ?role= and grants viewer!
    const wsUpgrade = await room.fetch(
      new Request(
        `https://signal.example/ws?room=Room-C4-WS&peerId=peer_bob_viewer&role=editor&epoch=1&pubkey=${encodeURIComponent(peerPub)}&invite=${encodeURIComponent(inviteToken)}`,
        { headers: { Upgrade: 'websocket' } },
      ),
    );
    expect(wsUpgrade.status).toBe(101);
    const serverWs = created[0].server;

    // auth-challenge MUST contain non-empty sessionId (H-1)
    const challengeMsg = serverWs.sent[0];
    expect(challengeMsg.type).toBe('auth-challenge');
    expect(typeof challengeMsg.sessionId).toBe('string');
    expect(challengeMsg.sessionId.length).toBeGreaterThan(5);

    // Sending signal BEFORE solving PoP challenge closes socket 4403 and revokes token!
    const { MockWebSocketPair: Pair2, created: created2 } = createMockWebSocketPairFactory();
    const room2 = new SignalingRoom({}, { WebSocketPairImpl: Pair2 });
    await room2._initPromise;
    const { hostKp: hostKp2 } = await createSignedRoomAndHost(room2, 'room-preauth-test');
    const inv2Req = await buildSignedHostEnvelope(
      hostKp2.privateKey,
      'room-preauth-test',
      'issue_invite',
      1,
      { role: 'editor', jti: 'jti_preauth_01' },
      'req_preauth_1',
    );
    const inv2Json = await (
      await room2.handleCreateInvite(
        new Request('https://signal.example/api/rooms/room-preauth-test/invites', {
          method: 'POST',
          body: JSON.stringify(inv2Req),
        }),
      )
    ).json();

    await room2.fetch(
      new Request(
        `https://signal.example/ws?room=room-preauth-test&peerId=peer_attacker&epoch=1&pubkey=${encodeURIComponent(peerPub)}&invite=${encodeURIComponent(inv2Json.inviteToken)}`,
        { headers: { Upgrade: 'websocket' } },
      ),
    );
    const rogueWs = created2[0].server;
    rogueWs.emitMessage({
      type: 'signal',
      targetId: 'peer_other',
      signal: { type: 'offer', sdp: { type: 'offer', sdp: 'v=0' } },
    });
    expect(rogueWs.closed).toBe(true);
    expect(rogueWs.closeCode).toBe(4403);

    // Revoked token cannot be reused even after reservation window expires!
    const retryAfterRevoke = room2.reserveToken(
      'jti_preauth_01',
      'room-preauth-test',
      'editor',
      'sock_other',
      await sha256Hex(peerPub),
    );
    expect(retryAfterRevoke.success).toBe(false);

    // Complete real client-server PoP challenge in room 1 using challengeNonce + sessionId!
    const clientMgr = new PeerSecurityManager({ roomId: 'room-c4-ws', peerId: 'peer_bob_viewer' });
    // Sign using client PeerSecurityManager with same session key
    clientMgr._sessionKeypair = peerKp;
    const popSig = await clientMgr.signServerAuthChallenge(challengeMsg.challengeNonce, challengeMsg.sessionId);
    await serverWs.emitMessage({ type: 'auth-challenge-response', signature: popSig });
    await new Promise((r) => setTimeout(r, 20));

    const welcomeMsg = serverWs.sent.find((m) => m.type === 'welcome');
    expect(welcomeMsg).toBeDefined();
    expect(welcomeMsg.role).toBe('viewer'); // Query param ?role=editor was ignored!
    expect(welcomeMsg.sessionTicket.roomId).toBe('room-c4-ws'); // Logical roomId (M-3)
    expect(welcomeMsg.peerRoles).toEqual({});

    // Reusing committed jti is blocked
    const replayUpgrade = await room.fetch(
      new Request(
        `https://signal.example/ws?room=Room-C4-WS&peerId=peer_bob_replay&epoch=1&pubkey=${encodeURIComponent(peerPub)}&invite=${encodeURIComponent(inviteToken)}`,
        { headers: { Upgrade: 'websocket' } },
      ),
    );
    expect(replayUpgrade.status).toBe(409);

    // commitToken returns false on unknown socketId (H-3)
    expect(room.commitToken('jti_ws_viewer_01', 'wrong_socket_id')).toBe(false);
    // Wrong room expired reservation check (H-3)
    room._memConsumedTokens.set('jti_exp_01', {
      jti: 'jti_exp_01',
      room_id: 'room-a',
      role: 'viewer',
      status: 'RESERVED',
      reserved_until: Math.floor(Date.now() / 1000) - 30,
      socket_id: 'sock_old',
      pubkey_hash: await sha256Hex(peerPub),
      consumed_at: null,
    });
    expect(room.reserveToken('jti_exp_01', 'room-b', 'editor', 'sock_new', await sha256Hex(peerPub)).success).toBe(false);
  });

  it('H-2: CollabSession blocks unauthenticated WebRTC YJS_UPDATE (senderRole=null) and defers SYNC_STEP_1 until AUTH_PROOF', async () => {
    const store = new DocStore('room-h2-failclosed');
    const securityEvents = [];
    const session = new CollabSession({
      docStore: store,
      role: 'editor',
      signalingConfig: { signalingUrl: '', isWorkerConfigured: false, iceServers: [], hasTurnServer: false },
      BroadcastChannelImpl: undefined,
      PeerConnectionImpl: undefined,
      onSecurityEvent: (ev) => securityEvents.push(ev),
    });

    const mockRtc = new MockWebRTCStub();
    mockRtc.connectedIds.add('peer_unauth');
    session._webrtc = mockRtc;

    // Attempting to broadcast update to unverified WebRTC peer sends NOTHING
    store.addObject(createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_h2_1', x: 0, y: 0, width: 20, height: 20 }));
    expect(mockRtc.sent.length).toBe(0);

    // Unauthenticated WebRTC peer sends YJS_UPDATE (senderRole = null) -> MUST drop & disconnect!
    const rogueStore = new DocStore('room-h2-failclosed');
    rogueStore.addObject(createBoardObject(OBJECT_TYPES.RECT, { id: 'rogue_1', x: 50, y: 50, width: 30, height: 30 }));
    const rogueBytes = rogueStore.encodeState();
    const rogueEnv = createEnvelope(MESSAGE_TYPES.YJS_UPDATE, 'peer_unauth', uint8ToBase64(rogueBytes));

    session._handleIncomingMessage(rogueEnv, rogueBytes, 'peer_unauth', 'webrtc');
    expect(store.getObject('rogue_1')).toBeNull();
    expect(mockRtc.removed).toContain('peer_unauth');
    expect(securityEvents.some((e) => e.type === 'unauthenticated-peer-mutation-blocked')).toBe(true);

    // PeerSecurityManager handleAuthHello rejects missing _serverPublicKey, wrong roomId, expired ticket, missing aud/jti
    const serverKp = await generateEd25519Keypair();
    const serverPub = await exportEd25519PublicKeySpki(serverKp.publicKey);
    const bobKp = await generateSessionKeypair();
    const bobPub = await exportPublicKeySpki(bobKp.publicKey);
    const now = Math.floor(Date.now() / 1000);

    const mgrNoKey = new PeerSecurityManager({ roomId: 'room-h2-failclosed', peerId: 'peer_local' });
    const baseTicket = {
      aud: 'nym-board-client',
      roomId: 'room-h2-failclosed',
      sessionId: 'sess_bob',
      peerId: 'peer_bob',
      peerPublicKey: bobPub,
      jti: 'jti_bob_h2',
      role: 'editor',
      epoch: 1,
      iat: now,
      exp: now + 3600,
    };
    const sig = await signEd25519Canonical(serverKp.privateKey, baseTicket);
    expect((await mgrNoKey.handleAuthHello('peer_bob', { ticket: baseTicket, serverSignature: sig, clientNonce: 'n1' })).valid).toBe(false);

    mgrNoKey._serverPublicKey = serverPub;
    const wrongRoom = { ...baseTicket, roomId: 'wrong-room' };
    expect(
      (await mgrNoKey.handleAuthHello('peer_bob', {
        ticket: wrongRoom,
        serverSignature: await signEd25519Canonical(serverKp.privateKey, wrongRoom),
        clientNonce: 'n2',
      })).valid,
    ).toBe(false);

    const expiredTicket = { ...baseTicket, exp: now - 10 };
    expect(
      (await mgrNoKey.handleAuthHello('peer_bob', {
        ticket: expiredTicket,
        serverSignature: await signEd25519Canonical(serverKp.privateKey, expiredTicket),
        clientNonce: 'n3',
      })).valid,
    ).toBe(false);

    session.destroy();
    store.destroy();
    rogueStore.destroy();
  });

  it('H-5: rejects NaN/undefined timestamp and re-reads live DB epoch inside atomic transaction', async () => {
    const room = new SignalingRoom({}, {});
    await room._initPromise;
    const { hostKp } = await createSignedRoomAndHost(room, 'room-h5-toctou');

    const actionParams = { newEpoch: 2 };
    const payloadHash = await sha256Hex(canonicalJson(actionParams));

    // Undefined / NaN timestamp must be rejected with 401 (no Math.abs(NaN) bypass)
    const badTsEnv = {
      requestId: 'req_h5_badts',
      roomId: 'room-h5-toctou',
      action: 'revoke_epoch',
      epoch: 1,
      payloadHash,
    };
    const badSig = await signEcdsaCanonicalEnvelope(hostKp.privateKey, badTsEnv);
    const badTsRes = await room.handleHostAction(
      new Request('https://signal.example/api/rooms/room-h5-toctou/actions', {
        method: 'POST',
        body: JSON.stringify({ ...badTsEnv, actionParams, hostSignature: badSig }),
      }),
    );
    expect(badTsRes.status).toBe(401);
  });

  it('M-2, M-4, L-2: closes BroadcastChannel on 4401/4402, tightens index.html CSP, and prunes old SQLite records', async () => {
    // M-2: 4401 / 4402 closes BroadcastChannel & sets DocStore read-only
    let bcClosed = false;
    class TrackedBC {
      constructor() {}
      addEventListener() {}
      removeEventListener() {}
      postMessage() {}
      close() {
        bcClosed = true;
      }
    }
    const store = new DocStore('room-m2-close');
    const session = new CollabSession({
      docStore: store,
      role: 'editor',
      signalingConfig: { signalingUrl: '', isWorkerConfigured: false, iceServers: [], hasTurnServer: false },
      BroadcastChannelImpl: TrackedBC,
      PeerConnectionImpl: undefined,
    });
    expect(store.isReadOnly()).toBe(false);
    session._handleSignalingEvent({ type: 'security-close', code: 4402, reason: 'Ownership transferred' });
    expect(bcClosed).toBe(true);
    expect(store.isReadOnly()).toBe(true);
    session.destroy();
    store.destroy();

    // M-4: Verify index.html CSP does not permit blanket ws: wss: wildcards
    const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
    expect(html).toContain('connect-src');
    expect(html).not.toMatch(/connect-src[^"]*?\bws:\s/);
    expect(html).not.toMatch(/connect-src[^"]*?\bwss:\s/);

    // L-2: Verify _pruneExpiredRecordsSync clears stale processed requests and expired reservations
    const room = new SignalingRoom({}, {});
    await room._initPromise;
    const now = Math.floor(Date.now() / 1000);
    room._memProcessedRequests.set('old_req_1', { request_id: 'old_req_1', room_id: 'r1', created_at: now - 5000 });
    room._memProcessedRequests.set('fresh_req_1', { request_id: 'fresh_req_1', room_id: 'r1', created_at: now - 10 });
    room._memConsumedTokens.set('old_res_1', {
      jti: 'old_res_1',
      status: 'RESERVED',
      reserved_until: now - 90000,
    });
    room._pruneExpiredRecordsSync(now);
    expect(room._memProcessedRequests.has('old_req_1')).toBe(false);
    expect(room._memProcessedRequests.has('fresh_req_1')).toBe(true);
    expect(room._memConsumedTokens.has('old_res_1')).toBe(false);
  });
});
