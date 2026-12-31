import { describe, expect, it } from 'vitest';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { CollabSession } from '../../src/collaboration/collab-session.js';
import { HostKeyStore, PeerSecurityManager } from '../../src/collaboration/peer-security.js';
import { MESSAGE_TYPES, createEnvelope, uint8ToBase64 } from '../../src/collaboration/message-protocol.js';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import {
  generateEd25519Keypair,
  exportEd25519PublicKeySpki,
  signEd25519Canonical,
} from '../../src/utils/crypto.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

describe('Phase 1A Client Security: Mutual PoP, Viewer Enforcement, Lockdown & Keystore', () => {
  it('enforces non-extractable ECDSA P-256 Host Keypair in HostKeyStore', async () => {
    const keystore = new HostKeyStore(null);
    const kp = await keystore.getOrCreateHostKeypair('room-host-key');
    expect(kp).toBeTruthy();
    expect(kp.privateKey.extractable).toBe(false);

    // Attempting to export raw private key (e.g. via XSS) must throw
    await expect(crypto.subtle.exportKey('pkcs8', kp.privateKey)).rejects.toThrow();
  });

  it('completes Mutual Peer Proof-of-Possession handshake and rejects forged PoP', async () => {
    const serverKp = await generateEd25519Keypair();
    const serverPubSpki = await exportEd25519PublicKeySpki(serverKp.publicKey);
    const now = Math.floor(Date.now() / 1000);

    const mgrAlice = new PeerSecurityManager({ roomId: 'room-pop', peerId: 'peer_alice' });
    const mgrBob = new PeerSecurityManager({ roomId: 'room-pop', peerId: 'peer_bob' });
    const alicePub = await mgrAlice.initSessionIdentity();
    const bobPub = await mgrBob.initSessionIdentity();

    const ticketAlice = {
      aud: 'nym-board-client',
      roomId: 'room-pop',
      sessionId: 'sess_a1',
      peerId: 'peer_alice',
      peerPublicKey: alicePub,
      jti: 'jti_alice_001',
      role: 'editor',
      epoch: 1,
      iat: now,
      exp: now + 3600,
    };
    const sigAlice = await signEd25519Canonical(serverKp.privateKey, ticketAlice);

    const ticketBob = {
      aud: 'nym-board-client',
      roomId: 'room-pop',
      sessionId: 'sess_b1',
      peerId: 'peer_bob',
      peerPublicKey: bobPub,
      jti: 'jti_bob_001',
      role: 'viewer',
      epoch: 1,
      iat: now,
      exp: now + 3600,
    };
    const sigBob = await signEd25519Canonical(serverKp.privateKey, ticketBob);

    await mgrAlice.processWelcomePayload({
      serverPublicKey: serverPubSpki,
      sessionTicket: ticketAlice,
      serverSignature: sigAlice,
      serverTime: now,
    });
    await mgrBob.processWelcomePayload({
      serverPublicKey: serverPubSpki,
      sessionTicket: ticketBob,
      serverSignature: sigBob,
      serverTime: now,
    });

    // Alice validates Bob's AUTH_HELLO and sends AUTH_CHALLENGE
    const bobHello = mgrBob.createAuthHelloPayload();
    const helloRes = await mgrAlice.handleAuthHello('peer_bob', bobHello);
    expect(helloRes.valid).toBe(true);
    expect(helloRes.verified).toBe(false);
    expect(helloRes.challenge).toBeDefined();

    // Bob signs AUTH_CHALLENGE
    const proof = await mgrBob.signPeerPopChallenge(
      helloRes.challenge.challengeNonce,
      null,
      helloRes.challenge.sessionId,
    );

    // Malicious attempt with wrong signature fails
    const badProofRes = await mgrAlice.handleAuthProof('peer_bob', { signature: 'AAAA' });
    expect(badProofRes.valid).toBe(false);

    // Re-initiate valid hello -> challenge -> valid proof succeeds and binds viewer role
    const helloRes2 = await mgrAlice.handleAuthHello('peer_bob', mgrBob.createAuthHelloPayload());
    const proof2 = await mgrBob.signPeerPopChallenge(
      helloRes2.challenge.challengeNonce,
      null,
      helloRes2.challenge.sessionId,
    );
    const okRes = await mgrAlice.handleAuthProof('peer_bob', proof2);
    expect(okRes.valid).toBe(true);
    expect(okRes.role).toBe('viewer');
    expect(mgrAlice.getPeerRole('peer_bob')).toBe('viewer');
    expect(mgrAlice.isPeerVerified('peer_bob')).toBe(true);
  });

  it('enforces Read-Only DocStore on Viewer and drops injected YJS_UPDATE from malicious Viewer peer', () => {
    const editorStore = new DocStore('room-viewer-guard');
    const securityEvents = [];
    const errors = [];

    const editorSession = new CollabSession({
      docStore: editorStore,
      role: 'editor',
      signalingConfig: { signalingUrl: '', isWorkerConfigured: false, iceServers: [], hasTurnServer: false },
      BroadcastChannelImpl: undefined,
      PeerConnectionImpl: undefined,
      onSecurityEvent: (ev) => securityEvents.push(ev),
      onError: (msg) => errors.push(msg),
    });

    // Mark remote peer as 'viewer'
    editorSession.security.setPeerRoleFromSignaling('peer_rogue_viewer', 'viewer');

    // Construct a rogue Yjs update in an isolated store
    const rogueStore = new DocStore('room-viewer-guard');
    rogueStore.addObject(
      createBoardObject(OBJECT_TYPES.RECT, { id: 'rogue_rect', x: 10, y: 10, width: 50, height: 50 }),
    );
    const rogueBytes = rogueStore.encodeState();
    const rogueEnv = createEnvelope(
      MESSAGE_TYPES.YJS_UPDATE,
      'peer_rogue_viewer',
      uint8ToBase64(rogueBytes),
    );

    // Simulate incoming rogue Yjs update over DataChannel
    editorSession._handleIncomingMessage(rogueEnv, rogueBytes, 'peer_rogue_viewer', 'webrtc');

    // Editor's DocStore MUST remain clean (0 objects)
    expect(editorStore.getObjectCount()).toBe(0);
    expect(securityEvents.some((e) => e.type === 'viewer-mutation-blocked')).toBe(true);
    expect(errors.some((e) => e.includes('Blocked unauthorized mutation'))).toBe(true);

    // Verify Read-Only DocStore blocks local writes while allowing remote sync
    const viewerStore = new DocStore('room-viewer-guard');
    viewerStore.setReadOnly(true);
    expect(() =>
      viewerStore.addObject(createBoardObject(OBJECT_TYPES.RECT, { id: 'local_rect', x: 0, y: 0, width: 40, height: 40 })),
    ).toThrow(/read-only/i);

    // Viewer can still apply authorized remote editor updates
    viewerStore.applyUpdate(rogueBytes, 'remote');
    expect(viewerStore.getObjectCount()).toBe(1);

    editorSession.destroy();
    editorStore.destroy();
    rogueStore.destroy();
    viewerStore.destroy();
  });

  it('verifies server-signed SYSTEM_LOCKDOWN, rejects fake lockdowns, persists across restart, and unlocks safely', async () => {
    const serverKp = await generateEd25519Keypair();
    const serverPubSpki = await exportEd25519PublicKeySpki(serverKp.publicKey);
    const storage = createMemoryStorage();
    const now = Math.floor(Date.now() / 1000);

    const mgr = new PeerSecurityManager({
      roomId: 'room-lockdown-1',
      peerId: 'peer_1',
      storage,
    });
    await mgr.processWelcomePayload({
      serverPublicKey: serverPubSpki,
      serverTime: now,
      epoch: 1,
      role: 'editor',
    });

    // 1. Fake lockdown with invalid signature must be rejected
    const fakeLock = {
      type: 'SYSTEM_LOCKDOWN',
      roomId: 'room-lockdown-1',
      reason: 'fake_peer_attack',
      epoch: 1,
      timestamp: now,
      lockdownId: 'lock_fake_1',
      serverSignature: 'AAAA_INVALID_SIG',
    };
    const fakeRes = await mgr.verifyAndApplyLockdown(fakeLock);
    expect(fakeRes.valid).toBe(false);
    expect(mgr.isLockedDown()).toBe(false);

    // 2. Genuine server-signed SYSTEM_LOCKDOWN succeeds & persists
    const body = {
      type: 'SYSTEM_LOCKDOWN',
      roomId: 'room-lockdown-1',
      reason: 'maintenance_read_only',
      epoch: 1,
      timestamp: now,
      lockdownId: 'lock_real_1',
    };
    const sig = await signEd25519Canonical(serverKp.privateKey, body);
    const realRes = await mgr.verifyAndApplyLockdown({ ...body, serverSignature: sig });
    expect(realRes.valid).toBe(true);
    expect(mgr.isLockedDown()).toBe(true);

    // 3. Duplicate lockdownId replay is ignored
    const dupRes = await mgr.verifyAndApplyLockdown({ ...body, serverSignature: sig });
    expect(dupRes.valid).toBe(false);
    expect(dupRes.duplicate).toBe(true);

    // 4. Simulate browser reload: new PeerSecurityManager loads persisted lockdown from storage
    const mgrAfterReload = new PeerSecurityManager({
      roomId: 'room-lockdown-1',
      peerId: 'peer_1_reloaded',
      storage,
    });
    expect(mgrAfterReload.isLockedDown()).toBe(true);
    await mgrAfterReload.processWelcomePayload({ serverPublicKey: serverPubSpki, serverTime: now });

    // 5. Server-signed SYSTEM_UNLOCK clears lockdown
    const unlockBody = {
      type: 'SYSTEM_UNLOCK',
      roomId: 'room-lockdown-1',
      epoch: 2,
      timestamp: now,
      unlockId: 'unlock_1',
    };
    const unlockSig = await signEd25519Canonical(serverKp.privateKey, unlockBody);
    const unlockRes = await mgrAfterReload.verifyAndClearLockdown({ ...unlockBody, serverSignature: unlockSig });
    expect(unlockRes.valid).toBe(true);
    expect(mgrAfterReload.isLockedDown()).toBe(false);
  });
});
