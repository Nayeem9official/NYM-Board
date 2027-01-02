import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import workerEntry, { handleTurnCredentials, sanitizeIceServers } from '../../worker/signaling.js';
import {
  DEFAULT_STUN_ICE_SERVERS,
  TURN_CREDENTIAL_TTL_SECONDS,
  TURN_RATE_LIMIT_MAX,
} from '../../worker/constants.js';
import {
  DEFAULT_FALLBACK_ICE_SERVERS,
  ICE_CACHE_REFRESH_BUFFER_SECONDS,
  ICE_FETCH_TIMEOUT_MS,
  IceCredentialsManager,
} from '../../src/networking/ice-config.js';
import { WebRTCManager } from '../../src/networking/webrtc-manager.js';
import { CollabSession } from '../../src/collaboration/collab-session.js';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { generateHostKeypair } from '../../src/utils/crypto.js';

class MockDataChannel {
  constructor(label = 'nym-sync') {
    this.label = label;
    this.readyState = 'open';
    this._listeners = new Map();
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }
  emit(type, event = {}) {
    for (const fn of this._listeners.get(type) || []) fn(event);
  }
  send() {}
  close() {
    this.readyState = 'closed';
  }
}

class DiagnosticMockRTCPeerConnection {
  constructor(config = {}) {
    this.config = config;
    this.signalingState = 'stable';
    this.connectionState = 'new';
    this.iceConnectionState = 'new';
    this.iceGatheringState = 'new';
    this.localDescription = null;
    this.remoteDescription = null;
    this._listeners = new Map();
    this.restartIceCalls = 0;
    this.offerOptions = [];
    this.createdChannel = null;
    this._statsReport = new Map();
  }
  setConfiguration(nextConfig) {
    this.config = nextConfig;
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }
  emit(type, event = {}) {
    for (const fn of this._listeners.get(type) || []) fn(event);
  }
  createDataChannel(label) {
    this.createdChannel = new MockDataChannel(label);
    return this.createdChannel;
  }
  async createOffer(options = undefined) {
    this.offerOptions.push(options || null);
    return { type: 'offer', sdp: 'v=0-mock-offer' };
  }
  async createAnswer() {
    return { type: 'answer', sdp: 'v=0-mock-answer' };
  }
  async setLocalDescription(desc) {
    this.localDescription = desc;
    this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
  }
  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
    this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
  }
  async addIceCandidate() {}
  restartIce() {
    this.restartIceCalls += 1;
  }
  async getStats() {
    return this._statsReport;
  }
  close() {
    this.connectionState = 'closed';
  }
}

describe('Phase C: Cloudflare Worker POST /turn-credentials', () => {
  const allowedOrigin = 'https://nym-board.pages.dev';

  it('fetches ephemeral TURN credentials without leaking secrets and enforces strict security headers', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        iceServers: [
          { urls: 'stun:stun.cloudflare.com:3478' },
          {
            urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp'],
            username: 'ephemeral-turn-user',
            credential: 'ephemeral-turn-credential',
          },
          { urls: 'javascript:alert(1)' },
        ],
      }),
    });

    const env = {
      ALLOWED_ORIGINS: allowedOrigin,
      TURN_TOKEN_ID: 'turn_key_id_secret_123',
      TURN_TOKEN_API_TOKEN: 'super_secret_cf_api_token_xyz',
      FETCH_IMPL: fetchMock,
    };

    const res = await workerEntry.fetch(
      new Request('https://worker.test/turn-credentials', {
        method: 'POST',
        headers: {
          Origin: allowedOrigin,
          'Content-Type': 'application/json',
          'CF-Connecting-IP': '198.51.100.10',
        },
        body: JSON.stringify({ roomId: 'board-room-1' }),
      }),
      env,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(allowedOrigin);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Cache-Control')).toBe('no-store');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [upstreamUrl, upstreamOpts] = fetchMock.mock.calls[0];
    expect(upstreamUrl).toBe(
      'https://rtc.live.cloudflare.com/v1/turn/keys/turn_key_id_secret_123/credentials/generate-ice-servers',
    );
    expect(upstreamOpts.headers.Authorization).toBe('Bearer super_secret_cf_api_token_xyz');
    expect(JSON.parse(upstreamOpts.body)).toEqual({ ttl: TURN_CREDENTIAL_TTL_SECONDS });

    const text = await res.text();
    expect(text).not.toContain('turn_key_id_secret_123');
    expect(text).not.toContain('super_secret_cf_api_token_xyz');

    const payload = JSON.parse(text);
    expect(payload.ok).toBe(true);
    expect(payload.fallback).toBe(false);
    expect(payload.ttl).toBe(TURN_CREDENTIAL_TTL_SECONDS);
    expect(payload.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(payload.iceServers).toEqual([
      { urls: 'stun:stun.cloudflare.com:3478' },
      {
        urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp'],
        username: 'ephemeral-turn-user',
        credential: 'ephemeral-turn-credential',
      },
    ]);
  });

  it('gracefully returns HTTP 200 public STUN fallback when TURN secrets are missing or upstream fails', async () => {
    const unconfiguredRes = await handleTurnCredentials(
      new Request('https://worker.test/turn-credentials', { method: 'POST' }),
      {},
    );
    expect(unconfiguredRes.status).toBe(200);
    const unconfiguredJson = await unconfiguredRes.json();
    expect(unconfiguredJson.ok).toBe(true);
    expect(unconfiguredJson.fallback).toBe(true);
    expect(unconfiguredJson.reason).toBe('unconfigured');
    expect(unconfiguredJson.iceServers).toEqual(DEFAULT_STUN_ICE_SERVERS);

    const upstreamErrRes = await handleTurnCredentials(
      new Request('https://worker.test/turn-credentials', { method: 'POST' }),
      {
        TURN_TOKEN_ID: 'turn_key_id_1234',
        TURN_TOKEN_API_TOKEN: 'cf_token_5678',
        FETCH_IMPL: vi.fn().mockResolvedValue({ ok: false, status: 502 }),
      },
    );
    expect(upstreamErrRes.status).toBe(200);
    const errJson = await upstreamErrRes.json();
    expect(errJson.fallback).toBe(true);
    expect(errJson.reason).toBe('upstream_error');
    expect(errJson.iceServers).toEqual(DEFAULT_STUN_ICE_SERVERS);

    const timeoutErrRes = await handleTurnCredentials(
      new Request('https://worker.test/turn-credentials', { method: 'POST' }),
      {
        TURN_TOKEN_ID: 'turn_key_id_1234',
        TURN_TOKEN_API_TOKEN: 'cf_token_5678',
        FETCH_IMPL: vi.fn().mockRejectedValue(new Error('network down')),
      },
    );
    expect(timeoutErrRes.status).toBe(200);
    const timeoutJson = await timeoutErrRes.json();
    expect(timeoutJson.fallback).toBe(true);
    expect(timeoutJson.iceServers).toEqual(DEFAULT_STUN_ICE_SERVERS);
  });

  it('validates method/roomId, CORS preflight, and enforces per-IP rate limiting', async () => {
    const getRes = await handleTurnCredentials(
      new Request('https://worker.test/turn-credentials', { method: 'GET' }),
      {},
    );
    expect(getRes.status).toBe(405);

    const badRoomRes = await handleTurnCredentials(
      new Request('https://worker.test/turn-credentials', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: 'bad room with spaces!' }),
      }),
      {},
    );
    expect(badRoomRes.status).toBe(400);

    expect(
      sanitizeIceServers([
        { urls: 'http://not-ice.example' },
        { urls: 'turns:relay.example:5349', username: 'u', credential: 'p' },
      ]),
    ).toEqual([{ urls: 'turns:relay.example:5349', username: 'u', credential: 'p' }]);

    const env = { ALLOWED_ORIGINS: allowedOrigin };
    const blockedOrigin = await workerEntry.fetch(
      new Request('https://worker.test/turn-credentials', {
        method: 'POST',
        headers: { Origin: 'https://evil.example', 'CF-Connecting-IP': '198.51.100.88' },
      }),
      env,
    );
    expect(blockedOrigin.status).toBe(403);

    const preflight = await workerEntry.fetch(
      new Request('https://worker.test/turn-credentials', {
        method: 'OPTIONS',
        headers: { Origin: allowedOrigin },
      }),
      env,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(allowedOrigin);

    const ip = '203.0.113.199';
    for (let i = 0; i < TURN_RATE_LIMIT_MAX; i += 1) {
      const ok = await workerEntry.fetch(
        new Request('https://worker.test/turn-credentials', {
          method: 'POST',
          headers: { Origin: allowedOrigin, 'CF-Connecting-IP': ip },
        }),
        env,
      );
      expect(ok.status).toBe(200);
    }

    const limited = await workerEntry.fetch(
      new Request('https://worker.test/turn-credentials', {
        method: 'POST',
        headers: { Origin: allowedOrigin, 'CF-Connecting-IP': ip },
      }),
      env,
    );
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(limited.headers.get('Access-Control-Allow-Origin')).toBe(allowedOrigin);
  });
});

describe('Phase C: Client ICE caching, timeout fallback, ICE restart, and diagnostics', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('caches TURN credentials in memory until ttl - 300s and coalesces concurrent requests', async () => {
    let clockMs = 1_700_000_000_000;
    const mgr = new IceCredentialsManager();
    const fetchMock = vi.fn().mockImplementation(async () => ({
      ok: true,
      json: async () => ({
        ok: true,
        fallback: false,
        ttl: 3600,
        expiresAt: Math.floor(clockMs / 1000) + 3600,
        iceServers: [
          { urls: 'stun:stun.cloudflare.com:3478' },
          { urls: 'turns:turn.cloudflare.com:5349', username: 'u1', credential: 'c1' },
        ],
      }),
    }));

    const [a, b] = await Promise.all([
      mgr.getIceServers({
        httpBaseUrl: 'https://signal.example.workers.dev',
        roomId: 'room-abc1',
        fetchImpl: fetchMock,
        now: () => clockMs,
      }),
      mgr.getIceServers({
        httpBaseUrl: 'https://signal.example.workers.dev',
        roomId: 'room-abc1',
        fetchImpl: fetchMock,
        now: () => clockMs,
      }),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a.hasTurnServer).toBe(true);
    expect(b.hasTurnServer).toBe(true);
    expect(a.source).toBe('cloudflare-turn');

    // Still inside (ttl - 300) window (e.g. +3200s < 3300s) -> cache hit
    clockMs += 3200 * 1000;
    const cached = await mgr.getIceServers({
      httpBaseUrl: 'https://signal.example.workers.dev',
      fetchImpl: fetchMock,
      now: () => clockMs,
    });
    expect(cached.fromCache).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Advance past ttl - 300s buffer -> refreshes automatically
    clockMs += (3600 - ICE_CACHE_REFRESH_BUFFER_SECONDS - 3200 + 5) * 1000;
    const refreshed = await mgr.getIceServers({
      httpBaseUrl: 'https://signal.example.workers.dev',
      fetchImpl: fetchMock,
      now: () => clockMs,
    });
    expect(refreshed.fromCache).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('falls back seamlessly to public STUN within 2500ms timeout', async () => {
    const mgr = new IceCredentialsManager();
    const hangingFetch = vi.fn(
      (_url, opts) =>
        new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    );

    const pending = mgr.getIceServers({
      httpBaseUrl: 'https://slow.example.workers.dev',
      fetchImpl: hangingFetch,
      timeoutMs: ICE_FETCH_TIMEOUT_MS,
    });

    await vi.advanceTimersByTimeAsync(ICE_FETCH_TIMEOUT_MS + 10);
    const result = await pending;
    expect(result.fallback).toBe(true);
    expect(result.hasTurnServer).toBe(false);
    expect(result.iceServers).toEqual(DEFAULT_FALLBACK_ICE_SERVERS);
  });

  it('triggers restartIce() on transient ICE disconnect/fail and classifies Direct vs TURN Relay via getStats()', async () => {
    const signals = [];
    const diagnosticsLog = [];

    const mgr = new WebRTCManager({
      peerId: 'peer_zz99', // polite peer against peer_aa11
      PeerConnectionImpl: DiagnosticMockRTCPeerConnection,
      iceRestartDelayMs: 500,
      maxIceRestartAttempts: 2,
      sendSignal: (target, sig) => signals.push({ target, sig }),
      onStateChange: (s) => diagnosticsLog.push(s.diagnostics),
    });

    const entry = mgr.ensurePeer('peer_aa11', { initiator: true });
    expect(entry.channel).toBeTruthy();

    // Update ICE servers dynamically -> applies setConfiguration on live peer connection
    mgr.setIceServers([{ urls: 'turns:turn.cloudflare.com:5349', username: 'u', credential: 'p' }]);
    expect(entry.pc.config.iceServers[0].urls).toBe('turns:turn.cloudflare.com:5349');

    // Simulate connected candidate pair using TURN relay
    entry.pc._statsReport = new Map([
      ['pair_1', { id: 'pair_1', type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'loc_1', remoteCandidateId: 'rem_1' }],
      ['loc_1', { id: 'loc_1', type: 'local-candidate', candidateType: 'relay' }],
      ['rem_1', { id: 'rem_1', type: 'remote-candidate', candidateType: 'srflx' }],
    ]);
    entry.pc.iceGatheringState = 'complete';
    entry.pc.emit('icegatheringstatechange');
    entry.pc.iceConnectionState = 'connected';
    entry.pc.emit('iceconnectionstatechange');
    await Promise.resolve();
    await Promise.resolve();

    expect(mgr.getDiagnostics().connectionType).toBe('relay');
    expect(mgr.getDiagnostics().iceGatheringState).toBe('complete');

    // Simulate direct host pair update
    entry.pc._statsReport = new Map([
      ['pair_2', { id: 'pair_2', type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'loc_2', remoteCandidateId: 'rem_2' }],
      ['loc_2', { id: 'loc_2', type: 'local-candidate', candidateType: 'host' }],
      ['rem_2', { id: 'rem_2', type: 'remote-candidate', candidateType: 'srflx' }],
    ]);
    await mgr._refreshPeerTransportStats(entry);
    expect(mgr.getDiagnostics().connectionType).toBe('direct');

    // Simulate Wi-Fi -> 4G drop ('disconnected') -> triggers restartIce + renegotiation offer
    entry.pc.signalingState = 'stable';
    entry.pc.iceConnectionState = 'disconnected';
    entry.pc.emit('iceconnectionstatechange');
    expect(mgr.getDiagnostics().connectionType).toBe('reconnecting');

    await vi.advanceTimersByTimeAsync(550);
    expect(entry.pc.restartIceCalls).toBe(1);
    expect(entry.pc.offerOptions.at(-1)).toEqual({ iceRestart: true });
    expect(signals.at(-1)?.sig?.type).toBe('offer');

    // Recovery resets restart attempt counter
    entry.pc.iceConnectionState = 'connected';
    entry.pc.emit('iceconnectionstatechange');
    expect(entry.iceRestartAttempts).toBe(0);

    mgr.destroy();
  });

  it('wires CollabSession ephemeral TURN fetch before PeerConnection creation and exposes diagnostics', async () => {
    vi.useRealTimers();

    class FakeSocket {
      constructor(url) {
        this.url = url;
        this.readyState = 1;
        this._listeners = new Map();
      }
      addEventListener(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, new Set());
        this._listeners.get(type).add(fn);
      }
      removeEventListener(type, fn) {
        this._listeners.get(type)?.delete(fn);
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        fallback: false,
        ttl: 3600,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        iceServers: [
          { urls: 'stun:stun.cloudflare.com:3478' },
          { urls: 'turns:turn.cloudflare.com:5349', username: 'u-live', credential: 'c-live' },
        ],
      }),
    });

    const hostKeypair = await generateHostKeypair(true);
    const store = new DocStore('turn-collab-room');
    const iceMgr = new IceCredentialsManager();
    const session = new CollabSession({
      docStore: store,
      hostKeypair,
      signalingConfig: {
        signalingUrl: 'wss://signal-test.example.workers.dev',
        isWorkerConfigured: true,
        iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
        hasTurnServer: false,
      },
      WebSocketImpl: FakeSocket,
      PeerConnectionImpl: DiagnosticMockRTCPeerConnection,
      BroadcastChannelImpl: undefined,
      iceCredentialsManager: iceMgr,
      fetchImpl: fetchMock,
    });

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(session.getStatus().hasTurnServer).toBe(true);
    });

    expect(session._webrtc.iceServers.some((s) => String(s.urls).startsWith('turns:'))).toBe(true);
    expect(session.getStatus().iceSource).toBe('cloudflare-turn');

    session.destroy();
    store.destroy();
  });

  it('falls back to STUN cleanly on HTTP 429, 5xx, malformed JSON, and skips fetch immediately when offline', async () => {
    const mgr = new IceCredentialsManager();

    const rateLimited = await mgr.getIceServers({
      httpBaseUrl: 'https://edge-429.example.workers.dev/',
      fetchImpl: vi.fn().mockResolvedValue({ ok: false, status: 429 }),
    });
    expect(rateLimited.fallback).toBe(true);
    expect(rateLimited.iceServers).toEqual(DEFAULT_FALLBACK_ICE_SERVERS);

    const serverErr = await mgr.getIceServers({
      httpBaseUrl: 'https://edge-502.example.workers.dev',
      fetchImpl: vi.fn().mockResolvedValue({ ok: false, status: 502 }),
    });
    expect(serverErr.fallback).toBe(true);
    expect(serverErr.iceServers).toEqual(DEFAULT_FALLBACK_ICE_SERVERS);

    const malformedJson = await mgr.getIceServers({
      httpBaseUrl: 'https://edge-badjson.example.workers.dev',
      fetchImpl: vi.fn().mockResolvedValue({
        ok: true,
        json: async () => {
          throw new SyntaxError('Unexpected token < in JSON');
        },
      }),
    });
    expect(malformedJson.fallback).toBe(true);
    expect(malformedJson.iceServers).toEqual(DEFAULT_FALLBACK_ICE_SERVERS);

    // Offline short-circuit skips fetchImpl completely and never delays startup
    const origNav = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { ...(origNav || {}), onLine: false },
    });
    try {
      const offlineFetch = vi.fn();
      const offlineRes = await mgr.getIceServers({
        httpBaseUrl: 'https://edge-offline.example.workers.dev',
        fetchImpl: offlineFetch,
      });
      expect(offlineFetch).not.toHaveBeenCalled();
      expect(offlineRes.fallback).toBe(true);
      expect(offlineRes.source).toBe('offline-stun-fallback');
      expect(offlineRes.iceServers).toEqual(DEFAULT_FALLBACK_ICE_SERVERS);
    } finally {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: origNav,
      });
    }

    // Trailing slash normalization + cloned coalesced outputs
    const liveFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        fallback: false,
        ttl: 3600,
        iceServers: [{ urls: 'turns:turn.cloudflare.com:5349', username: 'u', credential: 'p' }],
      }),
    });
    const [r1, r2] = await Promise.all([
      mgr.getIceServers({ httpBaseUrl: 'https://edge-ok.example.workers.dev/', fetchImpl: liveFetch }),
      mgr.getIceServers({ httpBaseUrl: 'https://edge-ok.example.workers.dev', fetchImpl: liveFetch }),
    ]);
    expect(liveFetch).toHaveBeenCalledTimes(1);
    r1.iceServers[0].urls = 'mutated';
    expect(r2.iceServers[0].urls).toBe('turns:turn.cloudflare.com:5349');
    expect(mgr.getCached('https://edge-ok.example.workers.dev/')?.iceServers[0].urls).toBe(
      'turns:turn.cloudflare.com:5349',
    );
  });

  it('enforces restartIce() cooldown guard under rapid mobile 4G/5G network flapping', async () => {
    const signals = [];
    const mgr = new WebRTCManager({
      peerId: 'peer_zz99',
      PeerConnectionImpl: DiagnosticMockRTCPeerConnection,
      iceRestartDelayMs: 400,
      iceRestartCooldownMs: 2500,
      maxIceRestartAttempts: 2,
      maxReconnectAttempts: 0,
      sendSignal: (target, sig) => signals.push({ target, sig }),
    });

    const entry = mgr.ensurePeer('peer_aa11', { initiator: true });
    entry.pc.signalingState = 'stable';

    // First failure fires restartIce() immediately
    entry.pc.iceConnectionState = 'failed';
    entry.pc.emit('iceconnectionstatechange');
    expect(entry.pc.restartIceCalls).toBe(1);

    // Rapid second failure 200ms later MUST wait for cooldown instead of bursting immediately
    await vi.advanceTimersByTimeAsync(200);
    entry.pc.signalingState = 'stable';
    entry.pc.iceConnectionState = 'failed';
    entry.pc.emit('iceconnectionstatechange');
    expect(entry.pc.restartIceCalls).toBe(1);

    // Advance past 2500ms cooldown -> bounded second restart fires cleanly
    await vi.advanceTimersByTimeAsync(2400);
    expect(entry.pc.restartIceCalls).toBe(2);

    // Third failure drops peer cleanly instead of looping infinitely
    const pc = entry.pc;
    pc.iceConnectionState = 'failed';
    pc.emit('iceconnectionstatechange');
    expect(pc.restartIceCalls).toBe(2);
    expect(entry.pc).toBeNull();
    expect(mgr._peers.size).toBe(0);

    mgr.destroy();
  });
});
