import { describe, expect, it, vi } from 'vitest';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { CollabSession } from '../../src/collaboration/collab-session.js';
import { MESSAGE_TYPES, createEnvelope } from '../../src/collaboration/message-protocol.js';
import { WebRTCManager } from '../../src/networking/webrtc-manager.js';
import { PersistenceAdapter } from '../../src/storage/persistence-adapter.js';
import {
  canonicalJson,
  exportPublicKeySpki,
  generateHostKeypair,
  sha256Hex,
  signEcdsaCanonicalEnvelope,
} from '../../src/utils/crypto.js';
import { SignalingRoom } from '../../worker/signaling.js';

function createFakeSocket() {
  const sent = [];
  let closed = null;
  let attachment = null;
  return {
    readyState: 1,
    sent,
    get closed() {
      return closed;
    },
    accept() {},
    addEventListener() {},
    send(data) {
      sent.push(JSON.parse(data));
    },
    close(code, reason) {
      closed = { code, reason };
      this.readyState = 3;
    },
    serializeAttachment(value) {
      attachment = structuredClone(value);
    },
    deserializeAttachment() {
      return attachment ? structuredClone(attachment) : null;
    },
  };
}

async function signedHostRequest(url, roomId, hostKeypair, action, epoch, actionParams, requestId = `req_${action}_${epoch}`) {
  const timestamp = Math.floor(Date.now() / 1000);
  const payloadHash = await sha256Hex(canonicalJson(actionParams || {}));
  const core = { requestId, roomId, action, epoch, timestamp, payloadHash };
  const hostSignature = await signEcdsaCanonicalEnvelope(hostKeypair.privateKey, core);
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...core, actionParams, hostSignature }),
  });
}

describe('Part 2 deep audit regression tests', () => {
  it('WebRTCManager rejects reassembled CHUNK messages whose inner senderId does not match remotePeerId', () => {
    const errors = [];
    const received = [];
    const mgr = new WebRTCManager({
      peerId: 'peer_local',
      sendSignal: () => {},
      onMessage: (msg, _bytes, senderId) => received.push({ msg, senderId }),
      onError: (err) => errors.push(err),
    });

    const spoofedInner = JSON.stringify(
      createEnvelope(MESSAGE_TYPES.AWARENESS, 'peer_spoofed_editor', {
        peerId: 'peer_spoofed_editor',
        name: 'Spoofed',
        color: '#dc2626',
        cursor: { x: 10, y: 20 },
      }),
    );

    const chunkEnvelope = {
      v: 1,
      type: MESSAGE_TYPES.CHUNK,
      msgId: 'msg_chunk_spoof_1',
      senderId: 'peer_remote_attacker',
      ts: Date.now(),
      transferId: 'tx_spoof_1',
      index: 0,
      total: 1,
      data: spoofedInner,
    };

    mgr._handleDataChannelMessage('peer_remote_attacker', JSON.stringify(chunkEnvelope));

    expect(received).toHaveLength(0);
    expect(errors.some((e) => e.message.includes('mismatched senderId'))).toBe(true);

    // destroy() must reset soft-cap warning and peer-cap flags
    mgr._warnedSoftCap = true;
    mgr._peerCapHit = true;
    mgr.destroy();
    expect(mgr._warnedSoftCap).toBe(false);
    expect(mgr._peerCapHit).toBe(false);
  });

  it('CollabSession syncs docStore readOnly in setSecurityParams, resets serverKeyMismatch on switchDocStore, and handles malformed ASSET_CHUNK & ASSET_NOT_FOUND cleanly', () => {
    const docA = new DocStore('audit-room-a');
    const docB = new DocStore('audit-room-b');
    const errors = [];
    const session = new CollabSession({
      docStore: docA,
      signalingConfig: { isWorkerConfigured: false, signalingUrl: '', iceServers: [] },
      BroadcastChannelImpl: null,
      onError: (msg) => errors.push(msg),
    });

    // setSecurityParams({ role: 'viewer' }) must update docStore readOnly immediately
    session.setSecurityParams({ role: 'viewer' });
    expect(session.security.getLocalRole()).toBe('viewer');
    expect(docA.isReadOnly()).toBe(true);

    // Malformed base64 in ASSET_CHUNK must not throw uncaught
    const validHash = 'a'.repeat(64);
    expect(() =>
      session._handleIncomingMessage(
        createEnvelope(MESSAGE_TYPES.ASSET_CHUNK, 'peer_other', {
          transferId: 'tx_bad_b64',
          hash: validHash,
          index: 0,
          totalChunks: 1,
          data: '%%%NOT_VALID_BASE64%%%',
        }),
        null,
        'peer_other',
        'broadcast',
      ),
    ).not.toThrow();
    expect(errors.some((m) => m.includes('malformed asset chunk'))).toBe(true);

    // ASSET_NOT_FOUND clears pending request so a later peer can supply the asset
    session._pendingAssetRequests.add(validHash);
    session._handleIncomingMessage(
      createEnvelope(MESSAGE_TYPES.ASSET_NOT_FOUND, 'peer_other', { hash: validHash }),
      null,
      'peer_other',
      'broadcast',
    );
    expect(session._pendingAssetRequests.has(validHash)).toBe(false);

    // switchDocStore clears stale server key mismatch state
    session._serverKeyMismatch = true;
    session._serverKeyMismatchCanOverride = true;
    session._pendingServerPublicKey = 'stale_key';
    session.switchDocStore(docB, { role: 'editor' });
    expect(session._serverKeyMismatch).toBe(false);
    expect(session._serverKeyMismatchCanOverride).toBe(false);
    expect(session._pendingServerPublicKey).toBe('');
    expect(docB.isReadOnly()).toBe(false);

    // SYSTEM_LOCKDOWN clears WebRTC connected count and reference immediately
    const fakeWebRtc = { destroy: vi.fn(), getConnectedPeerIds: () => [] };
    session._webrtc = fakeWebRtc;
    session._webrtcConnectedCount = 3;
    session._webrtcDiagnostics = { connectionType: 'relay' };
    session.security.verifyAndApplyLockdown = vi.fn().mockResolvedValue({
      valid: true,
      state: { active: true, epoch: 2 },
    });
    session._handleSignalingEvent({ type: 'SYSTEM_LOCKDOWN' });

    return Promise.resolve().then(() => {
      expect(fakeWebRtc.destroy).toHaveBeenCalledTimes(1);
      expect(session._webrtc).toBeNull();
      expect(session._webrtcConnectedCount).toBe(0);
      expect(session._webrtcDiagnostics).toBeNull();
      session.destroy();
      docA.destroy();
      docB.destroy();
    });
  });

  it('SignalingRoom handleTriggerUnlock does not bump epoch or restore editor role on unsolved sockets', async () => {
    const room = new SignalingRoom({}, {});
    await room._initPromise;
    const host = await generateHostKeypair(true);
    const hostPub = await exportPublicKeySpki(host.publicKey);
    const roomId = 'unlock-unsolved-room';

    const createRes = await room.fetch(
      new Request('https://worker.test/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId, title: 'Unlock Guard Test', hostPublicKey: hostPub }),
      }),
    );
    expect(createRes.status).toBe(200);

    const solvedWs = createFakeSocket();
    const unsolvedWs = createFakeSocket();

    room.attachSocket('peer_solved_1', solvedWs, {
      roomId,
      role: 'editor',
      invitedRole: 'editor',
      epoch: 1,
    });
    room.attachSocket('peer_unsolved_1', unsolvedWs, {
      roomId,
      role: 'editor',
      invitedRole: 'editor',
      epoch: 1,
      requirePop: true,
      peerPublicKey: 'dummy_pubkey',
    });

    const lockRes = await room.fetch(
      await signedHostRequest(`https://worker.test/api/rooms/${roomId}/lockdown`, roomId, host, 'lockdown', 1, { reason: 'audit' }),
    );
    expect(lockRes.status).toBe(200);

    const unlockRes = await room.fetch(
      await signedHostRequest(`https://worker.test/api/rooms/${roomId}/unlock`, roomId, host, 'unlock', 1, {}),
    );
    expect(unlockRes.status).toBe(200);
    const unlockJson = await unlockRes.json();

    expect(room._sessions.get('peer_solved_1').epoch).toBe(unlockJson.newEpoch);
    expect(room._sessions.get('peer_solved_1').role).toBe('editor');
    expect(room._sessions.get('peer_solved_1').lockedDown).toBe(false);

    // Unsolved socket must NOT be upgraded to the post-unlock epoch or editor role
    expect(room._sessions.get('peer_unsolved_1').epoch).toBe(1);
    expect(room._sessions.get('peer_unsolved_1').role).toBe('viewer');
    expect(room._sessions.get('peer_unsolved_1').lockedDown).toBe(true);
  });

  it('PersistenceAdapter.loadBoard returns unavailable and temporaryMemory flags on UnknownError fallback when board is absent', async () => {
    const unknownErr = Object.assign(new Error('Internal error opening backing store'), {
      name: 'UnknownError',
    });
    const failingDb = {
      isSupported: () => true,
      open: vi.fn().mockResolvedValue({}),
      get: vi.fn().mockRejectedValue(unknownErr),
      put: vi.fn(),
      delete: vi.fn(),
      getAll: vi.fn(),
      getAllByIndex: vi.fn(),
      deleteMany: vi.fn(),
      close: vi.fn(),
    };

    const adapter = new PersistenceAdapter({ dbService: failingDb });
    const result = await adapter.loadBoard('room-missing-fallback');

    expect(result.found).toBe(false);
    expect(result.corrupted).toBe(false);
    expect(result.unavailable).toBe(true);
    expect(result.temporaryMemory).toBe(true);
    expect(adapter.getStatus().temporaryMemory).toBe(true);
    expect(adapter.getStatus().status).toBe('unavailable');
  });
});
