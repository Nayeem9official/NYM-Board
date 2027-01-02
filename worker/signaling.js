/**
 * NYM Board — Cloudflare Worker + Durable Objects WebSocket Signaling & Security Server
 * Phase 1A Security Architecture:
 * - Ed25519 Server-Signed SessionTickets
 * - Ephemeral ECDSA P-256 Peer Public Key Binding & Proof-of-Possession Challenge
 * - Two-Phase Atomic Single-Use Token Reserve-Commit State Machine (SQLite)
 * - Server-Signed SYSTEM_LOCKDOWN Frame Verification
 * - Host Ownership: Asymmetric ECDSA P-256 Canonical Host Action Signatures (RFC 8785 JCS)
 * - Atomic Ownership Transfer & WebSocket Session Purge (Close Code 4402)
 * - Server-Authoritative Viewer Role Enforcement (Close Code 4403 on write violation)
 * - Stale Epoch & Revoked Session Rejection (Close Code 4401)
 */

import {
  canonicalJson,
  sha256Hex,
  bytesToBase64Url,
  base64UrlToBytes,
  utf8ToBytes,
  bytesToUtf8,
  verifyEcdsaCanonicalEnvelope,
  isValidEcdsaPublicKeySpki,
  generateEd25519Keypair,
  exportEd25519PublicKeySpki,
  exportEd25519PrivateKeyPkcs8,
  deriveEd25519PublicKeySpkiFromPrivateKey,
  signEd25519Canonical,
  verifyEd25519Canonical,
  importEd25519PrivateKeyPkcs8,
  timingSafeEqualStrings,
} from '../src/utils/crypto.js';

import {
  ROOM_ID_PATTERN,
  PEER_ID_PATTERN,
  REQUEST_ID_PATTERN,
  JTI_PATTERN,
  MAX_PEERS_PER_ROOM,
  MAX_MESSAGE_BYTES,
  RATE_LIMIT_MAX_MESSAGES,
  RATE_LIMIT_WINDOW_MS,
  AUTH_CHALLENGE_TIMEOUT_MS,
  ROOM_CREATE_RATE_LIMIT_MAX,
  ROOM_CREATE_RATE_LIMIT_WINDOW_MS,
  WS_CONNECT_RATE_LIMIT_MAX,
  WS_CONNECT_RATE_LIMIT_WINDOW_MS,
  API_RATE_LIMIT_MAX,
  API_RATE_LIMIT_WINDOW_MS,
  AI_RATE_LIMIT_MAX,
  AI_RATE_LIMIT_WINDOW_MS,
  AI_MODEL_NAME,
  AI_MAX_TOKENS,
  MAX_AI_PROMPT_LENGTH,
  MAX_AI_REQUEST_BYTES,
  MAX_AI_RESPONSE_CHARS,
  TURN_RATE_LIMIT_MAX,
  TURN_RATE_LIMIT_WINDOW_MS,
  TURN_CREDENTIAL_TTL_SECONDS,
  TURN_API_TIMEOUT_MS,
  MAX_TURN_REQUEST_BYTES,
  DEFAULT_STUN_ICE_SERVERS,
  TOKEN_RESERVATION_TTL_SECONDS,
  HOST_ACTION_FRESHNESS_WINDOW_SECONDS,
  DEFAULT_INVITE_TTL_SECONDS,
  MAX_INVITE_TTL_SECONDS,
  INVITE_CLOCK_SKEW_SECONDS,
  PROCESSED_REQUEST_RETENTION_SECONDS,
  CONSUMED_TOKEN_RETENTION_SECONDS,
  DEFAULT_ISSUER,
  ALLOWED_ORIGINS,
  WORKER_SECURITY_HEADERS,
} from './constants.js';

const ALLOWED_SIGNAL_SUBTYPES = new Set(['offer', 'answer', 'ice-candidate']);
const ICE_URL_SCHEME_PATTERN = /^(?:stuns?|turns?):[^\s]+$/i;
const TURN_TOKEN_ID_PATTERN = /^[a-zA-Z0-9_-]{4,128}$/;
const SERVER_KEY_STORAGE_KEY = '__server_ed25519_keypair';

export function isValidRoomId(roomId) {
  return typeof roomId === 'string' && ROOM_ID_PATTERN.test(roomId.trim());
}

export function isValidPeerId(peerId) {
  return typeof peerId === 'string' && PEER_ID_PATTERN.test(peerId.trim());
}

function safeDecodeURIComponent(value) {
  if (typeof value !== 'string') {
    return '';
  }
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}

export function parseStrictEpoch(rawEpoch) {
  if (rawEpoch === null || rawEpoch === undefined || rawEpoch === '') {
    return null;
  }
  const str = String(rawEpoch).trim();
  if (!/^\d+$/.test(str)) {
    return NaN;
  }
  const parsed = Number(str);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return NaN;
  }
  return parsed;
}

export function isOriginAllowed(originHeader, allowedOriginsEnv = '') {
  const configured = String(allowedOriginsEnv || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (configured.length === 0) {
    return true;
  }
  if (!originHeader) {
    return false;
  }
  return configured.includes(originHeader.trim());
}

function buildExactOriginCorsHeaders(originHeader, allowedOriginsEnv = '') {
  const trimmed = String(originHeader || '').trim();
  const configured = String(allowedOriginsEnv || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!trimmed || (configured.length > 0 && !configured.includes(trimmed))) {
    return {};
  }
  return {
    'Access-Control-Allow-Origin': trimmed,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function withCorsHeaders(response, corsHeaders) {
  if (!corsHeaders || Object.keys(corsHeaders).length === 0) {
    return response;
  }
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(corsHeaders)) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function validateClientSignalingMessage(rawText) {
  if (typeof rawText !== 'string' || rawText.length === 0) {
    return { valid: false, reason: 'Empty message.' };
  }
  if (rawText.length > MAX_MESSAGE_BYTES) {
    return { valid: false, reason: 'Message exceeds 64 KB limit.' };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { valid: false, reason: 'Invalid JSON payload.' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, reason: 'Payload must be a JSON object.' };
  }

  if (parsed.type === 'ping') {
    return { valid: true, message: { type: 'ping', ts: Date.now() } };
  }

  if (parsed.type === 'auth-challenge-request') {
    return { valid: true, message: { type: 'auth-challenge-request' } };
  }

  if (parsed.type === 'auth-challenge-response') {
    if (typeof parsed.signature !== 'string' || !parsed.signature) {
      return { valid: false, reason: 'Invalid auth-challenge-response: signature is required.' };
    }
    return { valid: true, message: { type: 'auth-challenge-response', signature: parsed.signature } };
  }

  if (parsed.type === 'signal') {
    if (!isValidPeerId(parsed.targetId)) {
      return { valid: false, reason: 'Invalid targetId.' };
    }
    const signal = parsed.signal;
    if (!signal || typeof signal !== 'object' || Array.isArray(signal)) {
      return { valid: false, reason: 'Signal object is required.' };
    }
    if (!ALLOWED_SIGNAL_SUBTYPES.has(signal.type)) {
      return { valid: false, reason: 'Unsupported signal type.' };
    }
    if (signal.type === 'offer' || signal.type === 'answer') {
      if (!signal.sdp || typeof signal.sdp !== 'object' || typeof signal.sdp.sdp !== 'string') {
        return { valid: false, reason: 'SDP description is required for offer/answer.' };
      }
    }
    if (signal.type === 'ice-candidate') {
      if (!signal.candidate || typeof signal.candidate !== 'object') {
        return { valid: false, reason: 'ICE candidate object is required.' };
      }
    }
    return {
      valid: true,
      message: {
        type: 'signal',
        targetId: parsed.targetId.trim(),
        signal,
      },
    };
  }

  return { valid: false, reason: `Unsupported message type: ${String(parsed.type)}` };
}

export class RateLimiter {
  constructor(maxMessages = RATE_LIMIT_MAX_MESSAGES, windowMs = RATE_LIMIT_WINDOW_MS) {
    this.maxMessages = maxMessages;
    this.windowMs = windowMs;
    this._timestamps = [];
  }

  allow(now = Date.now()) {
    const cutoff = now - this.windowMs;
    while (this._timestamps.length > 0 && this._timestamps[0] <= cutoff) {
      this._timestamps.shift();
    }
    if (this._timestamps.length >= this.maxMessages) {
      return false;
    }
    this._timestamps.push(now);
    return true;
  }
}

class KeyedRateLimiter {
  constructor(maxRequests, windowMs, maxKeys = 512) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
    this._buckets = new Map();
  }

  allow(key, now = Date.now()) {
    const bucketKey = String(key || 'unknown').slice(0, 128);
    let entry = this._buckets.get(bucketKey);
    if (!entry) {
      if (this._buckets.size >= this.maxKeys) {
        const oldestKey = this._buckets.keys().next().value;
        this._buckets.delete(oldestKey);
      }
      entry = { limiter: new RateLimiter(this.maxRequests, this.windowMs), lastSeen: now };
      this._buckets.set(bucketKey, entry);
    } else {
      entry.lastSeen = now;
      this._buckets.delete(bucketKey);
      this._buckets.set(bucketKey, entry);
    }
    return entry.limiter.allow(now);
  }
}

const edgeWsConnectLimiter = new KeyedRateLimiter(WS_CONNECT_RATE_LIMIT_MAX, WS_CONNECT_RATE_LIMIT_WINDOW_MS);
const edgeApiLimiter = new KeyedRateLimiter(API_RATE_LIMIT_MAX, API_RATE_LIMIT_WINDOW_MS);
const edgeRoomCreateLimiter = new KeyedRateLimiter(ROOM_CREATE_RATE_LIMIT_MAX, ROOM_CREATE_RATE_LIMIT_WINDOW_MS);
const edgeAiLimiter = new KeyedRateLimiter(AI_RATE_LIMIT_MAX, AI_RATE_LIMIT_WINDOW_MS);
const edgeTurnLimiter = new KeyedRateLimiter(TURN_RATE_LIMIT_MAX, TURN_RATE_LIMIT_WINDOW_MS);

export function validateAiPrompt(rawBody) {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { valid: false, status: 400, error: 'Request body must be a JSON object.' };
  }
  if (typeof rawBody.prompt !== 'string') {
    return { valid: false, status: 400, error: 'Field "prompt" must be a non-empty string.' };
  }
  const cleaned = rawBody.prompt
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim();
  if (!cleaned) {
    return { valid: false, status: 400, error: 'Please describe the diagram you want to generate.' };
  }
  if (cleaned.length > MAX_AI_PROMPT_LENGTH) {
    return {
      valid: false,
      status: 400,
      error: `Prompt exceeds the ${MAX_AI_PROMPT_LENGTH}-character limit.`,
    };
  }
  return { valid: true, prompt: cleaned };
}

function cleanAiMermaidOutput(rawOutput) {
  const text = String(rawOutput || '').trim();
  if (!text) {
    return '';
  }
  const fenced = text.match(/```(?:mermaid)?\s*([\s\S]*?)```/i);
  const candidate = (fenced && fenced[1] ? fenced[1] : text).trim();
  const lines = candidate.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => /^(?:flowchart|graph)\s+(?:TD|TB|BT|LR|RL)\b/i.test(line.trim()));
  const body = startIdx >= 0 ? lines.slice(startIdx).join('\n').trim() : candidate;
  return body.slice(0, MAX_AI_RESPONSE_CHARS);
}

function classifyAiUpstreamError(err) {
  const status = Number(err?.status || err?.statusCode || 0);
  const msg = String(err?.message || '').toLowerCase();
  const code = String(err?.code || '');
  const isQuotaError =
    status === 429 ||
    code === '3036' ||
    code === '4006' ||
    /\b(429|quota|neuron|daily limit|rate limit|exceeded)\b/.test(msg);
  if (isQuotaError) {
    return {
      status: 429,
      error:
        'Daily AI diagram limit reached. You can still paste Mermaid syntax manually in the Import Mermaid tab.',
      headers: { 'Retry-After': '3600' },
    };
  }
  const isUnavailable =
    status === 503 ||
    status === 504 ||
    err?.name === 'AbortError' ||
    err?.name === 'TimeoutError' ||
    /\b(503|504|unavailable|timeout|capacity|overloaded|model not found)\b/.test(msg);
  if (isUnavailable) {
    return {
      status: 503,
      error:
        'AI diagram generator is temporarily unavailable. Please paste Mermaid syntax manually in the Import Mermaid tab.',
      headers: {},
    };
  }
  return {
    status: 502,
    error:
      'Diagram generation failed. Try again shortly or paste Mermaid syntax manually in the Import Mermaid tab.',
    headers: {},
  };
}

export async function handleGenerateDiagram(request, env, corsHeaders = {}) {
  if (request.method !== 'POST') {
    return withCorsHeaders(jsonResponse({ error: 'Method not allowed. Use POST.' }, 405), corsHeaders);
  }

  const contentType = (request.headers.get('Content-Type') || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    return withCorsHeaders(
      jsonResponse({ error: 'Content-Type must be application/json.' }, 415),
      corsHeaders,
    );
  }

  const declaredLen = Number(request.headers.get('Content-Length') || '0');
  if (Number.isFinite(declaredLen) && declaredLen > MAX_AI_REQUEST_BYTES) {
    return withCorsHeaders(jsonResponse({ error: 'Request payload too large.' }, 413), corsHeaders);
  }

  let rawText = '';
  try {
    rawText = await request.text();
  } catch {
    return withCorsHeaders(jsonResponse({ error: 'Unable to read request body.' }, 400), corsHeaders);
  }
  if (utf8ToBytes(rawText).byteLength > MAX_AI_REQUEST_BYTES) {
    return withCorsHeaders(jsonResponse({ error: 'Request payload too large.' }, 413), corsHeaders);
  }

  let parsedBody = null;
  try {
    parsedBody = JSON.parse(rawText);
  } catch {
    return withCorsHeaders(jsonResponse({ error: 'Malformed JSON payload.' }, 400), corsHeaders);
  }

  const validation = validateAiPrompt(parsedBody);
  if (!validation.valid) {
    return withCorsHeaders(
      jsonResponse({ error: validation.error }, validation.status),
      corsHeaders,
    );
  }

  if (!env?.AI || typeof env.AI.run !== 'function') {
    return withCorsHeaders(
      jsonResponse(
        { error: 'Cloudflare Workers AI binding is not configured on this server.' },
        503,
      ),
      corsHeaders,
    );
  }

  try {
    const aiResult = await env.AI.run(AI_MODEL_NAME, {
      messages: [
        {
          role: 'system',
          content: [
            'You convert diagram descriptions into concise, valid Mermaid flowchart syntax.',
            'Output ONLY the Mermaid code starting with `flowchart TD` or `flowchart LR`.',
            'Use only standard node shapes: A[Label], B(Label), C{Decision?}, and edges --> or -->|label|.',
            'Keep diagrams clear and compact (4 to 14 nodes). Do not include explanations, markdown prose, HTML tags, or styling directives.',
          ].join(' '),
        },
        {
          role: 'user',
          content: validation.prompt,
        },
      ],
      max_tokens: AI_MAX_TOKENS,
      temperature: 0.2,
    });

    const rawTextOut =
      typeof aiResult === 'string'
        ? aiResult
        : aiResult?.response || aiResult?.text || aiResult?.result?.response || '';
    const mermaid = cleanAiMermaidOutput(rawTextOut);
    if (!mermaid || !/^(?:flowchart|graph)\s+(?:TD|TB|BT|LR|RL)\b/i.test(mermaid)) {
      return withCorsHeaders(
        jsonResponse(
          { error: 'AI did not return a valid Mermaid flowchart. Try rephrasing your prompt or paste Mermaid manually.' },
          502,
        ),
        corsHeaders,
      );
    }

    return withCorsHeaders(
      jsonResponse({ ok: true, model: AI_MODEL_NAME, mermaid }, 200),
      corsHeaders,
    );
  } catch (err) {
    const classified = classifyAiUpstreamError(err);
    return withCorsHeaders(
      jsonResponse({ error: classified.error }, classified.status, classified.headers),
      corsHeaders,
    );
  }
}

export function sanitizeIceServers(rawServers) {
  if (!Array.isArray(rawServers)) {
    return [];
  }
  const clean = [];
  for (const item of rawServers) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      continue;
    }
    let urls = null;
    if (typeof item.urls === 'string') {
      const trimmed = item.urls.trim();
      if (ICE_URL_SCHEME_PATTERN.test(trimmed)) {
        urls = trimmed;
      }
    } else if (Array.isArray(item.urls)) {
      const filtered = item.urls
        .filter((entry) => typeof entry === 'string' && ICE_URL_SCHEME_PATTERN.test(entry.trim()))
        .map((entry) => entry.trim())
        .slice(0, 8);
      if (filtered.length > 0) {
        urls = filtered;
      }
    }
    if (!urls) {
      continue;
    }
    const entry = { urls };
    if (typeof item.username === 'string' && item.username) {
      entry.username = item.username;
    }
    if (typeof item.credential === 'string' && item.credential) {
      entry.credential = item.credential;
    }
    clean.push(entry);
    if (clean.length >= 16) {
      break;
    }
  }
  return clean;
}

function buildFallbackTurnResponse(corsHeaders, reason = 'unconfigured') {
  const nowSec = Math.floor(Date.now() / 1000);
  return withCorsHeaders(
    jsonResponse(
      {
        ok: true,
        fallback: true,
        reason,
        ttl: TURN_CREDENTIAL_TTL_SECONDS,
        expiresAt: nowSec + TURN_CREDENTIAL_TTL_SECONDS,
        iceServers: DEFAULT_STUN_ICE_SERVERS.map((entry) => ({ ...entry })),
      },
      200,
    ),
    corsHeaders,
  );
}

export async function handleTurnCredentials(request, env, corsHeaders = {}) {
  if (request.method !== 'POST') {
    return withCorsHeaders(jsonResponse({ error: 'Method not allowed. Use POST.' }, 405), corsHeaders);
  }

  const declaredLen = Number(request.headers.get('Content-Length') || '0');
  if (Number.isFinite(declaredLen) && declaredLen > MAX_TURN_REQUEST_BYTES) {
    return withCorsHeaders(jsonResponse({ error: 'Request payload too large.' }, 413), corsHeaders);
  }

  let rawText = '';
  try {
    rawText = await request.text();
  } catch {
    return withCorsHeaders(jsonResponse({ error: 'Unable to read request body.' }, 400), corsHeaders);
  }

  if (utf8ToBytes(rawText).byteLength > MAX_TURN_REQUEST_BYTES) {
    return withCorsHeaders(jsonResponse({ error: 'Request payload too large.' }, 413), corsHeaders);
  }

  if (rawText.trim().length > 0) {
    const contentType = (request.headers.get('Content-Type') || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return withCorsHeaders(
        jsonResponse({ error: 'Content-Type must be application/json.' }, 415),
        corsHeaders,
      );
    }
    let parsedBody = null;
    try {
      parsedBody = JSON.parse(rawText);
    } catch {
      return withCorsHeaders(jsonResponse({ error: 'Malformed JSON payload.' }, 400), corsHeaders);
    }
    if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
      return withCorsHeaders(jsonResponse({ error: 'Request body must be a JSON object.' }, 400), corsHeaders);
    }
    if (parsedBody.roomId !== undefined && parsedBody.roomId !== '' && !isValidRoomId(parsedBody.roomId)) {
      return withCorsHeaders(jsonResponse({ error: 'Invalid room ID.' }, 400), corsHeaders);
    }
  }

  const tokenId = typeof env?.TURN_TOKEN_ID === 'string' ? env.TURN_TOKEN_ID.trim() : '';
  const apiToken = typeof env?.TURN_TOKEN_API_TOKEN === 'string' ? env.TURN_TOKEN_API_TOKEN.trim() : '';
  if (!tokenId || !apiToken || !TURN_TOKEN_ID_PATTERN.test(tokenId)) {
    return buildFallbackTurnResponse(corsHeaders, 'unconfigured');
  }

  const fetchImpl = typeof env?.FETCH_IMPL === 'function' ? env.FETCH_IMPL : globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return buildFallbackTurnResponse(corsHeaders, 'fetch_unavailable');
  }

  const controller = new AbortController();
  const timeoutTimer = setTimeout(() => controller.abort(), TURN_API_TIMEOUT_MS);

  try {
    const endpoint = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(tokenId)}/credentials/generate-ice-servers`;
    const upstreamRes = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ttl: TURN_CREDENTIAL_TTL_SECONDS }),
      signal: controller.signal,
    });

    if (!upstreamRes || !upstreamRes.ok) {
      return buildFallbackTurnResponse(corsHeaders, 'upstream_error');
    }

    const upstreamJson = await upstreamRes.json().catch(() => null);
    const candidateServers =
      upstreamJson?.iceServers || upstreamJson?.result?.iceServers || null;
    const iceServers = sanitizeIceServers(candidateServers);
    if (iceServers.length === 0) {
      return buildFallbackTurnResponse(corsHeaders, 'empty_ice_servers');
    }

    const nowSec = Math.floor(Date.now() / 1000);
    return withCorsHeaders(
      jsonResponse(
        {
          ok: true,
          fallback: false,
          ttl: TURN_CREDENTIAL_TTL_SECONDS,
          expiresAt: nowSec + TURN_CREDENTIAL_TTL_SECONDS,
          iceServers,
        },
        200,
      ),
      corsHeaders,
    );
  } catch {
    return buildFallbackTurnResponse(corsHeaders, 'upstream_unavailable');
  } finally {
    clearTimeout(timeoutTimer);
  }
}

function getClientRateKey(request) {
  return (
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

function generateSecureTokenId(prefix = 'id') {
  const bytes = new Uint8Array(12);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${Date.now().toString(36)}_${hex}`;
}

function decodeInviteParam(rawParam) {
  if (!rawParam || typeof rawParam !== 'string') {
    return null;
  }
  const trimmed = rawParam.trim();
  if (!trimmed || trimmed.length > 8192) {
    return null;
  }
  try {
    if (trimmed.startsWith('{')) {
      return JSON.parse(trimmed);
    }
    const bytes = base64UrlToBytes(trimmed);
    return JSON.parse(bytesToUtf8(bytes));
  } catch {
    return null;
  }
}

export function encodeInviteToken(inviteObj) {
  return bytesToBase64Url(utf8ToBytes(JSON.stringify(inviteObj)));
}


function textSecurityResponse(body, status, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      ...WORKER_SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...WORKER_SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

/**
 * Durable Object representing a single NYM Board signaling and security room.
 * Implements Phase 1A Remediated Security Architecture with SQLite-backed state & token machine.
 */
export class SignalingRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env || {};
    this._sessions = new Map();
    this._createRoomLimiter = new RateLimiter(ROOM_CREATE_RATE_LIMIT_MAX, ROOM_CREATE_RATE_LIMIT_WINDOW_MS);
    this._wsUpgradeLimiter = new RateLimiter(WS_CONNECT_RATE_LIMIT_MAX, WS_CONNECT_RATE_LIMIT_WINDOW_MS);
    this._serverKeypair = null;
    this._serverPubkeySpki = null;
    this._serverKeySource = 'room-do';
    // In-memory fallback tables for unit mock environments without DO SQLite
    this._memRoomMeta = new Map();
    this._memConsumedTokens = new Map();
    this._memProcessedRequests = new Map();
    this._memProcessedUnlocks = new Map();
    this._initPromise = this._init();
  }

  async _init() {
    // 1. Initialize or import persistent server Ed25519 signing keypair
    if (this.env?.ED25519_PRIVATE_KEY) {
      try {
        const priv = await importEd25519PrivateKeyPkcs8(this.env.ED25519_PRIVATE_KEY);
        let pubSpki = this.env?.ED25519_PUBLIC_KEY || '';
        if (!pubSpki) {
          pubSpki = await deriveEd25519PublicKeySpkiFromPrivateKey(priv);
        }
        if (pubSpki) {
          this._serverKeypair = { privateKey: priv };
          this._serverPubkeySpki = pubSpki;
          this._serverKeySource = 'env';
        }
      } catch {
        // Fall through to stored or newly generated keypair
      }
    }

    if (!this._serverKeypair && typeof this.state?.storage?.get === 'function') {
      try {
        const stored = await this.state.storage.get(SERVER_KEY_STORAGE_KEY);
        if (stored?.pkcs8 && stored?.spki) {
          const priv = await importEd25519PrivateKeyPkcs8(stored.pkcs8);
          this._serverKeypair = { privateKey: priv };
          this._serverPubkeySpki = stored.spki;
        }
      } catch {
        // Ignore storage read failure and regenerate
      }
    }

    if (!this._serverKeypair) {
      this._serverKeypair = await generateEd25519Keypair();
      this._serverPubkeySpki = await exportEd25519PublicKeySpki(this._serverKeypair.publicKey);
      if (typeof this.state?.storage?.put === 'function') {
        try {
          const pkcs8 = await exportEd25519PrivateKeyPkcs8(this._serverKeypair.privateKey);
          await this.state.storage.put(SERVER_KEY_STORAGE_KEY, {
            pkcs8,
            spki: this._serverPubkeySpki,
          });
        } catch {
          // Ignore storage write failure in mock environments
        }
      }
    }

    // 2. Initialize SQLite tables if DO SQL storage is available
    if (this.state?.storage?.sql) {
      try {
        this.state.storage.sql.exec(`
          CREATE TABLE IF NOT EXISTS room_meta (
            room_id TEXT PRIMARY KEY,
            title TEXT,
            host_public_key TEXT,
            recovery_key_hash TEXT,
            token_epoch INTEGER DEFAULT 1,
            last_unlock_epoch INTEGER DEFAULT 0,
            is_locked_down INTEGER DEFAULT 0,
            lockdown_reason TEXT DEFAULT '',
            created_at INTEGER,
            updated_at INTEGER
          );
          CREATE TABLE IF NOT EXISTS consumed_tokens (
            jti TEXT PRIMARY KEY,
            room_id TEXT,
            role TEXT,
            status TEXT,
            reserved_until INTEGER,
            socket_id TEXT,
            pubkey_hash TEXT,
            consumed_at INTEGER
          );
          CREATE TABLE IF NOT EXISTS processed_host_requests (
            request_id TEXT PRIMARY KEY,
            room_id TEXT,
            created_at INTEGER
          );
          CREATE TABLE IF NOT EXISTS processed_unlock_frames (
            unlock_id TEXT PRIMARY KEY,
            room_id TEXT NOT NULL,
            epoch INTEGER NOT NULL,
            timestamp INTEGER NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS recovery_rate_limit (
            ip_hash TEXT PRIMARY KEY,
            attempts INTEGER,
            locked_until INTEGER
          );
        `);
        try {
          this.state.storage.sql.exec('ALTER TABLE room_meta ADD COLUMN is_locked_down INTEGER DEFAULT 0');
        } catch {
          // Column already exists
        }
        try {
          this.state.storage.sql.exec("ALTER TABLE room_meta ADD COLUMN lockdown_reason TEXT DEFAULT ''");
        } catch {
          // Column already exists
        }
        try {
          this.state.storage.sql.exec('ALTER TABLE room_meta ADD COLUMN last_unlock_epoch INTEGER DEFAULT 0');
        } catch {
          // Column already exists
        }
      } catch {
        // Ignore schema errors in unsupported mock runtimes
      }
    }
  }

  _executeSql(query, ...params) {
    if (this.state?.storage?.sql) {
      return this.state.storage.sql.exec(query, ...params);
    }

    // In-memory SQL simulation strictly scoped to unit mocks without DO SQLite
    const q = query.trim().replace(/\s+/g, ' ').toUpperCase();

    if (q.startsWith('SELECT') && q.includes('FROM ROOM_META')) {
      const roomId = String(params[0] || '').toLowerCase();
      const entry = this._memRoomMeta.get(roomId) || null;
      return {
        one: () => entry,
        toArray: () => (entry ? [entry] : []),
      };
    }

    if (q.startsWith('INSERT INTO ROOM_META')) {
      const [roomId, title, hostPublicKey, recoveryKeyHash, tokenEpoch, isLockedDown, lockdownReason, createdAt, updatedAt] = params;
      const key = String(roomId || '').toLowerCase();
      if (this._memRoomMeta.has(key)) {
        throw new Error('UNIQUE constraint failed: room_meta.room_id');
      }
      this._memRoomMeta.set(key, {
        room_id: key,
        title,
        host_public_key: hostPublicKey,
        recovery_key_hash: recoveryKeyHash,
        token_epoch: tokenEpoch || 1,
        last_unlock_epoch: 0,
        is_locked_down: isLockedDown || 0,
        lockdown_reason: lockdownReason || '',
        created_at: createdAt,
        updated_at: updatedAt,
      });
      return { toArray: () => [], rowsWritten: 1 };
    }

    if (q.startsWith('UPDATE ROOM_META SET HOST_PUBLIC_KEY')) {
      const [hostPubkey, nextEpoch, now, roomId] = params;
      const entry = this._memRoomMeta.get(String(roomId || '').toLowerCase());
      if (!entry) return { toArray: () => [], rowsWritten: 0 };
      entry.host_public_key = hostPubkey;
      entry.token_epoch = nextEpoch;
      entry.updated_at = now;
      return { toArray: () => [], rowsWritten: 1 };
    }

    if (q.startsWith('UPDATE ROOM_META SET TOKEN_EPOCH')) {
      const [nextEpoch, now, roomId] = params;
      const entry = this._memRoomMeta.get(String(roomId || '').toLowerCase());
      if (!entry) return { toArray: () => [], rowsWritten: 0 };
      entry.token_epoch = nextEpoch;
      entry.updated_at = now;
      return { toArray: () => [], rowsWritten: 1 };
    }

    if (q.startsWith('UPDATE ROOM_META SET IS_LOCKED_DOWN = 1')) {
      const [reason, now, roomId] = params;
      const entry = this._memRoomMeta.get(String(roomId || '').toLowerCase());
      if (!entry) return { toArray: () => [], rowsWritten: 0 };
      entry.is_locked_down = 1;
      entry.lockdown_reason = reason || '';
      entry.updated_at = now;
      return { toArray: () => [], rowsWritten: 1 };
    }

    if (q.startsWith('UPDATE ROOM_META SET IS_LOCKED_DOWN = 0')) {
      const [nextEpoch, lastUnlockEpoch, now, roomId] = params;
      const entry = this._memRoomMeta.get(String(roomId || '').toLowerCase());
      if (!entry) return { toArray: () => [], rowsWritten: 0 };
      entry.is_locked_down = 0;
      entry.lockdown_reason = '';
      entry.token_epoch = nextEpoch;
      entry.last_unlock_epoch = lastUnlockEpoch;
      entry.updated_at = now;
      return { toArray: () => [], rowsWritten: 1 };
    }

    if (q.startsWith('SELECT') && q.includes('FROM CONSUMED_TOKENS')) {
      const jti = params[0];
      const entry = this._memConsumedTokens.get(jti) || null;
      return {
        toArray: () => (entry ? [entry] : []),
        one: () => entry,
      };
    }

    if (q.startsWith('INSERT INTO CONSUMED_TOKENS')) {
      const [jti, roomId, role, status, reservedUntil, socketId, pubkeyHash] = params;
      if (this._memConsumedTokens.has(jti)) {
        throw new Error('UNIQUE constraint failed: consumed_tokens.jti');
      }
      this._memConsumedTokens.set(jti, {
        jti,
        room_id: roomId,
        role,
        status,
        reserved_until: reservedUntil,
        socket_id: socketId,
        pubkey_hash: pubkeyHash,
        consumed_at: null,
      });
      return { toArray: () => [], rowsWritten: 1 };
    }

    if (q.startsWith("UPDATE CONSUMED_TOKENS SET STATUS = 'COMMITTED'")) {
      const [now, jti, socketId] = params;
      const entry = this._memConsumedTokens.get(jti);
      if (entry && entry.socket_id === socketId && entry.status === 'RESERVED') {
        entry.status = 'COMMITTED';
        entry.consumed_at = now;
        entry.reserved_until = null;
        return { toArray: () => [], rowsWritten: 1 };
      }
      return { toArray: () => [], rowsWritten: 0 };
    }

    if (q.startsWith("UPDATE CONSUMED_TOKENS SET STATUS = 'REVOKED'")) {
      const [now, jti, socketId] = params;
      const entry = this._memConsumedTokens.get(jti);
      if (entry && entry.socket_id === socketId && entry.status === 'RESERVED') {
        entry.status = 'REVOKED';
        entry.consumed_at = now;
        entry.reserved_until = null;
        return { toArray: () => [], rowsWritten: 1 };
      }
      return { toArray: () => [], rowsWritten: 0 };
    }

    if (q.startsWith("UPDATE CONSUMED_TOKENS SET STATUS = 'RESERVED'")) {
      const [reservedUntil, socketId, pubkeyHash, jti] = params;
      const entry = this._memConsumedTokens.get(jti);
      if (entry && entry.status === 'RESERVED') {
        entry.reserved_until = reservedUntil;
        entry.socket_id = socketId;
        entry.pubkey_hash = pubkeyHash;
        return { toArray: () => [], rowsWritten: 1 };
      }
      return { toArray: () => [], rowsWritten: 0 };
    }

    if (q.startsWith('DELETE FROM CONSUMED_TOKENS')) {
      let rowsWritten = 0;
      if (q.includes("STATUS = 'RESERVED'")) {
        const cutoff = params[0];
        for (const [key, entry] of this._memConsumedTokens.entries()) {
          if (entry.status === 'RESERVED' && entry.reserved_until < cutoff) {
            this._memConsumedTokens.delete(key);
            rowsWritten += 1;
          }
        }
      } else {
        const cutoff = params[0];
        for (const [key, entry] of this._memConsumedTokens.entries()) {
          if ((entry.status === 'COMMITTED' || entry.status === 'REVOKED') && entry.consumed_at && entry.consumed_at < cutoff) {
            this._memConsumedTokens.delete(key);
            rowsWritten += 1;
          }
        }
      }
      return { toArray: () => [], rowsWritten };
    }

    if (q.startsWith('SELECT 1 FROM PROCESSED_HOST_REQUESTS')) {
      const reqId = params[0];
      const exists = this._memProcessedRequests.has(reqId);
      return {
        toArray: () => (exists ? [{ 1: 1 }] : []),
        one: () => (exists ? { 1: 1 } : null),
      };
    }

    if (q.startsWith('INSERT INTO PROCESSED_HOST_REQUESTS')) {
      const [reqId, roomId, createdAt] = params;
      if (this._memProcessedRequests.has(reqId)) {
        throw new Error('UNIQUE constraint failed: processed_host_requests.request_id');
      }
      this._memProcessedRequests.set(reqId, { request_id: reqId, room_id: roomId, created_at: createdAt });
      return { toArray: () => [], rowsWritten: 1 };
    }

    if (q.startsWith('DELETE FROM PROCESSED_HOST_REQUESTS')) {
      const cutoff = params[0];
      let rowsWritten = 0;
      for (const [key, entry] of this._memProcessedRequests.entries()) {
        if (entry.created_at < cutoff) {
          this._memProcessedRequests.delete(key);
          rowsWritten += 1;
        }
      }
      return { toArray: () => [], rowsWritten };
    }

    if (q.startsWith('SELECT 1 FROM PROCESSED_UNLOCK_FRAMES')) {
      const unlockId = params[0];
      const exists = this._memProcessedUnlocks.has(unlockId);
      return {
        toArray: () => (exists ? [{ 1: 1 }] : []),
        one: () => (exists ? { 1: 1 } : null),
      };
    }

    if (q.startsWith('SELECT UNLOCK_ID, ROOM_ID, EPOCH, TIMESTAMP FROM PROCESSED_UNLOCK_FRAMES')) {
      const roomId = String(params[0] || '').toLowerCase();
      const rows = Array.from(this._memProcessedUnlocks.values())
        .filter((item) => item.room_id === roomId)
        .sort((a, b) => b.epoch - a.epoch)
        .slice(0, 50);
      return {
        toArray: () => rows,
        one: () => rows[0] || null,
      };
    }

    if (q.startsWith('INSERT INTO PROCESSED_UNLOCK_FRAMES')) {
      const [unlockId, roomId, epoch, timestamp, createdAt] = params;
      if (this._memProcessedUnlocks.has(unlockId)) {
        throw new Error('UNIQUE constraint failed: processed_unlock_frames.unlock_id');
      }
      this._memProcessedUnlocks.set(unlockId, {
        unlock_id: unlockId,
        room_id: String(roomId || '').toLowerCase(),
        epoch,
        timestamp,
        created_at: createdAt,
      });
      return { toArray: () => [], rowsWritten: 1 };
    }

    if (q.startsWith('DELETE FROM PROCESSED_UNLOCK_FRAMES')) {
      const cutoff = params[0];
      let rowsWritten = 0;
      for (const [key, entry] of this._memProcessedUnlocks.entries()) {
        if (entry.created_at < cutoff) {
          this._memProcessedUnlocks.delete(key);
          rowsWritten += 1;
        }
      }
      return { toArray: () => [], rowsWritten };
    }

    return { toArray: () => [], one: () => null, rowsWritten: 0 };
  }

  _transactionSync(callback) {
    if (typeof this.state?.storage?.transactionSync === 'function') {
      return this.state.storage.transactionSync(callback);
    }
    return callback();
  }

  _pruneExpiredRecordsSync(now) {
    // Keep expired RESERVED records past the full max invite lifetime + skew + reservation TTL
    // and retain COMMITTED/REVOKED & processed_unlock_frames for 30 days so pruning never revives an old invite/unlock.
    const expiredReservedCutoff = now - (MAX_INVITE_TTL_SECONDS + INVITE_CLOCK_SKEW_SECONDS + TOKEN_RESERVATION_TTL_SECONDS);
    const oldTokenCutoff = now - CONSUMED_TOKEN_RETENTION_SECONDS;
    const oldHostReqCutoff = now - PROCESSED_REQUEST_RETENTION_SECONDS;

    this._executeSql(
      "DELETE FROM consumed_tokens WHERE status = 'RESERVED' AND reserved_until < ?",
      expiredReservedCutoff,
    );
    this._executeSql(
      "DELETE FROM consumed_tokens WHERE status IN ('COMMITTED', 'REVOKED') AND consumed_at IS NOT NULL AND consumed_at < ?",
      oldTokenCutoff,
    );
    this._executeSql(
      'DELETE FROM processed_host_requests WHERE created_at < ?',
      oldHostReqCutoff,
    );
    this._executeSql(
      'DELETE FROM processed_unlock_frames WHERE created_at < ?',
      oldTokenCutoff,
    );
  }

  _getRoomMeta(roomId) {
    try {
      const rows = this._executeSql(
        'SELECT room_id, title, host_public_key, recovery_key_hash, token_epoch, last_unlock_epoch, is_locked_down, lockdown_reason FROM room_meta WHERE room_id = ?',
        String(roomId || '').toLowerCase(),
      ).toArray();
      return rows.length > 0 ? rows[0] : null;
    } catch {
      return null;
    }
  }

  _resolveRoomIdFromRequest(url, bodyRoomId = '') {
    const pathParts = url.pathname.split('/').filter(Boolean);
    let urlRoom = '';
    if (pathParts[0] === 'api' && pathParts[1] === 'rooms' && pathParts[2]) {
      urlRoom = safeDecodeURIComponent(pathParts[2]);
      if (!urlRoom) {
        return { valid: false, error: 'Invalid or missing roomId.' };
      }
    } else if (url.searchParams.get('room')) {
      urlRoom = url.searchParams.get('room');
    }

    if (urlRoom && bodyRoomId && urlRoom.toLowerCase() !== String(bodyRoomId).toLowerCase()) {
      return { valid: false, error: 'Room ID in URL does not match payload roomId.' };
    }

    const candidate = String(bodyRoomId || urlRoom || '').trim();
    if (!isValidRoomId(candidate)) {
      return { valid: false, error: 'Invalid or missing roomId.' };
    }
    return { valid: true, roomId: candidate.toLowerCase() };
  }

  async _verifySignedInvite(roomId, rawInviteParam, currentEpoch, hostPublicKey, now) {
    const decoded = decodeInviteParam(rawInviteParam);
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      return { valid: false, reason: 'Signed invite token is required.' };
    }

    const invite = decoded.invite;
    if (!invite || typeof invite !== 'object' || Array.isArray(invite)) {
      return { valid: false, reason: 'Malformed invite payload.' };
    }

    if (invite.aud !== 'nym-board-invite') {
      return { valid: false, reason: 'Invalid invite audience.' };
    }
    if (typeof invite.roomId !== 'string' || invite.roomId.trim().toLowerCase() !== roomId.toLowerCase()) {
      return { valid: false, reason: 'Invite roomId mismatch.' };
    }
    if (invite.role !== 'editor' && invite.role !== 'viewer') {
      return { valid: false, reason: 'Invite role must be editor or viewer.' };
    }
    if (typeof invite.jti !== 'string' || !JTI_PATTERN.test(invite.jti)) {
      return { valid: false, reason: 'Invalid or missing invite jti.' };
    }
    if (!Number.isSafeInteger(invite.epoch) || invite.epoch !== currentEpoch) {
      return { valid: false, reason: 'Invite epoch is stale or invalid.' };
    }

    // Bind explicit hostPublicKey claim (when present) to registered room owner
    if (invite.hostPublicKey !== undefined) {
      if (
        typeof invite.hostPublicKey !== 'string' ||
        !hostPublicKey ||
        !timingSafeEqualStrings(invite.hostPublicKey.trim(), hostPublicKey)
      ) {
        return { valid: false, reason: 'Invite hostPublicKey mismatch.' };
      }
    }

    // Validate issuedAt / expiresAt (supports existing iat/exp as well as issuedAt/expiresAt)
    if (invite.issuedAt !== undefined && invite.iat !== undefined && invite.issuedAt !== invite.iat) {
      return { valid: false, reason: 'Conflicting invite issuedAt/iat fields.' };
    }
    if (invite.expiresAt !== undefined && invite.exp !== undefined && invite.expiresAt !== invite.exp) {
      return { valid: false, reason: 'Conflicting invite expiresAt/exp fields.' };
    }

    const issuedAt = invite.issuedAt !== undefined ? invite.issuedAt : invite.iat;
    const expiresAt = invite.expiresAt !== undefined ? invite.expiresAt : invite.exp;

    if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0) {
      return { valid: false, reason: 'Invalid or missing invite issuedAt timestamp.' };
    }
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
      return { valid: false, reason: 'Invalid or missing invite expiresAt timestamp.' };
    }
    if (issuedAt > now + INVITE_CLOCK_SKEW_SECONDS) {
      return { valid: false, reason: 'Invite issuedAt timestamp is beyond allowed clock skew.' };
    }
    if (expiresAt <= issuedAt) {
      return { valid: false, reason: 'Invite expiresAt must be after issuedAt.' };
    }
    if (expiresAt <= now) {
      return { valid: false, reason: 'Invite token has expired.' };
    }
    if (expiresAt - issuedAt > MAX_INVITE_TTL_SECONDS) {
      return { valid: false, reason: 'Invite TTL exceeds maximum 24-hour limit.' };
    }

    if (typeof decoded.signature === 'string' && decoded.signature) {
      const ok = await verifyEd25519Canonical(this._serverPubkeySpki, invite, decoded.signature);
      if (!ok) {
        return { valid: false, reason: 'Invalid server signature on invite.' };
      }
      return { valid: true, invite };
    }

    if (typeof decoded.hostSignature === 'string' && decoded.hostSignature) {
      if (!hostPublicKey) {
        return { valid: false, reason: 'Room host identity not registered for offline invite.' };
      }
      const ok = await verifyEcdsaCanonicalEnvelope(hostPublicKey, invite, decoded.hostSignature);
      if (!ok) {
        return { valid: false, reason: 'Invalid host signature on invite.' };
      }
      return { valid: true, invite };
    }

    return { valid: false, reason: 'Missing cryptographic signature on invite.' };
  }

  async _verifySessionTicket(roomId, peerId, peerPubkey, rawTicketParam, currentEpoch, now) {
    const decoded = decodeInviteParam(rawTicketParam);
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      return { valid: false, reason: 'Malformed session ticket parameter.' };
    }
    const ticket = decoded.ticket;
    const serverSignature = decoded.serverSignature;
    if (!ticket || typeof ticket !== 'object' || Array.isArray(ticket)) {
      return { valid: false, reason: 'Malformed session ticket payload.' };
    }
    if (typeof serverSignature !== 'string' || !serverSignature) {
      return { valid: false, reason: 'Missing server signature on session ticket.' };
    }
    if (ticket.aud !== 'nym-board-client') {
      return { valid: false, reason: 'Invalid session ticket audience.' };
    }
    if (ticket.iss !== undefined && ticket.iss !== DEFAULT_ISSUER) {
      return { valid: false, reason: 'Invalid session ticket issuer.' };
    }
    if (typeof ticket.roomId !== 'string' || ticket.roomId.trim().toLowerCase() !== roomId.toLowerCase()) {
      return { valid: false, reason: 'Session ticket roomId mismatch.' };
    }
    if (ticket.peerId !== peerId) {
      return { valid: false, reason: 'Session ticket peerId mismatch.' };
    }
    if (
      typeof ticket.peerPublicKey !== 'string' ||
      !timingSafeEqualStrings(ticket.peerPublicKey.trim(), peerPubkey.trim())
    ) {
      return { valid: false, reason: 'Session ticket peerPublicKey mismatch.' };
    }
    if (ticket.role !== 'editor' && ticket.role !== 'viewer') {
      return { valid: false, reason: 'Invalid session ticket role.' };
    }
    if (!Number.isSafeInteger(ticket.epoch) || ticket.epoch !== currentEpoch) {
      return { valid: false, reason: 'Session ticket epoch has been revoked.' };
    }
    if (typeof ticket.jti !== 'string' || ticket.jti.length < 4) {
      return { valid: false, reason: 'Session ticket missing jti.' };
    }
    if (!Number.isSafeInteger(ticket.iat) || !Number.isSafeInteger(ticket.exp)) {
      return { valid: false, reason: 'Invalid session ticket timestamps.' };
    }
    if (ticket.iat > now + INVITE_CLOCK_SKEW_SECONDS || ticket.exp <= now) {
      return { valid: false, reason: 'Session ticket expired.' };
    }

    const sigOk = await verifyEd25519Canonical(this._serverPubkeySpki, ticket, serverSignature);
    if (!sigOk) {
      return { valid: false, reason: 'Invalid server signature on session ticket.' };
    }

    return { valid: true, ticket };
  }

  async _createLockdownFrame(roomId, epoch, reason = 'maintenance_read_only', lockdownId = null) {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      type: 'SYSTEM_LOCKDOWN',
      roomId: String(roomId).toLowerCase(),
      reason: String(reason || 'maintenance_read_only').slice(0, 80),
      epoch,
      timestamp: now,
      lockdownId: lockdownId || generateSecureTokenId('lock'),
    };
    const serverSignature = this._serverKeypair?.privateKey
      ? await signEd25519Canonical(this._serverKeypair.privateKey, payload)
      : '';
    return { ...payload, serverSignature };
  }

  async _createUnlockFrame(roomId, epoch, unlockId = null, timestamp = null) {
    const ts = Number.isSafeInteger(timestamp) ? timestamp : Math.floor(Date.now() / 1000);
    const payload = {
      type: 'SYSTEM_UNLOCK',
      roomId: String(roomId).toLowerCase(),
      epoch,
      timestamp: ts,
      unlockId: unlockId || generateSecureTokenId('unlock'),
    };
    const serverSignature = this._serverKeypair?.privateKey
      ? await signEd25519Canonical(this._serverKeypair.privateKey, payload)
      : '';
    return { ...payload, serverSignature };
  }

  async fetch(request) {
    await this._initPromise;
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/api/auth/pubkey') {
      return jsonResponse(
        {
          ok: true,
          algorithm: 'Ed25519',
          keySource: this._serverKeySource,
          serverPublicKey: this._serverPubkeySpki || '',
        },
        200,
        { 'Access-Control-Allow-Origin': '*' },
      );
    }

    // Host & Room Management API Routes
    if (request.method === 'POST') {
      if (url.pathname === '/api/rooms') {
        return this.handleCreateRoom(request);
      }
      if (url.pathname.endsWith('/invites')) {
        return this.handleCreateInvite(request);
      }
      if (url.pathname.endsWith('/actions')) {
        return this.handleHostAction(request);
      }
      if (url.pathname.endsWith('/transfer')) {
        return this.handleOwnershipTransfer(request);
      }
      if (url.pathname.endsWith('/lockdown')) {
        return this.handleTriggerLockdown(request);
      }
      if (url.pathname.endsWith('/unlock')) {
        return this.handleTriggerUnlock(request);
      }
    }

    // WebSocket Signaling Route
    const upgrade = request.headers.get('Upgrade');
    if (!upgrade || upgrade.toLowerCase() !== 'websocket') {
      return textSecurityResponse('Expected WebSocket upgrade.', 426);
    }

    if (!this._wsUpgradeLimiter.allow()) {
      return textSecurityResponse('Too many WebSocket connection attempts.', 429, {
        'Retry-After': String(Math.ceil(WS_CONNECT_RATE_LIMIT_WINDOW_MS / 1000)),
      });
    }

    const roomIdRaw = url.searchParams.get('room') || '';
    const peerId = (url.searchParams.get('peerId') || '').trim();
    const peerPubkey = (url.searchParams.get('pubkey') || '').trim();
    const inviteParam = url.searchParams.get('invite') || '';
    const ticketParam = url.searchParams.get('ticket') || '';
    const rawEpoch = url.searchParams.get('epoch');

    if (!isValidRoomId(roomIdRaw)) {
      return textSecurityResponse('Invalid room ID.', 400);
    }
    if (!isValidPeerId(peerId)) {
      return textSecurityResponse('Invalid peer ID.', 400);
    }

    const normalizedRoomId = roomIdRaw.trim().toLowerCase();
    const parsedEpoch = parseStrictEpoch(rawEpoch);
    if (rawEpoch !== null && Number.isNaN(parsedEpoch)) {
      return textSecurityResponse('Invalid epoch parameter.', 400);
    }

    const validPubkey = await isValidEcdsaPublicKeySpki(peerPubkey);
    if (!validPubkey) {
      return textSecurityResponse('Valid ECDSA P-256 public key is required.', 401);
    }

    const meta = this._getRoomMeta(normalizedRoomId);
    const currentEpoch = meta ? meta.token_epoch : 1;
    const isLockedDown = Boolean(meta && meta.is_locked_down === 1);

    if (parsedEpoch !== null && parsedEpoch < currentEpoch) {
      return textSecurityResponse('Session epoch revoked. Re-handshake required.', 401);
    }

    const now = Math.floor(Date.now() / 1000);
    let invitedRole = 'editor';
    let reserveJti = '';
    let resumedJti = '';
    const socketId = generateSecureTokenId('sock');

    if (inviteParam) {
      const inviteCheck = await this._verifySignedInvite(
        normalizedRoomId,
        inviteParam,
        currentEpoch,
        meta?.host_public_key || '',
        now,
      );
      if (!inviteCheck.valid) {
        return textSecurityResponse(inviteCheck.reason || 'Unauthorized invite token.', 401);
      }

      const verifiedInvite = inviteCheck.invite;
      if (parsedEpoch !== null && parsedEpoch !== verifiedInvite.epoch) {
        return textSecurityResponse('Session epoch mismatch with invite.', 401);
      }
      invitedRole = verifiedInvite.role;
      reserveJti = verifiedInvite.jti;
    } else if (ticketParam) {
      const ticketCheck = await this._verifySessionTicket(
        normalizedRoomId,
        peerId,
        peerPubkey,
        ticketParam,
        currentEpoch,
        now,
      );
      if (!ticketCheck.valid) {
        return textSecurityResponse(ticketCheck.reason || 'Unauthorized session ticket.', 401);
      }
      if (parsedEpoch !== null && parsedEpoch !== ticketCheck.ticket.epoch) {
        return textSecurityResponse('Session epoch mismatch with ticket.', 401);
      }
      invitedRole = ticketCheck.ticket.role;
      resumedJti = ticketCheck.ticket.jti;
    } else {
      return textSecurityResponse('Signed invite token is required.', 401);
    }

    this._rehydrateSessions();
    if (this._sessions.size >= MAX_PEERS_PER_ROOM && !this._sessions.has(peerId)) {
      return textSecurityResponse('Room is full.', 429);
    }

    const effectiveRole = isLockedDown ? 'viewer' : invitedRole;
    if (reserveJti) {
      const pubkeyHash = await sha256Hex(peerPubkey);
      const reserveResult = this.reserveToken(
        reserveJti,
        normalizedRoomId,
        effectiveRole,
        socketId,
        pubkeyHash,
      );
      if (!reserveResult.success) {
        return textSecurityResponse(reserveResult.reason || 'Token already in use or consumed.', 409);
      }
    }

    const WebSocketPairImpl = this.env?.WebSocketPairImpl || globalThis.WebSocketPair;
    const pair = new WebSocketPairImpl();
    const clientSocket = pair[0];
    const serverSocket = pair[1];

    this.attachSocket(peerId, serverSocket, {
      roomId: normalizedRoomId,
      role: effectiveRole,
      invitedRole,
      epoch: currentEpoch,
      jti: reserveJti,
      resumedJti,
      socketId,
      peerPublicKey: peerPubkey,
      requirePop: true,
      lockedDown: isLockedDown,
      lockdownReason: meta?.lockdown_reason || 'maintenance_read_only',
    });

    try {
      return new Response(null, {
        status: 101,
        webSocket: clientSocket,
      });
    } catch (err) {
      if (this.env?.WebSocketPairImpl) {
        return { status: 101, webSocket: clientSocket };
      }
      throw err;
    }
  }

  getRoomEpoch(roomId) {
    try {
      const meta = this._getRoomMeta(roomId);
      return meta ? meta.token_epoch : 1;
    } catch {
      return 1;
    }
  }

  reserveToken(jti, roomId, role, socketId, pubkeyHash = '') {
    if (typeof jti !== 'string' || !JTI_PATTERN.test(jti)) {
      return { success: false, reason: 'Invalid jti format.' };
    }
    if (!isValidRoomId(roomId)) {
      return { success: false, reason: 'Invalid roomId.' };
    }
    if (role !== 'editor' && role !== 'viewer') {
      return { success: false, reason: 'Invalid role.' };
    }

    const normalizedRoom = roomId.trim().toLowerCase();
    const now = Math.floor(Date.now() / 1000);
    const reservedUntil = now + TOKEN_RESERVATION_TTL_SECONDS;

    try {
      return this._transactionSync(() => {
        this._pruneExpiredRecordsSync(now);

        const rows = this._executeSql(
          'SELECT status, reserved_until, socket_id, room_id, role, pubkey_hash FROM consumed_tokens WHERE jti = ?',
          jti,
        ).toArray();

        if (rows.length > 0) {
          const entry = rows[0];
          if (entry.status === 'COMMITTED') {
            return { success: false, reason: 'Token already committed and consumed.' };
          }
          if (entry.status === 'REVOKED') {
            return { success: false, reason: 'Token revoked after failed authentication.' };
          }
          if (entry.status === 'RESERVED' && entry.reserved_until >= now && entry.socket_id !== socketId) {
            return { success: false, reason: 'Token currently reserved by another active connection.' };
          }
          if (entry.room_id !== normalizedRoom || entry.role !== role) {
            return { success: false, reason: 'Expired reservation bound to different room or role.' };
          }
          if (entry.pubkey_hash && pubkeyHash && entry.pubkey_hash !== pubkeyHash) {
            return { success: false, reason: 'Expired reservation bound to a different public key.' };
          }

          const updateRes = this._executeSql(
            "UPDATE consumed_tokens SET status = 'RESERVED', reserved_until = ?, socket_id = ?, pubkey_hash = ? WHERE jti = ? AND status = 'RESERVED'",
            reservedUntil,
            socketId,
            pubkeyHash || '',
            jti,
          );
          if (typeof updateRes?.rowsWritten === 'number' && updateRes.rowsWritten !== 1) {
            return { success: false, reason: 'Failed to update expired token reservation.' };
          }
          return { success: true };
        }

        this._executeSql(
          'INSERT INTO consumed_tokens (jti, room_id, role, status, reserved_until, socket_id, pubkey_hash) VALUES (?, ?, ?, ?, ?, ?, ?)',
          jti,
          normalizedRoom,
          role,
          'RESERVED',
          reservedUntil,
          socketId,
          pubkeyHash || '',
        );
        return { success: true };
      });
    } catch (err) {
      return { success: false, reason: err.message };
    }
  }

  commitToken(jti, socketId) {
    if (!jti || !socketId) {
      return false;
    }
    const now = Math.floor(Date.now() / 1000);
    try {
      return this._transactionSync(() => {
        const res = this._executeSql(
          "UPDATE consumed_tokens SET status = 'COMMITTED', consumed_at = ?, reserved_until = NULL WHERE jti = ? AND socket_id = ? AND status = 'RESERVED'",
          now,
          jti,
          socketId,
        );
        if (typeof res?.rowsWritten === 'number' && res.rowsWritten !== 1) {
          return false;
        }
        const row = this._executeSql(
          'SELECT status, socket_id FROM consumed_tokens WHERE jti = ?',
          jti,
        ).one();
        return Boolean(row && row.status === 'COMMITTED' && row.socket_id === socketId);
      });
    } catch {
      return false;
    }
  }

  revokeToken(jti, socketId) {
    if (!jti || !socketId) {
      return false;
    }
    const now = Math.floor(Date.now() / 1000);
    try {
      return this._transactionSync(() => {
        const res = this._executeSql(
          "UPDATE consumed_tokens SET status = 'REVOKED', consumed_at = ?, reserved_until = NULL WHERE jti = ? AND socket_id = ? AND status = 'RESERVED'",
          now,
          jti,
          socketId,
        );
        return typeof res?.rowsWritten === 'number' ? res.rowsWritten > 0 : true;
      });
    } catch {
      return false;
    }
  }

  _useHibernation() {
    return Boolean(
      typeof this.state?.acceptWebSocket === 'function' &&
        typeof this.state?.getWebSockets === 'function',
    );
  }

  _serializeAttachment(peerId, sessionEntry) {
    return {
      peerId: String(peerId || ''),
      roomId: sessionEntry.roomId,
      role: sessionEntry.role,
      invitedRole: sessionEntry.invitedRole,
      epoch: sessionEntry.epoch,
      jti: sessionEntry.jti || '',
      resumedJti: sessionEntry.resumedJti || '',
      socketId: sessionEntry.socketId || '',
      sessionId: sessionEntry.sessionId,
      peerPublicKey: sessionEntry.peerPublicKey || '',
      challengeNonce: sessionEntry.challengeNonce || '',
      requirePop: Boolean(sessionEntry.requirePop),
      isChallengeSolved: Boolean(sessionEntry.isChallengeSolved),
      challengeExpiresAt: sessionEntry.challengeExpiresAt || 0,
      lockedDown: Boolean(sessionEntry.lockedDown),
      lockdownReason: sessionEntry.lockdownReason || 'maintenance_read_only',
    };
  }

  _persistSocketAttachment(peerId, sessionEntry) {
    if (!sessionEntry?.ws || typeof sessionEntry.ws.serializeAttachment !== 'function') {
      return;
    }
    try {
      sessionEntry.ws.serializeAttachment(this._serializeAttachment(peerId, sessionEntry));
    } catch {
      // Ignore attachment serialization failures in non-hibernating mock sockets.
    }
  }

  _rehydrateSessions() {
    if (!this._useHibernation()) {
      return;
    }
    let sockets = [];
    try {
      sockets = this.state.getWebSockets() || [];
    } catch {
      return;
    }

    const activeWsSet = new Set(sockets);
    for (const [peerId, entry] of this._sessions.entries()) {
      if (!activeWsSet.has(entry.ws)) {
        if (entry.authTimer !== null) {
          clearTimeout(entry.authTimer);
          entry.authTimer = null;
        }
        this._sessions.delete(peerId);
      }
    }

    for (const ws of sockets) {
      if (typeof ws.deserializeAttachment !== 'function') {
        continue;
      }
      let att = null;
      try {
        att = ws.deserializeAttachment();
      } catch {
        continue;
      }
      if (!att || !isValidPeerId(att.peerId)) {
        continue;
      }
      const existing = this._sessions.get(att.peerId);
      if (existing && existing.ws === ws) {
        continue;
      }
      const normalizedRole = att.role === 'viewer' ? 'viewer' : 'editor';
      const normalizedInvitedRole = att.invitedRole === 'viewer'
        ? 'viewer'
        : att.invitedRole === 'editor'
          ? 'editor'
          : normalizedRole;

      this._sessions.set(att.peerId, {
        ws,
        limiter: new RateLimiter(),
        roomId: String(att.roomId || 'nym-room').toLowerCase(),
        role: normalizedRole,
        invitedRole: normalizedInvitedRole,
        epoch: Number.isInteger(att.epoch) && att.epoch >= 1 ? att.epoch : 1,
        jti: att.jti || '',
        resumedJti: att.resumedJti || '',
        socketId: att.socketId || '',
        sessionId: att.sessionId || '',
        peerPublicKey: att.peerPublicKey || '',
        challengeNonce: att.challengeNonce || '',
        requirePop: Boolean(att.requirePop),
        isChallengeSolved: Boolean(att.isChallengeSolved),
        challengeExpiresAt: Number.isFinite(att.challengeExpiresAt) ? att.challengeExpiresAt : 0,
        authTimer: null,
        lockedDown: Boolean(att.lockedDown),
        lockdownReason: att.lockdownReason || 'maintenance_read_only',
      });
    }
  }

  _scheduleAuthTimeoutAlarm(deadlineMs) {
    if (typeof this.state?.storage?.setAlarm !== 'function') {
      return false;
    }
    try {
      Promise.resolve(this.state.storage.setAlarm(deadlineMs)).catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  async alarm() {
    await this._initPromise;
    this._rehydrateSessions();
    const now = Date.now();
    let nextAlarmAt = null;

    for (const [peerId, sess] of Array.from(this._sessions.entries())) {
      if (sess.isChallengeSolved || !sess.challengeExpiresAt) {
        continue;
      }
      if (sess.challengeExpiresAt <= now) {
        if (sess.jti && sess.socketId) {
          this.revokeToken(sess.jti, sess.socketId);
        }
        try {
          sess.ws.close(4403, 'Authentication challenge timed out.');
        } catch {
          // Ignore close errors
        }
        this._removePeer(peerId, sess.ws, { closeSocket: false });
      } else if (nextAlarmAt === null || sess.challengeExpiresAt < nextAlarmAt) {
        nextAlarmAt = sess.challengeExpiresAt;
      }
    }

    if (nextAlarmAt !== null) {
      this._scheduleAuthTimeoutAlarm(nextAlarmAt);
    }
  }

  async webSocketMessage(ws, message) {
    await this._initPromise;
    this._rehydrateSessions();
    let att = null;
    try {
      att = typeof ws?.deserializeAttachment === 'function' ? ws.deserializeAttachment() : null;
    } catch {
      return;
    }
    const peerId = att?.peerId;
    if (!isValidPeerId(peerId)) {
      try {
        ws.close(4403, 'Missing session attachment.');
      } catch {
        // Ignore close errors
      }
      return;
    }
    const session = this._sessions.get(peerId);
    if (
      session &&
      !session.isChallengeSolved &&
      session.challengeExpiresAt > 0 &&
      Date.now() > session.challengeExpiresAt
    ) {
      if (session.jti && session.socketId) {
        this.revokeToken(session.jti, session.socketId);
      }
      try {
        ws.close(4403, 'Authentication challenge timed out.');
      } catch {
        // Ignore close errors
      }
      this._removePeer(peerId, ws, { closeSocket: false });
      return;
    }
    await this.handleMessage(peerId, ws, message);
  }

  async webSocketClose(ws) {
    await this._initPromise;
    this._rehydrateSessions();
    let att = null;
    try {
      att = typeof ws?.deserializeAttachment === 'function' ? ws.deserializeAttachment() : null;
    } catch {
      return;
    }
    if (att?.peerId) {
      this._removePeer(att.peerId, ws, { closeSocket: false });
    }
  }

  async webSocketError(ws) {
    await this._initPromise;
    this._rehydrateSessions();
    let att = null;
    try {
      att = typeof ws?.deserializeAttachment === 'function' ? ws.deserializeAttachment() : null;
    } catch {
      return;
    }
    if (att?.peerId) {
      this._removePeer(att.peerId, ws, { closeSocket: true });
    }
  }

  attachSocket(peerId, ws, info = {}) {
    const useHibernation = this._useHibernation();
    this._rehydrateSessions();

    const existing = this._sessions.get(peerId);
    if (existing) {
      this._removePeer(peerId, existing.ws, { closeCode: 1000, closeReason: 'Replaced by new connection' });
    }

    const existingPeerEntries = Array.from(this._sessions.entries()).filter(([, s]) => s.isChallengeSolved);
    const existingPeers = existingPeerEntries.map(([id]) => id);
    const peerRoles = Object.fromEntries(existingPeerEntries.map(([id, sess]) => [id, sess.role]));
    const limiter = new RateLimiter();
    const sessionId = generateSecureTokenId('sess');
    const challengeNonce = generateSecureTokenId('chal');
    const requirePop = Boolean(info.requirePop || info.peerPublicKey);
    const challengeExpiresAt = requirePop ? Date.now() + AUTH_CHALLENGE_TIMEOUT_MS : 0;

    const normalizedRole = info.role === 'viewer' ? 'viewer' : 'editor';
    const normalizedInvitedRole = info.invitedRole === 'viewer'
      ? 'viewer'
      : info.invitedRole === 'editor'
        ? 'editor'
        : normalizedRole;

    const sessionEntry = {
      ws,
      limiter,
      roomId: (info.roomId || 'nym-room').toLowerCase(),
      role: normalizedRole,
      invitedRole: normalizedInvitedRole,
      epoch: Number.isInteger(info.epoch) && info.epoch >= 1 ? info.epoch : 1,
      jti: info.jti || '',
      resumedJti: info.resumedJti || '',
      socketId: info.socketId || '',
      sessionId,
      peerPublicKey: info.peerPublicKey || '',
      challengeNonce,
      requirePop,
      isChallengeSolved: !requirePop,
      challengeExpiresAt,
      authTimer: null,
      lockedDown: Boolean(info.lockedDown),
      lockdownReason: info.lockdownReason || 'maintenance_read_only',
    };

    if (useHibernation) {
      this.state.acceptWebSocket(ws, [peerId, sessionEntry.roomId]);
      this._persistSocketAttachment(peerId, sessionEntry);
    } else {
      if (typeof ws.accept === 'function') {
        ws.accept();
      }
      ws.addEventListener('message', (event) => {
        this.handleMessage(peerId, ws, event.data);
      });
      ws.addEventListener('close', () => {
        this._removePeer(peerId, ws, { closeSocket: false });
      });
      ws.addEventListener('error', () => {
        this._removePeer(peerId, ws, { closeSocket: true });
      });
    }

    this._sessions.set(peerId, sessionEntry);

    if (requirePop) {
      const alarmScheduled = useHibernation && this._scheduleAuthTimeoutAlarm(challengeExpiresAt);
      if (!alarmScheduled) {
        sessionEntry.authTimer = setTimeout(() => {
          sessionEntry.authTimer = null;
          const active = this._sessions.get(peerId);
          if (active === sessionEntry && !active.isChallengeSolved) {
            if (active.jti && active.socketId) {
              this.revokeToken(active.jti, active.socketId);
            }
            try {
              ws.close(4403, 'Authentication challenge timed out.');
            } catch {
              // Ignore close errors
            }
            this._removePeer(peerId, ws, { closeSocket: false });
          }
        }, AUTH_CHALLENGE_TIMEOUT_MS);
      }
      this._sendJson(ws, {
        type: 'auth-challenge',
        challengeNonce,
        sessionId,
        serverTime: Math.floor(Date.now() / 1000),
      });
    } else {
      this._issueWelcomeAndTicket(peerId, ws, sessionEntry, existingPeers, peerRoles);
    }
  }

  async _issueWelcomeAndTicket(peerId, ws, sessionEntry, existingPeers, peerRoles = {}) {
    if (sessionEntry.jti) {
      const committed = this.commitToken(sessionEntry.jti, sessionEntry.socketId);
      if (!committed) {
        ws.close(4401, 'Token reservation expired, revoked, or already consumed.');
        this._removePeer(peerId, ws);
        return;
      }
    }

    const now = Math.floor(Date.now() / 1000);
    const ticketPayload = {
      iss: DEFAULT_ISSUER,
      aud: 'nym-board-client',
      roomId: sessionEntry.roomId,
      sessionId: sessionEntry.sessionId,
      peerId,
      peerPublicKey: sessionEntry.peerPublicKey,
      jti: sessionEntry.jti || sessionEntry.resumedJti || '',
      role: sessionEntry.role,
      epoch: sessionEntry.epoch,
      iat: now,
      exp: now + 86400,
    };

    const serverSignature = this._serverKeypair?.privateKey
      ? await signEd25519Canonical(this._serverKeypair.privateKey, ticketPayload)
      : '';

    const lockdownFrame = sessionEntry.lockedDown
      ? await this._createLockdownFrame(sessionEntry.roomId, sessionEntry.epoch, sessionEntry.lockdownReason)
      : null;

    let recentUnlocks = [];
    if (sessionEntry.roomId) {
      try {
        recentUnlocks = this._executeSql(
          'SELECT unlock_id, room_id, epoch, timestamp FROM processed_unlock_frames WHERE room_id = ? ORDER BY epoch DESC LIMIT 50',
          sessionEntry.roomId.toLowerCase(),
        )
          .toArray()
          .map((row) => ({
            unlockId: row.unlock_id,
            roomId: row.room_id,
            epoch: row.epoch,
            timestamp: row.timestamp,
          }));
      } catch {
        recentUnlocks = [];
      }
    }

    this._sendJson(ws, {
      type: 'welcome',
      peerId,
      peers: existingPeers,
      peerRoles,
      maxPeers: MAX_PEERS_PER_ROOM,
      role: sessionEntry.role,
      epoch: sessionEntry.epoch,
      lockedDown: sessionEntry.lockedDown,
      lockdownFrame,
      recentUnlocks,
      serverTime: now,
      sessionTicket: ticketPayload,
      serverSignature,
      serverPublicKey: this._serverPubkeySpki,
    });

    this._broadcastExcept(peerId, {
      type: 'peer-joined',
      peerId,
      role: sessionEntry.role,
    });
  }

  async handleMessage(peerId, ws, rawData) {
    const session = this._sessions.get(peerId);
    if (!session || session.ws !== ws) {
      return;
    }

    if (!session.limiter.allow()) {
      this._sendJson(ws, { type: 'error', message: 'Rate limit exceeded. Slow down.' });
      return;
    }

    if (typeof rawData !== 'string') {
      this._sendJson(ws, { type: 'error', message: 'Binary signaling frames are not supported.' });
      return;
    }

    const check = validateClientSignalingMessage(rawData);
    if (!check.valid) {
      this._sendJson(ws, { type: 'error', message: check.reason });
      return;
    }

    const msg = check.message;

    if (msg.type === 'auth-challenge-response') {
      if (session.isChallengeSolved) {
        return;
      }
      const challengeStr = `NYM_CHALLENGE:${session.challengeNonce}:${session.sessionId}`;
      const isValid = session.peerPublicKey
        ? await verifyEcdsaCanonicalEnvelope(
            session.peerPublicKey,
            { challenge: challengeStr },
            msg.signature,
          ).catch(() => false)
        : false;

      if (!isValid) {
        if (session.jti && session.socketId) {
          this.revokeToken(session.jti, session.socketId);
        }
        ws.close(4403, 'Proof-of-Possession challenge failed.');
        this._removePeer(peerId, ws);
        return;
      }

      if (session.authTimer !== null) {
        clearTimeout(session.authTimer);
        session.authTimer = null;
      }
      session.isChallengeSolved = true;
      session.challengeExpiresAt = 0;
      this._persistSocketAttachment(peerId, session);
      const existingEntries = Array.from(this._sessions.entries()).filter(([id, s]) => id !== peerId && s.isChallengeSolved);
      const existingPeers = existingEntries.map(([id]) => id);
      const peerRoles = Object.fromEntries(existingEntries.map(([id, s]) => [id, s.role]));
      await this._issueWelcomeAndTicket(peerId, ws, session, existingPeers, peerRoles);
      return;
    }

    if (msg.type === 'auth-challenge-request') {
      if (session.isChallengeSolved) {
        return;
      }
      this._sendJson(ws, {
        type: 'auth-challenge',
        challengeNonce: session.challengeNonce,
        sessionId: session.sessionId,
        serverTime: Math.floor(Date.now() / 1000),
      });
      return;
    }

    // Fail-closed: refuse ping/signal before Proof-of-Possession challenge is solved
    if (!session.isChallengeSolved) {
      if (session.jti && session.socketId) {
        this.revokeToken(session.jti, session.socketId);
      }
      ws.close(4403, 'Authentication required before signaling.');
      this._removePeer(peerId, ws);
      return;
    }

    if (msg.type === 'ping') {
      this._sendJson(ws, { type: 'pong', ts: Date.now() });
      return;
    }

    if (msg.type === 'signal') {
      if (session.role === 'viewer' && msg.signal?.type === 'offer') {
        ws.close(4403, 'Viewer write violation: viewers cannot initiate write offers.');
        this._removePeer(peerId, ws);
        return;
      }

      const target = this._sessions.get(msg.targetId);
      if (!target || !target.isChallengeSolved) {
        this._sendJson(ws, { type: 'error', message: 'Target peer is not ready in this room.' });
        return;
      }
      this._sendJson(target.ws, {
        type: 'signal',
        fromId: peerId,
        fromRole: session.role,
        signal: msg.signal,
      });
    }
  }

  async handleCreateRoom(request) {
    if (!this._createRoomLimiter.allow()) {
      return jsonResponse(
        { error: 'Too many room creation requests. Please retry shortly.' },
        429,
        { 'Retry-After': String(Math.ceil(ROOM_CREATE_RATE_LIMIT_WINDOW_MS / 1000)) },
      );
    }
    try {
      const body = await request.json();
      const { roomId, title, hostPublicKey, recoveryKeyHash } = body || {};
      if (!isValidRoomId(roomId)) {
        return jsonResponse({ error: 'Invalid roomId.' }, 400);
      }
      const validHostKey = await isValidEcdsaPublicKeySpki(hostPublicKey);
      if (!validHostKey) {
        return jsonResponse({ error: 'Valid ECDSA P-256 hostPublicKey is required.' }, 400);
      }

      const normalizedRoom = roomId.trim().toLowerCase();
      const now = Math.floor(Date.now() / 1000);
      const cleanTitle = typeof title === 'string' && title.trim() ? title.trim().slice(0, 80) : 'Untitled Board';

      const created = this._transactionSync(() => {
        const existing = this._executeSql(
          'SELECT host_public_key FROM room_meta WHERE room_id = ?',
          normalizedRoom,
        ).toArray();
        if (existing.length > 0) {
          return { conflict: true };
        }
        this._executeSql(
          'INSERT INTO room_meta (room_id, title, host_public_key, recovery_key_hash, token_epoch, is_locked_down, lockdown_reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          normalizedRoom,
          cleanTitle,
          hostPublicKey.trim(),
          typeof recoveryKeyHash === 'string' ? recoveryKeyHash : '',
          1,
          0,
          '',
          now,
          now,
        );
        return { conflict: false };
      });

      if (created.conflict) {
        return jsonResponse({ error: 'Room already exists.' }, 409);
      }

      return jsonResponse({ ok: true, roomId: normalizedRoom, epoch: 1 }, 200);
    } catch (err) {
      return jsonResponse({ error: err.message || 'Invalid JSON body.' }, 400);
    }
  }

  async _verifyHostEnvelopeRequest(request, expectedActions = null) {
    let envelope;
    try {
      envelope = await request.json();
    } catch {
      return { ok: false, status: 400, error: 'Invalid JSON request body.' };
    }

    const url = new URL(request.url);
    const { requestId, roomId, action, epoch, timestamp, payloadHash, actionParams, hostSignature } = envelope || {};
    const resolved = this._resolveRoomIdFromRequest(url, roomId);
    if (!resolved.valid) {
      return { ok: false, status: 400, error: resolved.error };
    }

    if (typeof requestId !== 'string' || !REQUEST_ID_PATTERN.test(requestId)) {
      return { ok: false, status: 400, error: 'Valid requestId is required.' };
    }
    if (typeof action !== 'string' || !action || (expectedActions && !expectedActions.has(action))) {
      return { ok: false, status: 400, error: 'Invalid or unsupported host action.' };
    }
    if (!Number.isInteger(epoch) || epoch < 1) {
      return { ok: false, status: 400, error: 'Valid positive integer epoch is required.' };
    }
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(timestamp) || Math.abs(now - timestamp) > HOST_ACTION_FRESHNESS_WINDOW_SECONDS) {
      return { ok: false, status: 401, error: 'Host action timestamp expired or invalid.' };
    }

    const meta = this._getRoomMeta(resolved.roomId);
    if (!meta || !meta.host_public_key) {
      return { ok: false, status: 404, error: 'Room or host key not registered.' };
    }

    const canonParams = canonicalJson(actionParams || {});
    const computedHash = await sha256Hex(canonParams);
    if (typeof payloadHash !== 'string' || computedHash !== payloadHash) {
      return { ok: false, status: 400, error: 'Payload hash mismatch.' };
    }

    const verifyEnvelope = {
      requestId,
      roomId,
      action,
      epoch,
      timestamp,
      payloadHash,
    };
    const isSigValid = await verifyEcdsaCanonicalEnvelope(meta.host_public_key, verifyEnvelope, hostSignature || '');
    if (!isSigValid) {
      return { ok: false, status: 401, error: 'Invalid host signature.' };
    }

    return {
      ok: true,
      now,
      roomId: resolved.roomId,
      requestId,
      action,
      epoch,
      actionParams: actionParams || {},
      expectedHostPubkey: meta.host_public_key,
    };
  }

  async handleCreateInvite(request) {
    const auth = await this._verifyHostEnvelopeRequest(request, new Set(['issue_invite']));
    if (!auth.ok) {
      return jsonResponse({ error: auth.error }, auth.status);
    }

    try {
      const requestedRole = auth.actionParams?.role || 'editor';
      if (requestedRole !== 'editor' && requestedRole !== 'viewer') {
        return jsonResponse({ error: 'Invite role must be editor or viewer.' }, 400);
      }

      const rawJti = auth.actionParams?.jti || generateSecureTokenId('jti');
      if (typeof rawJti !== 'string' || !JTI_PATTERN.test(rawJti)) {
        return jsonResponse({ error: 'Invalid jti parameter.' }, 400);
      }

      const ttlRaw = auth.actionParams?.ttlSeconds ?? DEFAULT_INVITE_TTL_SECONDS;
      if (!Number.isFinite(ttlRaw) || ttlRaw < 60 || ttlRaw > MAX_INVITE_TTL_SECONDS) {
        return jsonResponse({ error: 'ttlSeconds must be between 60 and 86400.' }, 400);
      }
      const ttlSeconds = Math.floor(ttlRaw);

      const txResult = this._transactionSync(() => {
        const freshMeta = this._getRoomMeta(auth.roomId);
        if (!freshMeta || freshMeta.host_public_key !== auth.expectedHostPubkey) {
          throw new Error('ROOM_KEY_CHANGED');
        }
        if (freshMeta.token_epoch !== auth.epoch) {
          throw new Error('STALE_EPOCH');
        }
        const existing = this._executeSql('SELECT 1 FROM processed_host_requests WHERE request_id = ?', auth.requestId).toArray();
        if (existing.length > 0) {
          throw new Error('REPLAY_DETECTED');
        }
        this._executeSql(
          'INSERT INTO processed_host_requests (request_id, room_id, created_at) VALUES (?, ?, ?)',
          auth.requestId,
          auth.roomId,
          auth.now,
        );
        this._pruneExpiredRecordsSync(auth.now);
        return {
          epoch: freshMeta.token_epoch,
          effectiveRole: freshMeta.is_locked_down === 1 ? 'viewer' : requestedRole,
        };
      });

      const invite = {
        iss: DEFAULT_ISSUER,
        aud: 'nym-board-invite',
        roomId: auth.roomId,
        hostPublicKey: auth.expectedHostPubkey,
        jti: rawJti,
        role: txResult.effectiveRole,
        epoch: txResult.epoch,
        iat: auth.now,
        exp: auth.now + ttlSeconds,
      };
      const signature = await signEd25519Canonical(this._serverKeypair.privateKey, invite);
      const inviteToken = encodeInviteToken({ invite, signature });

      return jsonResponse({ ok: true, invite, signature, inviteToken }, 200);
    } catch (err) {
      return jsonResponse({ error: err.message }, 409);
    }
  }

  async handleHostAction(request) {
    const auth = await this._verifyHostEnvelopeRequest(request);
    if (!auth.ok) {
      return jsonResponse({ error: auth.error }, auth.status);
    }

    try {
      const actionResult = this._transactionSync(() => {
        const freshMeta = this._getRoomMeta(auth.roomId);
        if (!freshMeta || freshMeta.host_public_key !== auth.expectedHostPubkey) {
          throw new Error('ROOM_KEY_CHANGED');
        }
        if (freshMeta.token_epoch !== auth.epoch) {
          throw new Error('STALE_EPOCH');
        }
        const existing = this._executeSql('SELECT 1 FROM processed_host_requests WHERE request_id = ?', auth.requestId).toArray();
        if (existing.length > 0) {
          throw new Error('REPLAY_DETECTED');
        }
        this._executeSql(
          'INSERT INTO processed_host_requests (request_id, room_id, created_at) VALUES (?, ?, ?)',
          auth.requestId,
          auth.roomId,
          auth.now,
        );
        this._pruneExpiredRecordsSync(auth.now);

        if (auth.action === 'revoke_epoch') {
          const nextEpoch = freshMeta.token_epoch + 1;
          this._executeSql(
            'UPDATE room_meta SET token_epoch = ?, updated_at = ? WHERE room_id = ?',
            nextEpoch,
            auth.now,
            auth.roomId,
          );
          return { success: true, newEpoch: nextEpoch, action: 'revoke_epoch' };
        }

        return { success: true, action: auth.action };
      });

      if (actionResult.action === 'revoke_epoch') {
        this._purgeAllSessions(4401, 'Epoch revoked by host');
      }

      return jsonResponse(actionResult, 200);
    } catch (err) {
      return jsonResponse({ error: err.message }, 409);
    }
  }

  async handleOwnershipTransfer(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
    }

    const url = new URL(request.url);
    const { roomId, currentHostSignature, targetHostPublicKey, transferEnvelope } = body || {};

    const resolved = this._resolveRoomIdFromRequest(url, roomId);
    if (!resolved.valid) {
      return jsonResponse({ error: resolved.error }, 400);
    }

    if (!transferEnvelope || typeof transferEnvelope !== 'object' || Array.isArray(transferEnvelope)) {
      return jsonResponse({ error: 'transferEnvelope object is required.' }, 400);
    }

    const {
      requestId,
      action,
      roomId: envRoomId,
      targetHostPublicKey: envTargetKey,
      epoch: envEpoch,
      timestamp: envTimestamp,
    } = transferEnvelope;

    if (action !== 'transfer_ownership') {
      return jsonResponse({ error: 'transferEnvelope.action must be transfer_ownership.' }, 400);
    }
    if (typeof requestId !== 'string' || !REQUEST_ID_PATTERN.test(requestId)) {
      return jsonResponse({ error: 'Valid transferEnvelope.requestId is required.' }, 400);
    }
    if (typeof envRoomId !== 'string' || envRoomId.toLowerCase() !== resolved.roomId) {
      return jsonResponse({ error: 'transferEnvelope.roomId mismatch.' }, 400);
    }
    if (typeof targetHostPublicKey !== 'string' || envTargetKey !== targetHostPublicKey) {
      return jsonResponse({ error: 'transferEnvelope.targetHostPublicKey mismatch.' }, 400);
    }
    const isTargetValid = await isValidEcdsaPublicKeySpki(targetHostPublicKey);
    if (!isTargetValid) {
      return jsonResponse({ error: 'Valid ECDSA P-256 targetHostPublicKey is required.' }, 400);
    }
    if (!Number.isInteger(envEpoch) || envEpoch < 1) {
      return jsonResponse({ error: 'Valid integer transferEnvelope.epoch is required.' }, 400);
    }
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(envTimestamp) || Math.abs(now - envTimestamp) > HOST_ACTION_FRESHNESS_WINDOW_SECONDS) {
      return jsonResponse({ error: 'Transfer timestamp expired or invalid.' }, 401);
    }

    const meta = this._getRoomMeta(resolved.roomId);
    if (!meta || !meta.host_public_key) {
      return jsonResponse({ error: 'Room not found.' }, 404);
    }

    const isSigValid = await verifyEcdsaCanonicalEnvelope(
      meta.host_public_key,
      transferEnvelope,
      currentHostSignature || '',
    );
    if (!isSigValid) {
      return jsonResponse({ error: 'Invalid host transfer signature.' }, 401);
    }

    try {
      const result = this._transactionSync(() => {
        const freshMeta = this._getRoomMeta(resolved.roomId);
        if (!freshMeta || freshMeta.host_public_key !== meta.host_public_key) {
          throw new Error('ROOM_KEY_CHANGED');
        }
        if (freshMeta.token_epoch !== envEpoch) {
          throw new Error('STALE_EPOCH');
        }
        const existing = this._executeSql('SELECT 1 FROM processed_host_requests WHERE request_id = ?', requestId).toArray();
        if (existing.length > 0) {
          throw new Error('REPLAY_DETECTED');
        }
        this._executeSql(
          'INSERT INTO processed_host_requests (request_id, room_id, created_at) VALUES (?, ?, ?)',
          requestId,
          resolved.roomId,
          now,
        );
        this._pruneExpiredRecordsSync(now);

        const nextEpoch = freshMeta.token_epoch + 1;
        this._executeSql(
          'UPDATE room_meta SET host_public_key = ?, token_epoch = ?, updated_at = ? WHERE room_id = ?',
          targetHostPublicKey.trim(),
          nextEpoch,
          now,
          resolved.roomId,
        );
        return { newEpoch: nextEpoch };
      });

      this._purgeAllSessions(4402, 'Ownership transferred. Re-handshake required.');
      return jsonResponse(
        { ok: true, newEpoch: result.newEpoch, newHostPublicKey: targetHostPublicKey.trim() },
        200,
      );
    } catch (err) {
      return jsonResponse({ error: err.message }, 409);
    }
  }

  async _authorizePrivilegedRoomMutation(request, expectedAction) {
    const authHeader = request.headers.get('Authorization') || '';
    const adminSecret = this.env?.ADMIN_LOCKDOWN_SECRET || '';
    if (adminSecret && authHeader.startsWith('Bearer ')) {
      const supplied = authHeader.slice(7);
      if (!timingSafeEqualStrings(supplied, adminSecret)) {
        return { ok: false, status: 401, error: 'Invalid admin credentials.' };
      }
      let body = {};
      try {
        body = await request.json();
      } catch {
        return { ok: false, status: 400, error: 'Invalid JSON request body.' };
      }
      const url = new URL(request.url);
      const resolved = this._resolveRoomIdFromRequest(url, body.roomId);
      if (!resolved.valid) {
        return { ok: false, status: 400, error: resolved.error };
      }
      const now = Math.floor(Date.now() / 1000);
      const requestId = body.requestId;
      if (typeof requestId !== 'string' || !REQUEST_ID_PATTERN.test(requestId)) {
        return { ok: false, status: 400, error: 'Valid requestId is required.' };
      }
      if (!Number.isFinite(body.timestamp) || Math.abs(now - body.timestamp) > HOST_ACTION_FRESHNESS_WINDOW_SECONDS) {
        return { ok: false, status: 401, error: 'Timestamp expired or invalid.' };
      }
      return {
        ok: true,
        mode: 'admin',
        now,
        roomId: resolved.roomId,
        requestId,
        actionParams: body.actionParams || { reason: body.reason },
      };
    }

    const hostAuth = await this._verifyHostEnvelopeRequest(request, new Set([expectedAction]));
    if (!hostAuth.ok) {
      return hostAuth;
    }
    return { ...hostAuth, mode: 'host' };
  }

  async handleTriggerLockdown(request) {
    const auth = await this._authorizePrivilegedRoomMutation(request, 'lockdown');
    if (!auth.ok) {
      return jsonResponse({ error: auth.error }, auth.status);
    }

    try {
      const reason = String(auth.actionParams?.reason || 'maintenance_read_only').slice(0, 80);
      const txRes = this._transactionSync(() => {
        const freshMeta = this._getRoomMeta(auth.roomId);
        if (!freshMeta) {
          throw new Error('ROOM_NOT_FOUND');
        }
        if (auth.mode === 'host') {
          if (freshMeta.host_public_key !== auth.expectedHostPubkey) {
            throw new Error('ROOM_KEY_CHANGED');
          }
          if (freshMeta.token_epoch !== auth.epoch) {
            throw new Error('STALE_EPOCH');
          }
        }
        const existing = this._executeSql('SELECT 1 FROM processed_host_requests WHERE request_id = ?', auth.requestId).toArray();
        if (existing.length > 0) {
          throw new Error('REPLAY_DETECTED');
        }
        this._executeSql(
          'INSERT INTO processed_host_requests (request_id, room_id, created_at) VALUES (?, ?, ?)',
          auth.requestId,
          auth.roomId,
          auth.now,
        );
        this._pruneExpiredRecordsSync(auth.now);

        this._executeSql(
          'UPDATE room_meta SET is_locked_down = 1, lockdown_reason = ?, updated_at = ? WHERE room_id = ?',
          reason,
          auth.now,
          auth.roomId,
        );
        return { epoch: freshMeta.token_epoch };
      });

      // Enforce read-only role on active & hibernated sockets and persist attachments
      this._rehydrateSessions();
      for (const [peerId, sess] of this._sessions.entries()) {
        sess.role = 'viewer';
        sess.lockedDown = true;
        this._persistSocketAttachment(peerId, sess);
      }

      const frame = await this._createLockdownFrame(auth.roomId, txRes.epoch, reason);
      this._broadcastExcept(null, frame);

      return jsonResponse({ ok: true, lockdown: frame }, 200);
    } catch (err) {
      const status = err.message === 'ROOM_NOT_FOUND' ? 404 : 409;
      return jsonResponse({ error: err.message }, status);
    }
  }

  async handleTriggerUnlock(request) {
    const auth = await this._authorizePrivilegedRoomMutation(request, 'unlock');
    if (!auth.ok) {
      return jsonResponse({ error: auth.error }, auth.status);
    }

    const rawUnlockId = auth.actionParams?.unlockId;
    if (rawUnlockId !== undefined && (typeof rawUnlockId !== 'string' || !JTI_PATTERN.test(rawUnlockId))) {
      return jsonResponse({ error: 'Invalid unlockId parameter.' }, 400);
    }
    const unlockId = rawUnlockId || generateSecureTokenId('unlock');

    try {
      const txRes = this._transactionSync(() => {
        const freshMeta = this._getRoomMeta(auth.roomId);
        if (!freshMeta) {
          throw new Error('ROOM_NOT_FOUND');
        }
        if (auth.mode === 'host') {
          if (freshMeta.host_public_key !== auth.expectedHostPubkey) {
            throw new Error('ROOM_KEY_CHANGED');
          }
          if (freshMeta.token_epoch !== auth.epoch) {
            throw new Error('STALE_EPOCH');
          }
        }
        const existing = this._executeSql('SELECT 1 FROM processed_host_requests WHERE request_id = ?', auth.requestId).toArray();
        if (existing.length > 0) {
          throw new Error('REPLAY_DETECTED');
        }
        const dupUnlock = this._executeSql('SELECT 1 FROM processed_unlock_frames WHERE unlock_id = ?', unlockId).toArray();
        if (dupUnlock.length > 0) {
          throw new Error('DUPLICATE_UNLOCK_ID');
        }

        const nextEpoch = freshMeta.token_epoch + 1;
        const lastUnlockEpoch = Number.isSafeInteger(freshMeta.last_unlock_epoch) ? freshMeta.last_unlock_epoch : 0;
        if (nextEpoch <= lastUnlockEpoch) {
          throw new Error('STALE_UNLOCK_EPOCH');
        }

        this._executeSql(
          'INSERT INTO processed_host_requests (request_id, room_id, created_at) VALUES (?, ?, ?)',
          auth.requestId,
          auth.roomId,
          auth.now,
        );
        this._executeSql(
          'INSERT INTO processed_unlock_frames (unlock_id, room_id, epoch, timestamp, created_at) VALUES (?, ?, ?, ?, ?)',
          unlockId,
          auth.roomId,
          nextEpoch,
          auth.now,
          auth.now,
        );
        this._pruneExpiredRecordsSync(auth.now);

        this._executeSql(
          "UPDATE room_meta SET is_locked_down = 0, lockdown_reason = '', token_epoch = ?, last_unlock_epoch = ?, updated_at = ? WHERE room_id = ?",
          nextEpoch,
          nextEpoch,
          auth.now,
          auth.roomId,
        );
        return { newEpoch: nextEpoch, unlockId };
      });

      // Restore eligible active & hibernated (PoP-verified) sockets back to their invitedRole and bump epoch after unlock
      this._rehydrateSessions();
      for (const [peerId, sess] of this._sessions.entries()) {
        if (!sess.isChallengeSolved) {
          continue;
        }
        sess.lockedDown = false;
        sess.epoch = txRes.newEpoch;
        sess.role = sess.invitedRole === 'viewer' ? 'viewer' : 'editor';
        this._persistSocketAttachment(peerId, sess);
      }

      const frame = await this._createUnlockFrame(auth.roomId, txRes.newEpoch, txRes.unlockId, auth.now);
      this._broadcastExcept(null, frame);

      return jsonResponse({ ok: true, unlock: frame, newEpoch: txRes.newEpoch }, 200);
    } catch (err) {
      const status = err.message === 'ROOM_NOT_FOUND' ? 404 : 409;
      return jsonResponse({ error: err.message }, status);
    }
  }

  _purgeAllSessions(closeCode = 1000, closeReason = 'Session purged') {
    this._rehydrateSessions();
    for (const [, session] of this._sessions.entries()) {
      if (session.authTimer !== null) {
        clearTimeout(session.authTimer);
        session.authTimer = null;
      }
      if (!session.isChallengeSolved && session.jti && session.socketId) {
        this.revokeToken(session.jti, session.socketId);
      }
      try {
        session.ws.close(closeCode, closeReason);
      } catch {
        // Ignore errors on closing
      }
    }
    this._sessions.clear();
  }

  _removePeer(peerId, ws, { closeSocket = true, closeCode = 1000, closeReason = 'Closed' } = {}) {
    const current = this._sessions.get(peerId);
    if (!current || current.ws !== ws) {
      return;
    }
    this._sessions.delete(peerId);
    if (current.authTimer !== null) {
      clearTimeout(current.authTimer);
      current.authTimer = null;
    }

    if (!current.isChallengeSolved && current.jti && current.socketId) {
      this.revokeToken(current.jti, current.socketId);
    }

    if (closeSocket) {
      try {
        ws.close(closeCode, closeReason);
      } catch {
        // Ignore
      }
    }

    if (current.isChallengeSolved) {
      this._broadcastExcept(peerId, {
        type: 'peer-left',
        peerId,
      });
    }
  }

  _sendJson(ws, payload) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore
    }
  }

  _broadcastExcept(excludePeerId, payload) {
    this._rehydrateSessions();
    const encoded = JSON.stringify(payload);
    for (const [peerId, session] of this._sessions.entries()) {
      if (peerId === excludePeerId || !session.isChallengeSolved) {
        continue;
      }
      try {
        session.ws.send(encoded);
      } catch {
        // Socket cleanup will happen on error
      }
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';

    if (url.pathname === '/health') {
      return jsonResponse({ ok: true, service: 'nym-board-signaling' }, 200);
    }

    if (url.pathname === '/api/auth/pubkey') {
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            ...WORKER_SECURITY_HEADERS,
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
            'Access-Control-Max-Age': '86400',
          },
        });
      }
      if (env?.ED25519_PUBLIC_KEY) {
        return jsonResponse(
          {
            ok: true,
            algorithm: 'Ed25519',
            keySource: 'env',
            serverPublicKey: env.ED25519_PUBLIC_KEY,
          },
          200,
          { 'Access-Control-Allow-Origin': '*' },
        );
      }
      if (env?.ED25519_PRIVATE_KEY) {
        try {
          const priv = await importEd25519PrivateKeyPkcs8(env.ED25519_PRIVATE_KEY);
          const derived = await deriveEd25519PublicKeySpkiFromPrivateKey(priv);
          return jsonResponse(
            {
              ok: true,
              algorithm: 'Ed25519',
              keySource: 'env',
              serverPublicKey: derived,
            },
            200,
            { 'Access-Control-Allow-Origin': '*' },
          );
        } catch {
          // Fall through to DO stub
        }
      }
      if (env?.SIGNALING_ROOM) {
        const roomParam = url.searchParams.get('room') || 'default-room';
        const keyRoom = isValidRoomId(roomParam) ? roomParam.toLowerCase() : 'default-room';
        const stub = env.SIGNALING_ROOM.get(env.SIGNALING_ROOM.idFromName(keyRoom));
        return stub.fetch(request);
      }
      return jsonResponse(
        { ok: true, algorithm: 'Ed25519', keySource: 'unconfigured', serverPublicKey: '' },
        200,
        { 'Access-Control-Allow-Origin': '*' },
      );
    }

    const isAiRoute = url.pathname === '/api/generate-diagram';
    const isTurnRoute = url.pathname === '/turn-credentials';
    const isRoomApi = url.pathname === '/api/rooms' || url.pathname.startsWith('/api/rooms/');
    const isWsRoute = url.pathname.startsWith('/ws');
    if (!isWsRoute && !isRoomApi && !isAiRoute && !isTurnRoute) {
      return textSecurityResponse('Not found.', 404);
    }

    const allowedOriginsEnv = env?.ALLOWED_ORIGINS ?? ALLOWED_ORIGINS;
    if (!isOriginAllowed(origin, allowedOriginsEnv)) {
      return textSecurityResponse('Origin not allowed.', 403);
    }

    const corsHeaders =
      isRoomApi || isAiRoute || isTurnRoute
        ? buildExactOriginCorsHeaders(origin, allowedOriginsEnv)
        : {};
    if ((isRoomApi || isAiRoute || isTurnRoute) && request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...WORKER_SECURITY_HEADERS,
          ...corsHeaders,
        },
      });
    }

    const clientRateKey = getClientRateKey(request);
    if (isTurnRoute) {
      if (!edgeTurnLimiter.allow(clientRateKey)) {
        return withCorsHeaders(
          jsonResponse(
            { error: 'TURN credential rate limit exceeded. Please try again shortly.' },
            429,
            { 'Retry-After': String(Math.ceil(TURN_RATE_LIMIT_WINDOW_MS / 1000)) },
          ),
          corsHeaders,
        );
      }
      return handleTurnCredentials(request, env, corsHeaders);
    }
    if (isAiRoute) {
      if (!edgeAiLimiter.allow(clientRateKey)) {
        return withCorsHeaders(
          jsonResponse(
            { error: 'AI generation rate limit reached. Please wait a minute and try again.' },
            429,
            { 'Retry-After': String(Math.ceil(AI_RATE_LIMIT_WINDOW_MS / 1000)) },
          ),
          corsHeaders,
        );
      }
      return handleGenerateDiagram(request, env, corsHeaders);
    }
    if (isWsRoute && !edgeWsConnectLimiter.allow(clientRateKey)) {
      return textSecurityResponse('Too many WebSocket connection attempts.', 429, {
        'Retry-After': String(Math.ceil(WS_CONNECT_RATE_LIMIT_WINDOW_MS / 1000)),
      });
    }
    if (isRoomApi && request.method === 'POST') {
      const limiter = url.pathname === '/api/rooms' ? edgeRoomCreateLimiter : edgeApiLimiter;
      const retrySec = Math.ceil(
        (url.pathname === '/api/rooms' ? ROOM_CREATE_RATE_LIMIT_WINDOW_MS : API_RATE_LIMIT_WINDOW_MS) / 1000,
      );
      if (!limiter.allow(clientRateKey)) {
        return withCorsHeaders(
          jsonResponse({ error: 'Rate limit exceeded. Please try again shortly.' }, 429, {
            'Retry-After': String(retrySec),
          }),
          corsHeaders,
        );
      }
    }

    const pathParts = url.pathname.split('/').filter(Boolean);
    const roomIdFromPath = pathParts[0] === 'api' && pathParts[1] === 'rooms' && pathParts[2]
      ? safeDecodeURIComponent(pathParts[2])
      : '';
    let roomId = url.searchParams.get('room') || roomIdFromPath;

    if (!roomId && request.method === 'POST' && url.pathname === '/api/rooms') {
      try {
        const cloned = request.clone();
        const body = await cloned.json();
        roomId = body?.roomId || '';
      } catch {
        roomId = '';
      }
    }

    if (!isValidRoomId(roomId)) {
      return withCorsHeaders(textSecurityResponse('Invalid room ID.', 400), corsHeaders);
    }

    if (!env?.SIGNALING_ROOM) {
      return withCorsHeaders(
        textSecurityResponse('Durable Object binding SIGNALING_ROOM is not configured.', 500),
        corsHeaders,
      );
    }

    const stubId = env.SIGNALING_ROOM.idFromName(roomId.trim().toLowerCase());
    const stub = env.SIGNALING_ROOM.get(stubId);
    const stubResponse = await stub.fetch(request);
    return isRoomApi ? withCorsHeaders(stubResponse, corsHeaders) : stubResponse;
  },
};
