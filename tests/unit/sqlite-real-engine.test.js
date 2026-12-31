import { describe, it, expect, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { SignalingRoom } from '../../worker/signaling.js';
import {
  canonicalJson,
  sha256Hex,
  generateHostKeypair,
  generateSessionKeypair,
  exportPublicKeySpki,
  signEcdsaCanonicalEnvelope,
  verifyEd25519Canonical,
} from '../../src/utils/crypto.js';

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

  const state = {
    storage: {
      sql,
      async get(key) {
        return kv.get(key);
      },
      async put(key, value) {
        kv.set(key, value);
      },
      transactionSync(fn) {
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = fn();
          db.exec('COMMIT');
          return result;
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      },
    },
  };

  return { state, db };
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
  emit(type, evt) {
    for (const fn of this.listeners.get(type) || []) {
      fn(evt);
    }
  }
}

function makeWebSocketPairImpl() {
  const client = new MockSocket();
  const server = new MockSocket();
  return function WebSocketPair() {
    return { 0: client, 1: server };
  };
}

async function signHostAction(privKey, roomId, action, epoch, actionParams, requestId) {
  const timestamp = Math.floor(Date.now() / 1000);
  const payloadHash = await sha256Hex(canonicalJson(actionParams || {}));
  const core = { requestId, roomId, action, epoch, timestamp, payloadHash };
  const hostSignature = await signEcdsaCanonicalEnvelope(privKey, core);
  return { ...core, actionParams, hostSignature };
}

describe('SignalingRoom against Real SQLite Engine (node:sqlite DatabaseSync)', () => {
  let doState;
  let db;
  let room;
  const roomId = 'sqlite-real-room-1';

  beforeEach(async () => {
    ({ state: doState, db } = createRealSqliteDoState());
    room = new SignalingRoom(doState, {
      ALLOWED_ORIGINS: 'https://nayeem9official.github.io',
      WebSocketPairImpl: makeWebSocketPairImpl(),
    });
    await room._initPromise;
  });

  it('persists room_meta in SQLite, blocks duplicate 409 overwrite, and rolls back failed transactions atomically', async () => {
    const hostA = await generateHostKeypair(true);
    const hostAPub = await exportPublicKeySpki(hostA.publicKey);
    const hostB = await generateHostKeypair(true);
    const hostBPub = await exportPublicKeySpki(hostB.publicKey);

    const createRes = await room.fetch(
      new Request(`https://worker.test/api/rooms`, {
        method: 'POST',
        headers: { Origin: 'https://nayeem9official.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId, title: 'SQLite Room', hostPublicKey: hostAPub }),
      }),
    );
    expect(createRes.status).toBe(200);

    const row = db.prepare('SELECT * FROM room_meta WHERE room_id = ?').get(roomId);
    expect(row.host_public_key).toBe(hostAPub);
    expect(row.token_epoch).toBe(1);
    expect(row.is_locked_down).toBe(0);

    const dupRes = await room.fetch(
      new Request(`https://worker.test/api/rooms`, {
        method: 'POST',
        headers: { Origin: 'https://nayeem9official.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId, title: 'Hijack', hostPublicKey: hostBPub }),
      }),
    );
    expect(dupRes.status).toBe(409);

    // Verify transactionSync rollback leaves SQLite untouched on thrown error
    expect(() => {
      doState.storage.transactionSync(() => {
        doState.storage.sql.exec(
          'UPDATE room_meta SET token_epoch = 99 WHERE room_id = ?',
          roomId,
        );
        throw new Error('simulated failure');
      });
    }).toThrow('simulated failure');
    const rowAfterRollback = db.prepare('SELECT token_epoch FROM room_meta WHERE room_id = ?').get(roomId);
    expect(rowAfterRollback.token_epoch).toBe(1);
  });

  it('runs real SQLite token reserve -> commit -> replay rejection, lockdown/unlock, ownership transfer, and expiry pruning', async () => {
    const hostA = await generateHostKeypair(true);
    const hostAPub = await exportPublicKeySpki(hostA.publicKey);
    const hostB = await generateHostKeypair(true);
    const hostBPub = await exportPublicKeySpki(hostB.publicKey);

    await room.fetch(
      new Request(`https://worker.test/api/rooms`, {
        method: 'POST',
        headers: { Origin: 'https://nayeem9official.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId, title: 'Lifecycle', hostPublicKey: hostAPub }),
      }),
    );

    const aliceKp = await generateSessionKeypair();
    const alicePub = await exportPublicKeySpki(aliceKp.publicKey);
    const invReq = await signHostAction(
      hostA.privateKey,
      roomId,
      'issue_invite',
      1,
      { role: 'editor', jti: 'jti_sqlite_editor_1' },
      'req_sql_inv_1',
    );
    const invRes = await room.fetch(
      new Request(`https://worker.test/api/rooms/${roomId}/invites`, {
        method: 'POST',
        headers: { Origin: 'https://nayeem9official.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify(invReq),
      }),
    );
    expect(invRes.status).toBe(200);
    const { inviteToken } = await invRes.json();

    const wsRes = await room.fetch(
      new Request(
        `https://worker.test/ws?room=${roomId}&peerId=peer_sql_1&epoch=1&pubkey=${encodeURIComponent(alicePub)}&invite=${encodeURIComponent(inviteToken)}`,
        {
          headers: { Upgrade: 'websocket', Origin: 'https://nayeem9official.github.io' },
        },
      ),
    );
    expect(wsRes.status).toBe(101);

    // SQLite row is RESERVED before PoP challenge completion
    const reservedRow = db.prepare('SELECT * FROM consumed_tokens WHERE jti = ?').get('jti_sqlite_editor_1');
    expect(reservedRow.status).toBe('RESERVED');

    const session = room._sessions.get('peer_sql_1');
    const challengeMsg = session.ws.sent.find((m) => m.type === 'auth-challenge');
    expect(challengeMsg.sessionId).toBeTruthy();

    const sig = await signEcdsaCanonicalEnvelope(aliceKp.privateKey, {
      challenge: `NYM_CHALLENGE:${challengeMsg.challengeNonce}:${challengeMsg.sessionId}`,
    });
    await room.handleMessage(
      'peer_sql_1',
      session.ws,
      JSON.stringify({ type: 'auth-challenge-response', signature: sig }),
    );

    const welcomeMsg = session.ws.sent.find((m) => m.type === 'welcome');
    expect(welcomeMsg.role).toBe('editor');
    expect(welcomeMsg.sessionTicket.roomId).toBe(roomId);
    expect(
      await verifyEd25519Canonical(welcomeMsg.serverPublicKey, welcomeMsg.sessionTicket, welcomeMsg.serverSignature),
    ).toBe(true);

    const committedRow = db.prepare('SELECT * FROM consumed_tokens WHERE jti = ?').get('jti_sqlite_editor_1');
    expect(committedRow.status).toBe('COMMITTED');

    // Replaying committed jti fails 409 from real SQLite
    const replayRes = await room.fetch(
      new Request(
        `https://worker.test/ws?room=${roomId}&peerId=peer_sql_2&epoch=1&pubkey=${encodeURIComponent(alicePub)}&invite=${encodeURIComponent(inviteToken)}`,
        {
          headers: { Upgrade: 'websocket', Origin: 'https://nayeem9official.github.io' },
        },
      ),
    );
    expect(replayRes.status).toBe(409);

    // Lockdown -> Unlock -> Transfer updates real SQLite columns & closes socket 4402
    const lockBody = await signHostAction(hostA.privateKey, roomId, 'lockdown', 1, { reason: 'sql_audit' }, 'req_sql_lock_1');
    const lockRes = await room.fetch(
      new Request(`https://worker.test/api/rooms/${roomId}/lockdown`, {
        method: 'POST',
        headers: { Origin: 'https://nayeem9official.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify(lockBody),
      }),
    );
    expect(lockRes.status).toBe(200);
    expect(db.prepare('SELECT is_locked_down, lockdown_reason FROM room_meta WHERE room_id = ?').get(roomId)).toEqual({
      is_locked_down: 1,
      lockdown_reason: 'sql_audit',
    });

    const unlockBody = await signHostAction(hostA.privateKey, roomId, 'unlock', 1, {}, 'req_sql_unlock_1');
    const unlockRes = await room.fetch(
      new Request(`https://worker.test/api/rooms/${roomId}/unlock`, {
        method: 'POST',
        headers: { Origin: 'https://nayeem9official.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify(unlockBody),
      }),
    );
    expect(unlockRes.status).toBe(200);
    expect(db.prepare('SELECT is_locked_down, token_epoch FROM room_meta WHERE room_id = ?').get(roomId)).toEqual({
      is_locked_down: 0,
      token_epoch: 2,
    });

    const xferEnv = {
      requestId: 'req_sql_xfer_1',
      action: 'transfer_ownership',
      roomId,
      targetHostPublicKey: hostBPub,
      epoch: 2,
      timestamp: Math.floor(Date.now() / 1000),
    };
    const xferSig = await signEcdsaCanonicalEnvelope(hostA.privateKey, xferEnv);
    const xferRes = await room.fetch(
      new Request(`https://worker.test/api/rooms/${roomId}/transfer`, {
        method: 'POST',
        headers: { Origin: 'https://nayeem9official.github.io', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomId,
          targetHostPublicKey: hostBPub,
          transferEnvelope: xferEnv,
          currentHostSignature: xferSig,
        }),
      }),
    );
    expect(xferRes.status).toBe(200);
    expect(session.ws.closed).toEqual({ code: 4402, reason: 'Ownership transferred. Re-handshake required.' });

    // Verify expired request & stale token pruning directly in real SQLite
    const oldTime = Math.floor(Date.now() / 1000) - 90000;
    db.prepare('INSERT INTO processed_host_requests (request_id, room_id, created_at) VALUES (?, ?, ?)').run(
      'req_old_expired',
      roomId,
      oldTime,
    );
    db.prepare(
      'INSERT INTO consumed_tokens (jti, room_id, role, status, reserved_until, socket_id, pubkey_hash, consumed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('jti_old_reserved', roomId, 'editor', 'RESERVED', 1, 'sock_old', 'hash_old', null);

    doState.storage.transactionSync(() => room._pruneExpiredRecordsSync(Math.floor(Date.now() / 1000)));

    expect(db.prepare('SELECT * FROM processed_host_requests WHERE request_id = ?').get('req_old_expired')).toBeUndefined();
    expect(db.prepare('SELECT * FROM consumed_tokens WHERE jti = ?').get('jti_old_reserved')).toBeUndefined();
  });
});
