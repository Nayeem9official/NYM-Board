import { describe, expect, it } from 'vitest';
import worker, { SignalingRoom } from '../../worker/signaling.js';
import {
  generateHostKeypair,
  generateSessionKeypair,
  exportPublicKeySpki,
  signEcdsaCanonicalEnvelope,
  canonicalJson,
  sha256Hex,
  verifyEd25519Canonical,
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
      fn();
    }
  }

  emitMessage(data) {
    for (const fn of this._listeners.get('message') || []) {
      fn({ data });
    }
  }
}

describe('Phase 1A Server Security: Tokens, Roles, Host Actions & Ownership', () => {
  it('issues Ed25519-signed SessionTicket in welcome payload with role and epoch', async () => {
    const room = new SignalingRoom({}, {});
    await room._initPromise;
    const ws = new MockWorkerSocket();

    room.attachSocket('peer_editor_1', ws, {
      role: 'editor',
      epoch: 1,
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(ws.sent.length).toBeGreaterThan(0);
    const welcome = ws.sent[0];
    expect(welcome.type).toBe('welcome');
    expect(welcome.role).toBe('editor');
    expect(welcome.epoch).toBe(1);
    expect(welcome.sessionTicket).toBeDefined();
    expect(welcome.serverSignature).toBeDefined();

    // Verify server's Ed25519 signature on SessionTicket
    const isValid = await verifyEd25519Canonical(
      welcome.serverPublicKey,
      welcome.sessionTicket,
      welcome.serverSignature,
    );
    expect(isValid).toBe(true);
  });

  it('enforces Two-Phase Token State Machine and blocks replay of committed token', async () => {
    const room = new SignalingRoom({}, {});
    await room._initPromise;

    // 1. Initial reservation
    const reserve1 = room.reserveToken('tok_single_use_01', 'room-test', 'editor', 'sock_1', '');
    expect(reserve1.success).toBe(true);

    // 2. Commit token
    const committed = room.commitToken('tok_single_use_01', 'sock_1');
    expect(committed).toBe(true);

    // 3. Replay attempt: trying to reserve already committed token
    const replayReserve = room.reserveToken('tok_single_use_01', 'room-test', 'editor', 'sock_2', '');
    expect(replayReserve.success).toBe(false);
    expect(replayReserve.reason).toContain('already committed');
  });

  it('rejects viewer write-offers on signaling server with code 4403', async () => {
    const room = new SignalingRoom({}, {});
    await room._initPromise;
    const wsViewer = new MockWorkerSocket();

    room.attachSocket('peer_viewer_1', wsViewer, {
      role: 'viewer',
      epoch: 1,
    });

    // Malicious viewer attempts to initiate a write offer to target peer
    wsViewer.emitMessage(
      JSON.stringify({
        type: 'signal',
        targetId: 'peer_target_1',
        signal: { type: 'offer', sdp: { type: 'offer', sdp: 'v=0' } },
      }),
    );

    // Socket must be closed immediately with code 4403
    expect(wsViewer.closed).toBe(true);
    expect(wsViewer.closeCode).toBe(4403);
    expect(wsViewer.closeReason).toContain('Viewer write violation');
  });

  it('verifies Host Action Envelope, checks timestamp freshness and rejects replay of requestId', async () => {
    const room = new SignalingRoom({}, {});
    await room._initPromise;

    const hostKeypair = await generateHostKeypair(true);
    const hostPubkey = await exportPublicKeySpki(hostKeypair.publicKey);

    // Register room with host key
    await room.handleCreateRoom(
      new Request('https://signal.example/api/rooms', {
        method: 'POST',
        body: JSON.stringify({ roomId: 'room-auth-test', title: 'Secured Board', hostPublicKey: hostPubkey }),
      }),
    );

    const now = Math.floor(Date.now() / 1000);
    const actionParams = { newEpoch: 2 };
    const payloadHash = await sha256Hex(canonicalJson(actionParams));

    const envelope = {
      requestId: 'req_host_action_001',
      roomId: 'room-auth-test',
      action: 'revoke_epoch',
      epoch: 1,
      timestamp: now,
      payloadHash,
    };

    const hostSignature = await signEcdsaCanonicalEnvelope(hostKeypair.privateKey, envelope);

    // Execute Host Action
    const res = await room.handleHostAction(
      new Request('https://signal.example/api/rooms/room-auth-test/actions', {
        method: 'POST',
        body: JSON.stringify({ ...envelope, actionParams, hostSignature }),
      }),
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.newEpoch).toBe(2);

    // Replay attempt with same requestId must be rejected
    const replayRes = await room.handleHostAction(
      new Request('https://signal.example/api/rooms/room-auth-test/actions', {
        method: 'POST',
        body: JSON.stringify({ ...envelope, actionParams, hostSignature }),
      }),
    );
    expect(replayRes.status).toBe(409);
  });

  it('executes atomic ownership transfer, updates host key and purges existing sessions with code 4402', async () => {
    const room = new SignalingRoom({}, {});
    await room._initPromise;

    const hostA = await generateHostKeypair(true);
    const hostAPubkey = await exportPublicKeySpki(hostA.publicKey);

    const hostB = await generateHostKeypair(true);
    const hostBPubkey = await exportPublicKeySpki(hostB.publicKey);

    // Register Room with Host A
    await room.handleCreateRoom(
      new Request('https://signal.example/api/rooms', {
        method: 'POST',
        body: JSON.stringify({ roomId: 'room-transfer-test', hostPublicKey: hostAPubkey }),
      }),
    );

    // Attach an active socket
    const activeWs = new MockWorkerSocket();
    room.attachSocket('peer_editor_x', activeWs, { role: 'editor', epoch: 1 });
    expect(activeWs.closed).toBe(false);

    // Transfer ownership from A to B
    const transferEnvelope = {
      requestId: 'req_transfer_001',
      action: 'transfer_ownership',
      roomId: 'room-transfer-test',
      targetHostPublicKey: hostBPubkey,
      epoch: 1,
      timestamp: Math.floor(Date.now() / 1000),
    };
    const currentHostSignature = await signEcdsaCanonicalEnvelope(hostA.privateKey, transferEnvelope);

    const transferRes = await room.handleOwnershipTransfer(
      new Request('https://signal.example/api/rooms/room-transfer-test/transfer', {
        method: 'POST',
        body: JSON.stringify({
          roomId: 'room-transfer-test',
          targetHostPublicKey: hostBPubkey,
          transferEnvelope,
          currentHostSignature,
        }),
      }),
    );

    expect(transferRes.status).toBe(200);
    const transferBody = await transferRes.json();
    expect(transferBody.ok).toBe(true);
    expect(transferBody.newEpoch).toBe(2);

    // Active socket must be closed with 4402 (Ownership Transferred - mandatory fresh handshake)
    expect(activeWs.closed).toBe(true);
    expect(activeWs.closeCode).toBe(4402);
  });
});
