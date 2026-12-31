import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { SignalingRoom, encodeInviteToken } from '../../worker/signaling.js';
import { MAX_INVITE_TTL_SECONDS, INVITE_CLOCK_SKEW_SECONDS } from '../../worker/constants.js';
import { PeerSecurityManager, UNLOCK_REPLAY_STORAGE_PREFIX } from '../../src/collaboration/peer-security.js';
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

function createMemoryStorage() {
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function createMockDbService({ failPut = false, initialMeta = null } = {}) {
  const store = new Map(initialMeta ? Object.entries(initialMeta) : []);
  return {
    store,
    isSupported: () => true,
    async get(_storeName, key) {
      return store.get(key) ?? null;
    },
    async put(_storeName, record) {
      if (failPut) {
        throw new Error('Simulated IndexedDB write failure');
      }
      store.set(record.key, record);
    },
  };
}

class MockSocket {
  constructor() {
    this.accepted = false;
    this.sent = [];
    this.closed = null;
    this.listeners = new Map();
  }
  accept() {
    this.accepted = true;
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close(code, reason) {
    this.closed = { code, reason };
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
}

function makeWebSocketPairImpl() {
  return function WebSocketPair() {
    return { 0: new MockSocket(), 1: new MockSocket() };
  };
}

function createRealSqliteDoState() {
  const db = new DatabaseSync(':memory:');
  const kv = new Map();

  const sql = {
    exec(query, ...params) {
      if (params.length === 0 && query.includes(';') && !/^\s*SELECT\b/i.test(query)) {
        db.exec(query);
        return { toArray: () => [], rowsWritten: 0 };
      }
      const stmt = db.prepare(query);
      if (/^\s*SELECT\b/i.test(query)) {
        const rows = stmt.all(...params);
        return {
          toArray: () => rows,
          one: () => rows[0] || null,
          rowsWritten: 0,
        };
      }
      const info = stmt.run(...params);
      return {
        toArray: () => [],
        one: () => null,
        rowsWritten: Number(info.changes ?? 0),
      };
    },
  };

  return {
    db,
    state: {
      storage: {
        sql,
        async get(key) {
          return kv.get(key);
        },
        async put(key, val) {
          kv.set(key, val);
        },
        transactionSync(fn) {
          db.exec('BEGIN IMMEDIATE');
          try {
            const res = fn();
            db.exec('COMMIT');
            return res;
          } catch (err) {
            db.exec('ROLLBACK');
            throw err;
          }
        },
      },
    },
  };
}

async function signHostAction(privKey, roomId, action, epoch, actionParams, requestId, now = Math.floor(Date.now() / 1000)) {
  const payloadHash = await sha256Hex(canonicalJson(actionParams || {}));
  const core = { requestId, roomId, action, epoch, timestamp: now, payloadHash };
  const hostSignature = await signEcdsaCanonicalEnvelope(privKey, core);
  return { ...core, actionParams, hostSignature };
}

describe('FIX 1 — Persistent SYSTEM_UNLOCK Replay Protection (Client + Real SQLite DO)', () => {
  it('persists unlockId and epoch across browser reload (IndexedDB + storage) and blocks replayed SYSTEM_UNLOCK within 300s', async () => {
    const serverKp = await generateEd25519Keypair();
    const serverPub = await exportEd25519PublicKeySpki(serverKp.publicKey);
    const storage = createMemoryStorage();
    const dbService = createMockDbService();
    const now = Math.floor(Date.now() / 1000);
    const roomId = 'room-unlock-persist-1';

    const mgr1 = new PeerSecurityManager({ roomId, peerId: 'peer_a', storage, dbService });
    await mgr1.processWelcomePayload({ serverPublicKey: serverPub, serverTime: now, epoch: 1 });

    const lockBody = {
      type: 'SYSTEM_LOCKDOWN',
      roomId,
      reason: 'audit_1',
      epoch: 1,
      timestamp: now,
      lockdownId: 'lock_1',
    };
    await mgr1.verifyAndApplyLockdown({
      ...lockBody,
      serverSignature: await signEd25519Canonical(serverKp.privateKey, lockBody),
    });
    expect(mgr1.isLockedDown()).toBe(true);

    const unlockBody = {
      type: 'SYSTEM_UNLOCK',
      roomId,
      epoch: 2,
      timestamp: now,
      unlockId: 'unlock_persist_001',
    };
    const unlockFrame = {
      ...unlockBody,
      serverSignature: await signEd25519Canonical(serverKp.privateKey, unlockBody),
    };

    const res1 = await mgr1.verifyAndClearLockdown(unlockFrame);
    expect(res1.valid).toBe(true);
    expect(mgr1.isLockedDown()).toBe(false);
    expect(dbService.store.get(`security:unlock-replay:${roomId}`)).toBeTruthy();

    // Simulate browser reload (fresh PeerSecurityManager instance, same persistent IDB & storage)
    // Suppose room gets re-locked at epoch 2, and attacker replays unlock_persist_001 within 300s!
    const mgrReloaded = new PeerSecurityManager({ roomId, peerId: 'peer_b', storage, dbService });
    await mgrReloaded.processWelcomePayload({ serverPublicKey: serverPub, serverTime: now });

    const lock2Body = {
      type: 'SYSTEM_LOCKDOWN',
      roomId,
      reason: 'audit_2',
      epoch: 2,
      timestamp: now + 1,
      lockdownId: 'lock_2',
    };
    await mgrReloaded.verifyAndApplyLockdown({
      ...lock2Body,
      serverSignature: await signEd25519Canonical(serverKp.privateKey, lock2Body),
    });
    expect(mgrReloaded.isLockedDown()).toBe(true);

    // 1. Exact duplicate unlockId MUST be rejected after reload
    const replaySameId = await mgrReloaded.verifyAndClearLockdown(unlockFrame);
    expect(replaySameId.valid).toBe(false);
    expect(replaySameId.duplicate).toBe(true);
    expect(mgrReloaded.isLockedDown()).toBe(true);

    // 2. Different unlockId from an older epoch (epoch 1 < persisted epoch 2) MUST be rejected after reload
    const oldEpochBody = {
      type: 'SYSTEM_UNLOCK',
      roomId,
      epoch: 1,
      timestamp: now + 2,
      unlockId: 'unlock_old_epoch_99',
    };
    const oldEpochRes = await mgrReloaded.verifyAndClearLockdown({
      ...oldEpochBody,
      serverSignature: await signEd25519Canonical(serverKp.privateKey, oldEpochBody),
    });
    expect(oldEpochRes.valid).toBe(false);
    expect(mgrReloaded.isLockedDown()).toBe(true);

    // 3. Wrong room unlock MUST be rejected
    const wrongRoomBody = {
      type: 'SYSTEM_UNLOCK',
      roomId: 'different-room-id',
      epoch: 3,
      timestamp: now + 2,
      unlockId: 'unlock_wrong_room_1',
    };
    const wrongRoomRes = await mgrReloaded.verifyAndClearLockdown({
      ...wrongRoomBody,
      serverSignature: await signEd25519Canonical(serverKp.privateKey, wrongRoomBody),
    });
    expect(wrongRoomRes.valid).toBe(false);
    expect(mgrReloaded.isLockedDown()).toBe(true);
  });

  it('fails closed if persistence fails and handles corrupted or wiped local storage safely', async () => {
    const serverKp = await generateEd25519Keypair();
    const serverPub = await exportEd25519PublicKeySpki(serverKp.publicKey);
    const now = Math.floor(Date.now() / 1000);
    const roomId = 'room-fail-closed';

    // 1. IndexedDB persistence failure MUST keep lockdown active
    const failingDb = createMockDbService({ failPut: true });
    const storage = createMemoryStorage();
    const mgrIdbFail = new PeerSecurityManager({ roomId, peerId: 'p_fail', storage, dbService: failingDb });
    mgrIdbFail._serverPublicKey = serverPub;

    const lockBody = { type: 'SYSTEM_LOCKDOWN', roomId, reason: 'r', epoch: 1, timestamp: now, lockdownId: 'lock_fc' };
    await mgrIdbFail.verifyAndApplyLockdown({
      ...lockBody,
      serverSignature: await signEd25519Canonical(serverKp.privateKey, lockBody),
    });

    const unlockBody = { type: 'SYSTEM_UNLOCK', roomId, epoch: 2, timestamp: now, unlockId: 'unlock_fc_1' };
    const unlockFrame = {
      ...unlockBody,
      serverSignature: await signEd25519Canonical(serverKp.privateKey, unlockBody),
    };
    const failRes = await mgrIdbFail.verifyAndClearLockdown(unlockFrame);
    expect(failRes.valid).toBe(false);
    expect(failRes.reason).toMatch(/persist/i);
    expect(mgrIdbFail.isLockedDown()).toBe(true);

    // 2. Missing storage altogether MUST fail closed
    const mgrNoStorage = new PeerSecurityManager({ roomId, peerId: 'p_nostore', storage: null, indexedDB: null });
    mgrNoStorage._serverPublicKey = serverPub;
    mgrNoStorage._lockdownState = { active: true, lockdownId: 'l1', epoch: 1, timestamp: now };
    expect((await mgrNoStorage.verifyAndClearLockdown(unlockFrame)).valid).toBe(false);
    expect(mgrNoStorage.isLockedDown()).toBe(true);

    // 3. Corrupted localStorage MUST NOT crash and MUST fail closed until server welcome re-syncs
    const corruptStorage = createMemoryStorage();
    corruptStorage.setItem(`${UNLOCK_REPLAY_STORAGE_PREFIX}${roomId}`, '{corrupted-json!!!');
    const mgrCorrupt = new PeerSecurityManager({ roomId, peerId: 'p_corrupt', storage: corruptStorage, indexedDB: null });
    mgrCorrupt._serverPublicKey = serverPub;
    mgrCorrupt._lockdownState = { active: true, lockdownId: 'l2', epoch: 1, timestamp: now };
    const corruptRes = await mgrCorrupt.verifyAndClearLockdown(unlockFrame);
    expect(corruptRes.valid).toBe(false);
    expect(corruptRes.reason).toMatch(/corrupt/i);
    expect(mgrCorrupt.isLockedDown()).toBe(true);

    // 4. Deleting browser storage cannot revive an old unlock once Worker welcome re-syncs authoritative epoch + recentUnlocks
    const wipedMgr = new PeerSecurityManager({
      roomId,
      peerId: 'p_wiped',
      storage: createMemoryStorage(),
      indexedDB: null,
    });
    await wipedMgr.processWelcomePayload({
      serverPublicKey: serverPub,
      serverTime: now,
      epoch: 2,
      recentUnlocks: [{ unlockId: 'unlock_fc_1', roomId, epoch: 2, timestamp: now }],
    });
    const replayAfterWipe = await wipedMgr.verifyAndClearLockdown(unlockFrame);
    expect(replayAfterWipe.valid).toBe(false);
    expect(replayAfterWipe.duplicate).toBe(true);
  });

  it('enforces unlockId uniqueness and monotonic epoch in real SQLite DO across Worker restarts', async () => {
    const { state, db } = createRealSqliteDoState();
    const env = { ALLOWED_ORIGINS: 'https://nayeem9official.github.io', WebSocketPairImpl: makeWebSocketPairImpl() };
    const room1 = new SignalingRoom(state, env);
    await room1._initPromise;

    const roomId = 'room-worker-unlock-sqlite';
    const host = await generateHostKeypair(true);
    const hostPub = await exportPublicKeySpki(host.publicKey);
    await room1.fetch(
      new Request('https://w.test/api/rooms', {
        method: 'POST',
        headers: { Origin: 'https://nayeem9official.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId, hostPublicKey: hostPub }),
      }),
    );

    const now = Math.floor(Date.now() / 1000);
    const lockReq = await signHostAction(host.privateKey, roomId, 'lockdown', 1, { reason: 'maint' }, 'req_wk_lock_1', now);
    expect(
      (
        await room1.fetch(
          new Request(`https://w.test/api/rooms/${roomId}/lockdown`, {
            method: 'POST',
            headers: { Origin: 'https://nayeem9official.github.io', 'Content-Type': 'application/json' },
            body: JSON.stringify(lockReq),
          }),
        )
      ).status,
    ).toBe(200);

    const unlockReq = await signHostAction(
      host.privateKey,
      roomId,
      'unlock',
      1,
      { unlockId: 'unlock_sqlite_unique_1' },
      'req_wk_unlock_1',
      now,
    );
    const unlockRes = await room1.fetch(
      new Request(`https://w.test/api/rooms/${roomId}/unlock`, {
        method: 'POST',
        headers: { Origin: 'https://nayeem9official.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify(unlockReq),
      }),
    );
    expect(unlockRes.status).toBe(200);
    const unlockJson = await unlockRes.json();
    expect(unlockJson.newEpoch).toBe(2);
    expect(unlockJson.unlock.unlockId).toBe('unlock_sqlite_unique_1');

    // Simulate Worker DO restart with same persistent SQLite DB
    const roomRestarted = new SignalingRoom(state, env);
    await roomRestarted._initPromise;

    // 1. Replaying same HTTP unlock request fails (409 STALE_EPOCH)
    const replayHttp = await roomRestarted.fetch(
      new Request(`https://w.test/api/rooms/${roomId}/unlock`, {
        method: 'POST',
        headers: { Origin: 'https://nayeem9official.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify(unlockReq),
      }),
    );
    expect(replayHttp.status).toBe(409);

    // 2. Trying to reuse the same unlockId at epoch 2 MUST fail with 409 DUPLICATE_UNLOCK_ID
    const dupUnlockIdReq = await signHostAction(
      host.privateKey,
      roomId,
      'unlock',
      2,
      { unlockId: 'unlock_sqlite_unique_1' },
      'req_wk_unlock_2',
      now,
    );
    const dupUnlockRes = await roomRestarted.fetch(
      new Request(`https://w.test/api/rooms/${roomId}/unlock`, {
        method: 'POST',
        headers: { Origin: 'https://nayeem9official.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify(dupUnlockIdReq),
      }),
    );
    expect(dupUnlockRes.status).toBe(409);
    expect(await dupUnlockRes.text()).toContain('DUPLICATE_UNLOCK_ID');

    // 3. Monotonic epoch check in SQLite: even if last_unlock_epoch >= token_epoch + 1, fail closed
    db.prepare('UPDATE room_meta SET last_unlock_epoch = 5 WHERE room_id = ?').run(roomId);
    const nonMonotonicReq = await signHostAction(
      host.privateKey,
      roomId,
      'unlock',
      2,
      { unlockId: 'unlock_sqlite_unique_2' },
      'req_wk_unlock_3',
      now,
    );
    const nonMonotonicRes = await roomRestarted.fetch(
      new Request(`https://w.test/api/rooms/${roomId}/unlock`, {
        method: 'POST',
        headers: { Origin: 'https://nayeem9official.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify(nonMonotonicReq),
      }),
    );
    expect(nonMonotonicRes.status).toBe(409);
    expect(await nonMonotonicRes.text()).toContain('STALE_UNLOCK_EPOCH');
  });
});

describe('FIX 2 — Offline Invite Maximum 24-Hour TTL & Strict Validation (Real SQLite DO)', () => {
  async function setupRoom() {
    const { state, db } = createRealSqliteDoState();
    const room = new SignalingRoom(state, {
      ALLOWED_ORIGINS: 'https://nayeem9official.github.io',
      WebSocketPairImpl: makeWebSocketPairImpl(),
    });
    await room._initPromise;
    const roomId = 'room-fix2-invite';
    const host = await generateHostKeypair(true);
    const hostPub = await exportPublicKeySpki(host.publicKey);
    await room.fetch(
      new Request('https://w.test/api/rooms', {
        method: 'POST',
        headers: { Origin: 'https://nayeem9official.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId, hostPublicKey: hostPub }),
      }),
    );
    const peer = await generateSessionKeypair();
    const peerPub = await exportPublicKeySpki(peer.publicKey);
    return { room, db, roomId, host, hostPub, peerPub };
  }

  async function tryWsInvite(room, roomId, peerId, peerPub, inviteObj, signWithHostPriv = null, signWithServerPriv = null) {
    const envelope = { invite: inviteObj };
    if (signWithHostPriv) {
      envelope.hostSignature = await signEcdsaCanonicalEnvelope(signWithHostPriv, inviteObj);
    }
    if (signWithServerPriv) {
      envelope.signature = await signEd25519Canonical(signWithServerPriv, inviteObj);
    }
    const token = encodeInviteToken(envelope);
    return room.fetch(
      new Request(
        `https://w.test/ws?room=${roomId}&peerId=${peerId}&epoch=1&pubkey=${encodeURIComponent(peerPub)}&invite=${encodeURIComponent(token)}`,
        { headers: { Upgrade: 'websocket', Origin: 'https://nayeem9official.github.io' } },
      ),
    );
  }

  it('accepts a valid 24-hour offline invite and enforces single-use + pruning safety', async () => {
    const { room, db, roomId, host, hostPub, peerPub } = await setupRoom();
    const now = Math.floor(Date.now() / 1000);

    const valid24hInvite = {
      aud: 'nym-board-invite',
      roomId,
      hostPublicKey: hostPub,
      jti: 'jti_valid_24h_01',
      role: 'editor',
      epoch: 1,
      issuedAt: now,
      expiresAt: now + MAX_INVITE_TTL_SECONDS,
    };

    const res = await tryWsInvite(room, roomId, 'peer_ok_24h', peerPub, valid24hInvite, host.privateKey);
    expect(res.status).toBe(101);

    // Complete commit
    const sess = room._sessions.get('peer_ok_24h');
    expect(room.commitToken('jti_valid_24h_01', sess.socketId)).toBe(true);

    // Single-use replay blocked
    const replayRes = await tryWsInvite(room, roomId, 'peer_ok_24h_2', peerPub, valid24hInvite, host.privateKey);
    expect(replayRes.status).toBe(409);

    // Pruning 31 days later deletes old SQLite row, yet old invite MUST remain invalid (expired)
    room.state.storage.transactionSync(() => room._pruneExpiredRecordsSync(now + 86400 * 31));
    expect(db.prepare('SELECT * FROM consumed_tokens WHERE jti = ?').get('jti_valid_24h_01')).toBeUndefined();

    const checkAfterPrune = await room._verifySignedInvite(
      roomId,
      encodeInviteToken({
        invite: valid24hInvite,
        hostSignature: await signEcdsaCanonicalEnvelope(host.privateKey, valid24hInvite),
      }),
      1,
      hostPub,
      now + 86400 * 31,
    );
    expect(checkAfterPrune.valid).toBe(false);
    expect(checkAfterPrune.reason).toContain('expired');
  });

  it('rejects invites exceeding 24h, expired invites, malformed/missing/future timestamps, invalid signatures, and wrong bindings', async () => {
    const { room, roomId, host, hostPub, peerPub } = await setupRoom();
    const attacker = await generateHostKeypair(true);
    const attackerPub = await exportPublicKeySpki(attacker.publicKey);
    const now = Math.floor(Date.now() / 1000);

    const base = {
      aud: 'nym-board-invite',
      roomId,
      hostPublicKey: hostPub,
      jti: 'jti_base_case_01',
      role: 'editor',
      epoch: 1,
      issuedAt: now,
      expiresAt: now + 3600,
    };

    const cases = [
      // Exceeds 24 hours by 1 second
      { ...base, jti: 'jti_too_long_01', expiresAt: now + MAX_INVITE_TTL_SECONDS + 1 },
      // Expired invite
      { ...base, jti: 'jti_expired_01', issuedAt: now - 100, expiresAt: now - 1 },
      // Missing timestamps
      { aud: 'nym-board-invite', roomId, jti: 'jti_missing_ts', role: 'editor', epoch: 1 },
      // Non-integer float timestamp
      { ...base, jti: 'jti_float_ts_01', issuedAt: now + 0.5, expiresAt: now + 100.5 },
      // String timestamp
      { ...base, jti: 'jti_str_ts_01', issuedAt: String(now), expiresAt: String(now + 100) },
      // Future issuedAt beyond clock skew allowance (60s)
      { ...base, jti: 'jti_future_01', issuedAt: now + INVITE_CLOCK_SKEW_SECONDS + 10, expiresAt: now + 5000 },
      // expiresAt <= issuedAt
      { ...base, jti: 'jti_inverted_01', issuedAt: now, expiresAt: now },
      // Conflicting iat vs issuedAt
      { ...base, jti: 'jti_conflict_01', iat: now - 10 },
      // Wrong room
      { ...base, jti: 'jti_wrong_room_1', roomId: 'other-room-id' },
      // Wrong/invalid role
      { ...base, jti: 'jti_bad_role_01', role: 'admin' },
      // Wrong epoch
      { ...base, jti: 'jti_bad_epoch_1', epoch: 2 },
      // Mismatched hostPublicKey claim
      { ...base, jti: 'jti_wrong_host_1', hostPublicKey: attackerPub },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const res = await tryWsInvite(room, roomId, `peer_bad_${i}`, peerPub, cases[i], host.privateKey);
      expect(res.status).toBe(401);
    }

    // Invalid signature (signed by wrong host private key)
    const badSigRes = await tryWsInvite(
      room,
      roomId,
      'peer_bad_sig',
      peerPub,
      { ...base, jti: 'jti_bad_sig_01' },
      attacker.privateKey,
    );
    expect(badSigRes.status).toBe(401);

    // Invalid server Ed25519 signature
    const rogueServer = await generateEd25519Keypair();
    const badSrvSigRes = await tryWsInvite(
      room,
      roomId,
      'peer_bad_srvsig',
      peerPub,
      { ...base, jti: 'jti_bad_srvsig_01' },
      null,
      rogueServer.privateKey,
    );
    expect(badSrvSigRes.status).toBe(401);
  });
});
