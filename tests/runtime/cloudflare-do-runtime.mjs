/**
 * Real Cloudflare Runtime Verification (Miniflare / workerd + Real SQLite Durable Objects)
 * NOTE: Strictly separated from Vitest mocked unit tests.
 * Executes real Cloudflare Workers runtime (`workerd`), real DO SQLite (`state.storage.sql` + `transactionSync()`),
 * and real WebSocket Proof-of-Possession / Token State Machine handshakes.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unstable_startWorker } from 'wrangler';
import WebSocket from 'ws';
import {
  canonicalJson,
  sha256Hex,
  generateHostKeypair,
  generateSessionKeypair,
  exportPublicKeySpki,
  signEcdsaCanonicalEnvelope,
  verifyEd25519Canonical,
} from '../../src/utils/crypto.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');

async function signHostEnvelope(hostPrivateKey, roomId, action, epoch, actionParams, requestId) {
  const timestamp = Math.floor(Date.now() / 1000);
  const payloadHash = await sha256Hex(canonicalJson(actionParams || {}));
  const core = { requestId, roomId, action, epoch, timestamp, payloadHash };
  const hostSignature = await signEcdsaCanonicalEnvelope(hostPrivateKey, core);
  return { ...core, actionParams, hostSignature };
}

async function connectAndSolvePop(wsUrl, sessionKeypair, { origin = 'https://nayeem9official.github.io' } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, origin ? { origin } : undefined);
    const messages = [];
    let resolved = false;

    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        ws.terminate();
        reject(new Error(`Timed out waiting for welcome. Received: ${JSON.stringify(messages)}`));
      }
    }, 6000);

    ws.on('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      if (!resolved) {
        resolved = true;
        resolve({ rejected: true, statusCode: res.statusCode });
      }
    });

    ws.on('message', async (raw) => {
      const msg = JSON.parse(raw.toString());
      messages.push(msg);

      if (msg.type === 'auth-challenge') {
        assert.ok(msg.sessionId, 'Cloudflare DO auth-challenge MUST include sessionId');
        const challengeStr = `NYM_CHALLENGE:${msg.challengeNonce}:${msg.sessionId}`;
        const sig = await signEcdsaCanonicalEnvelope(sessionKeypair.privateKey, { challenge: challengeStr });
        ws.send(JSON.stringify({ type: 'auth-challenge-response', signature: sig }));
      } else if (msg.type === 'welcome') {
        clearTimeout(timer);
        if (!resolved) {
          resolved = true;
          resolve({ rejected: false, ws, welcome: msg, messages });
        }
      }
    });

    ws.on('close', (code, reasonBuf) => {
      clearTimeout(timer);
      if (!resolved) {
        resolved = true;
        resolve({ rejected: false, closed: true, closeCode: code, closeReason: reasonBuf.toString(), messages });
      }
    });

    ws.on('error', (err) => {
      if (!resolved) {
        clearTimeout(timer);
        resolved = true;
        reject(err);
      }
    });
  });
}

async function runCloudflareRuntimeTests() {
  let cfWorker = null;
  let startupTimer = null;
  try {
    cfWorker = await Promise.race([
      unstable_startWorker({
        config: path.join(ROOT, 'tests/runtime/wrangler.test.toml'),
        dev: {
          remote: false,
          server: { hostname: '127.0.0.1', port: 0 },
          persist: false,
          logLevel: 'error',
        },
      }),
      new Promise((_, reject) => {
        startupTimer = setTimeout(() => {
          reject(new Error('workerd failed to become ready within 15000ms (check workerd binary/CPU compatibility)'));
        }, 15000);
      }),
    ]);
    clearTimeout(startupTimer);

    const baseUrlObj = await cfWorker.url;
    const baseHttpUrl = baseUrlObj.toString().replace(/\/$/, '');
    const baseWsUrl = baseHttpUrl.replace(/^http/, 'ws');
    const originHeaders = { Origin: 'https://nayeem9official.github.io', 'Content-Type': 'application/json' };
    const roomId = `cf-room-${Date.now().toString(36)}`;

    // 1. /health and /api/auth/pubkey (real workerd route)
    const health = await fetch(`${baseHttpUrl}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, service: 'nym-board-signaling' });

    const pubkeyRes = await fetch(`${baseHttpUrl}/api/auth/pubkey?room=${roomId}`);
    assert.equal(pubkeyRes.status, 200);
    const pubkeyBody = await pubkeyRes.json();
    assert.ok(pubkeyBody.serverPublicKey.length > 20, 'Server Ed25519 SPKI public key must be populated');
    console.log('PASS  [workerd/SQLite] /health and persistent Ed25519 /api/auth/pubkey');

    // 1b. /api/generate-diagram inside real workerd (unbound 503 + mocked env.AI 200, zero external network)
    const aiUnboundRes = await fetch(`${baseHttpUrl}/api/generate-diagram`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify({ prompt: 'Client calls Worker and Durable Object' }),
    });
    assert.equal(aiUnboundRes.status, 503, 'Unbound env.AI MUST return clean HTTP 503 in workerd');
    assert.equal(
      aiUnboundRes.headers.get('Access-Control-Allow-Origin'),
      'https://nayeem9official.github.io',
    );
    const aiUnboundBody = await aiUnboundRes.json();
    assert.match(aiUnboundBody.error || '', /not configured/i);

    const aiMockRes = await fetch(`${baseHttpUrl}/api/generate-diagram`, {
      method: 'POST',
      headers: { ...originHeaders, 'X-Test-Mock-Ai': '1' },
      body: JSON.stringify({ prompt: 'Client calls Worker and Durable Object' }),
    });
    assert.equal(aiMockRes.status, 200, 'Mocked env.AI MUST return HTTP 200 in workerd');
    assert.equal(
      aiMockRes.headers.get('Access-Control-Allow-Origin'),
      'https://nayeem9official.github.io',
    );
    const aiMockBody = await aiMockRes.json();
    assert.equal(aiMockBody.ok, true);
    assert.match(aiMockBody.mermaid || '', /^flowchart LR\n/);
    assert.ok(!String(aiMockBody.mermaid || '').includes('```'), 'Markdown fences must be stripped');
    console.log('PASS  [workerd/SQLite] /api/generate-diagram unbound 503 & mocked env.AI 200 (offline)');

    // 2. C-1: Create room & block unauthenticated overwrite in real SQLite Durable Object
    const hostA = await generateHostKeypair(true);
    const hostAPub = await exportPublicKeySpki(hostA.publicKey);
    const hostB = await generateHostKeypair(true);
    const hostBPub = await exportPublicKeySpki(hostB.publicKey);

    const createRes = await fetch(`${baseHttpUrl}/api/rooms`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify({ roomId, title: 'Real CF DO Board', hostPublicKey: hostAPub }),
    });
    assert.equal(createRes.status, 200);

    const hijackRes = await fetch(`${baseHttpUrl}/api/rooms`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify({ roomId, title: 'Hijacked', hostPublicKey: hostBPub }),
    });
    assert.equal(hijackRes.status, 409, 'Duplicate room registration MUST fail with 409 in real DO SQLite');
    console.log('PASS  [workerd/SQLite] C-1 room creation & overwrite rejection');

    // 3. Mint signed Editor & Viewer invites
    const editorInvReq = await signHostEnvelope(
      hostA.privateKey,
      roomId,
      'issue_invite',
      1,
      { role: 'editor', jti: 'jti_cf_editor_1' },
      'req_cf_inv_1',
    );
    const editorInvRes = await fetch(`${baseHttpUrl}/api/rooms/${roomId}/invites`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify(editorInvReq),
    });
    assert.equal(editorInvRes.status, 200);
    const editorInvData = await editorInvRes.json();

    const viewerInvReq = await signHostEnvelope(
      hostA.privateKey,
      roomId,
      'issue_invite',
      1,
      { role: 'viewer', jti: 'jti_cf_viewer_1' },
      'req_cf_inv_2',
    );
    const viewerInvRes = await fetch(`${baseHttpUrl}/api/rooms/${roomId}/invites`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify(viewerInvReq),
    });
    assert.equal(viewerInvRes.status, 200);
    const viewerInvData = await viewerInvRes.json();

    // 4. Reject missing Origin (403), unauthenticated WS (401), and malformed epoch=abc (400)
    const aliceKp = await generateSessionKeypair();
    const alicePub = await exportPublicKeySpki(aliceKp.publicKey);
    const missingOriginWs = await connectAndSolvePop(
      `${baseWsUrl}/ws?room=${roomId}&peerId=peer_no_origin&epoch=1&pubkey=${encodeURIComponent(alicePub)}&invite=${encodeURIComponent(editorInvData.inviteToken)}`,
      aliceKp,
      { origin: '' },
    );
    assert.equal(missingOriginWs.rejected, true);
    assert.equal(missingOriginWs.statusCode, 403);

    const unauthWs = await connectAndSolvePop(
      `${baseWsUrl}/ws?room=${roomId}&peerId=peer_unauth&role=editor&pubkey=${encodeURIComponent(alicePub)}`,
      aliceKp,
    );
    assert.equal(unauthWs.rejected, true);
    assert.equal(unauthWs.statusCode, 401);

    const nanEpochWs = await connectAndSolvePop(
      `${baseWsUrl}/ws?room=${roomId}&peerId=peer_nan&epoch=abc&pubkey=${encodeURIComponent(alicePub)}`,
      aliceKp,
    );
    assert.equal(nanEpochWs.rejected, true);
    assert.equal(nanEpochWs.statusCode, 400);
    console.log('PASS  [workerd/SQLite] C-4 & M-1 Origin 403, unsigned query role 401, and NaN epoch 400 rejected on real WS upgrade');

    // 5. Real WebSocket PoP handshake (Editor + Viewer with spoofed ?role=editor)
    const aliceConn = await connectAndSolvePop(
      `${baseWsUrl}/ws?room=${roomId}&peerId=peer_alice_cf&epoch=1&pubkey=${encodeURIComponent(alicePub)}&invite=${encodeURIComponent(editorInvData.inviteToken)}`,
      aliceKp,
    );
    assert.equal(aliceConn.rejected, false);
    assert.equal(aliceConn.welcome.role, 'editor');
    assert.equal(aliceConn.welcome.sessionTicket.roomId, roomId);
    assert.equal(
      await verifyEd25519Canonical(
        aliceConn.welcome.serverPublicKey,
        aliceConn.welcome.sessionTicket,
        aliceConn.welcome.serverSignature,
      ),
      true,
    );

    const bobKp = await generateSessionKeypair();
    const bobPub = await exportPublicKeySpki(bobKp.publicKey);
    const bobConn = await connectAndSolvePop(
      `${baseWsUrl}/ws?room=${roomId}&peerId=peer_bob_cf&role=editor&epoch=1&pubkey=${encodeURIComponent(bobPub)}&invite=${encodeURIComponent(viewerInvData.inviteToken)}`,
      bobKp,
    );
    assert.equal(bobConn.welcome.role, 'viewer', 'Viewer invite MUST stay viewer even if ?role=editor is injected');
    assert.equal(bobConn.welcome.peerRoles.peer_alice_cf, 'editor');

    // Reusing committed editor jti MUST fail 409 in real DO SQLite!
    const replayWs = await connectAndSolvePop(
      `${baseWsUrl}/ws?room=${roomId}&peerId=peer_replay_cf&epoch=1&pubkey=${encodeURIComponent(alicePub)}&invite=${encodeURIComponent(editorInvData.inviteToken)}`,
      aliceKp,
    );
    assert.equal(replayWs.rejected, true);
    assert.equal(replayWs.statusCode, 409);

    // Reconnecting the authenticated peer with its Ed25519-signed sessionTicket MUST succeed & solve fresh PoP
    const ticketEnvelopeB64 = Buffer.from(
      JSON.stringify({
        ticket: aliceConn.welcome.sessionTicket,
        serverSignature: aliceConn.welcome.serverSignature,
      }),
      'utf8',
    ).toString('base64url');
    const aliceResumed = await connectAndSolvePop(
      `${baseWsUrl}/ws?room=${roomId}&peerId=peer_alice_cf&epoch=1&pubkey=${encodeURIComponent(alicePub)}&ticket=${encodeURIComponent(ticketEnvelopeB64)}`,
      aliceKp,
    );
    assert.equal(aliceResumed.rejected, false);
    assert.equal(aliceResumed.welcome.role, 'editor');
    assert.ok(aliceResumed.welcome.sessionTicket.jti, 'Resumed sessionTicket MUST preserve jti for P2P AUTH_HELLO');
    // Replace reference so downstream ping/transfer assertions use active resumed socket
    aliceConn.ws = aliceResumed.ws;
    console.log('PASS  [workerd/SQLite] H-1, H-3, M-3 live WebSocket PoP, jti replay block & sessionTicket resumption');

    // 6. Real DO SQLite Lockdown & Unlock persistence + Ownership transfer purge
    const lockReq = await signHostEnvelope(hostA.privateKey, roomId, 'lockdown', 1, { reason: 'cf_audit' }, 'req_cf_lock_1');
    const lockRes = await fetch(`${baseHttpUrl}/api/rooms/${roomId}/lockdown`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify(lockReq),
    });
    assert.equal(lockRes.status, 200);
    const lockJson = await lockRes.json();
    assert.equal(lockJson.lockdown.roomId, roomId);
    assert.equal(lockJson.lockdown.epoch, 1);

    const pongPromise = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Timed out waiting for hibernation pong')), 3000);
      const onMsg = (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'pong') {
          clearTimeout(t);
          aliceConn.ws.off('message', onMsg);
          resolve(msg);
        }
      };
      aliceConn.ws.on('message', onMsg);
    });
    aliceConn.ws.send(JSON.stringify({ type: 'ping' }));
    const pongMsg = await pongPromise;
    assert.equal(pongMsg.type, 'pong');
    console.log('PASS  [workerd/SQLite] WebSocket Hibernation ping/pong round-trip');

    const unlockReq = await signHostEnvelope(hostA.privateKey, roomId, 'unlock', 1, {}, 'req_cf_unlock_1');
    const unlockRes = await fetch(`${baseHttpUrl}/api/rooms/${roomId}/unlock`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify(unlockReq),
    });
    assert.equal(unlockRes.status, 200);
    const unlockJson = await unlockRes.json();
    assert.equal(unlockJson.newEpoch, 2);

    // Ownership transfer at epoch 2 -> newEpoch 3 & closes live sockets with 4402
    const xferEnv = {
      requestId: 'req_cf_xfer_1',
      action: 'transfer_ownership',
      roomId,
      targetHostPublicKey: hostBPub,
      epoch: 2,
      timestamp: Math.floor(Date.now() / 1000),
    };
    const xferSig = await signEcdsaCanonicalEnvelope(hostA.privateKey, xferEnv);
    const aliceClosedPromise = new Promise((r) => aliceConn.ws.once('close', (code) => r(code)));
    const bobClosedPromise = new Promise((r) => bobConn.ws.once('close', (code) => r(code)));

    const xferRes = await fetch(`${baseHttpUrl}/api/rooms/${roomId}/transfer`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify({
        roomId,
        targetHostPublicKey: hostBPub,
        transferEnvelope: xferEnv,
        currentHostSignature: xferSig,
      }),
    });
    assert.equal(xferRes.status, 200);
    assert.equal((await xferRes.json()).newEpoch, 3);
    assert.equal(await aliceClosedPromise, 4402);
    assert.equal(await bobClosedPromise, 4402);
    console.log('PASS  [workerd/SQLite] C-2, C-3, H-4, H-5 real SQLite lockdown/unlock & ownership transfer purge (4402)');

    console.log('\nALL REAL CLOUDFLARE WORKERD + DURABLE OBJECT SQLITE RUNTIME TESTS PASSED.');
  } finally {
    if (startupTimer) clearTimeout(startupTimer);
    if (cfWorker) {
      await cfWorker.dispose();
    }
  }
}

runCloudflareRuntimeTests()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('CLOUDFLARE RUNTIME TEST FAILURE:', err);
    process.exit(1);
  });
