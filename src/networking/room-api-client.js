/**
 * NYM Board — Host & Room Management API Client
 * Calls Cloudflare Worker /api/rooms/* endpoints using RFC 8785 JCS
 * ECDSA P-256 signed envelopes generated from non-extractable IndexedDB keys.
 */

import {
  canonicalJson,
  sha256Hex,
  signEcdsaCanonicalEnvelope,
  exportPublicKeySpki,
  isValidEcdsaPublicKeySpki,
  isValidAesKeyBase64Url,
} from '../utils/crypto.js';
import { getSignalingHttpUrl } from './signaling-config.js';
import { isValidRoomId } from '../utils/validation.js';

function randomRequestId(prefix = 'req') {
  const bytes = new Uint8Array(12);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${Date.now().toString(36)}_${hex}`;
}

export function formatKeyFingerprint(spki = '') {
  const clean = String(spki || '').trim();
  if (clean.length < 16) {
    return 'None';
  }
  return `${clean.slice(0, 8)}…${clean.slice(-8)}`;
}

export async function sha256ShortFingerprint(spki = '') {
  const clean = String(spki || '').trim();
  if (!clean) {
    return 'None';
  }
  const hex = await sha256Hex(clean);
  return `${hex.slice(0, 6)}:${hex.slice(6, 12)}`.toUpperCase();
}

export function buildSignedInviteLink({
  origin,
  pathname,
  roomId,
  role = 'editor',
  inviteToken = '',
  epoch = null,
  e2eeKey = '',
}) {
  const parts = [`room=${encodeURIComponent(roomId)}`];
  if (role === 'viewer') {
    parts.push('role=viewer');
  }
  if (inviteToken) {
    parts.push(`invite=${encodeURIComponent(inviteToken)}`);
  }
  if (Number.isSafeInteger(epoch) && epoch >= 1) {
    parts.push(`epoch=${encodeURIComponent(String(epoch))}`);
  }
  if (e2eeKey && isValidAesKeyBase64Url(e2eeKey)) {
    parts.push(`k=${encodeURIComponent(e2eeKey)}`);
  }
  return `${origin}${pathname}#${parts.join('&')}`;
}

export function parseInviteInput(rawInput) {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) {
    return { valid: false, reason: 'Enter a room ID, invite link, or signed invite token.' };
  }

  let hashString = '';
  if (trimmed.includes('#')) {
    hashString = trimmed.split('#')[1] || '';
  } else if (trimmed.includes('room=') || trimmed.includes('invite=')) {
    hashString = trimmed.replace(/^\?/, '');
  }

  if (hashString) {
    const params = new URLSearchParams(hashString);
    const roomId = (params.get('room') || '').trim().toLowerCase();
    if (!isValidRoomId(roomId)) {
      return { valid: false, reason: 'Invite link contains an invalid room ID.' };
    }
    const role = String(params.get('role') || '').toLowerCase() === 'viewer' ? 'viewer' : 'editor';
    const rawInvite = params.get('invite') || '';
    const invite = rawInvite && /^[a-zA-Z0-9_-]{16,8192}$/.test(rawInvite) ? rawInvite : null;
    const rawEpoch = params.get('epoch');
    const parsedEpoch = rawEpoch !== null && /^\d+$/.test(rawEpoch) ? Number(rawEpoch) : null;
    const rawKey = params.get('k') || '';
    const e2eeKey = rawKey && isValidAesKeyBase64Url(rawKey) ? rawKey : null;
    const securityParams = { role };
    if (invite) securityParams.invite = invite;
    if (parsedEpoch !== null && parsedEpoch >= 1) securityParams.epoch = parsedEpoch;
    return { valid: true, roomId, role, e2eeKey, securityParams };
  }

  const normalizedRoom = trimmed.toLowerCase();
  if (!isValidRoomId(normalizedRoom)) {
    return {
      valid: false,
      reason: 'Enter a valid room ID (4–48 characters) or paste a full invite link.',
    };
  }
  return { valid: true, roomId: normalizedRoom, role: 'editor', securityParams: { role: 'editor' } };
}

async function postJson(url, body, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('Fetch API is unavailable in this environment.');
  }
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    throw new Error(data?.error || `Request failed (HTTP ${response.status}).`);
  }
  return data;
}

async function createSignedEnvelope({
  hostPrivateKey,
  roomId,
  action,
  epoch,
  actionParams = {},
  serverTimeOffsetSec = 0,
}) {
  const requestId = randomRequestId('req');
  const timestamp = Math.floor(Date.now() / 1000) + serverTimeOffsetSec;
  const payloadHash = await sha256Hex(canonicalJson(actionParams));
  const envelope = {
    requestId,
    roomId: roomId.trim().toLowerCase(),
    action,
    epoch,
    timestamp,
    payloadHash,
  };
  const hostSignature = await signEcdsaCanonicalEnvelope(hostPrivateKey, envelope);
  return { ...envelope, actionParams, hostSignature };
}

export class RoomApiClient {
  constructor({ signalingUrl = '', fetchImpl = globalThis.fetch } = {}) {
    this._signalingUrl = signalingUrl;
    this._fetch = fetchImpl;
  }

  setSignalingUrl(url) {
    this._signalingUrl = url || '';
  }

  getHttpBaseUrl() {
    return getSignalingHttpUrl(this._signalingUrl);
  }

  _requireBaseUrl() {
    const base = this.getHttpBaseUrl();
    if (!base) {
      throw new Error('Signaling server URL is not configured.');
    }
    return base;
  }

  async fetchServerPublicKey(roomId = '') {
    const base = this._requireBaseUrl();
    const query = roomId && isValidRoomId(roomId) ? `?room=${encodeURIComponent(roomId)}` : '';
    const response = await this._fetch(`${base}/api/auth/pubkey${query}`);
    if (!response.ok) {
      throw new Error(`Failed to fetch server public key (HTTP ${response.status}).`);
    }
    return response.json();
  }

  async registerRoom({ roomId, title = 'Untitled Board', hostKeypair }) {
    const base = this._requireBaseUrl();
    const hostPublicKey = await exportPublicKeySpki(hostKeypair.publicKey);
    const data = await postJson(
      `${base}/api/rooms`,
      {
        roomId: roomId.trim().toLowerCase(),
        title,
        hostPublicKey,
      },
      this._fetch,
    );
    return { ...data, hostPublicKey };
  }

  async issueInvite({
    roomId,
    hostKeypair,
    epoch = 1,
    role = 'editor',
    ttlSeconds = 3600,
    serverTimeOffsetSec = 0,
  }) {
    const base = this._requireBaseUrl();
    const safeRole = role === 'viewer' ? 'viewer' : 'editor';
    const safeTtl = Math.max(60, Math.min(86400, Math.floor(Number(ttlSeconds) || 3600)));
    const payload = await createSignedEnvelope({
      hostPrivateKey: hostKeypair.privateKey,
      roomId,
      action: 'issue_invite',
      epoch,
      actionParams: {
        role: safeRole,
        ttlSeconds: safeTtl,
      },
      serverTimeOffsetSec,
    });
    return postJson(`${base}/api/rooms/${encodeURIComponent(roomId.toLowerCase())}/invites`, payload, this._fetch);
  }

  async revokeEpoch({ roomId, hostKeypair, epoch, serverTimeOffsetSec = 0 }) {
    const base = this._requireBaseUrl();
    const payload = await createSignedEnvelope({
      hostPrivateKey: hostKeypair.privateKey,
      roomId,
      action: 'revoke_epoch',
      epoch,
      actionParams: {},
      serverTimeOffsetSec,
    });
    return postJson(`${base}/api/rooms/${encodeURIComponent(roomId.toLowerCase())}/actions`, payload, this._fetch);
  }

  async triggerLockdown({ roomId, hostKeypair, epoch, reason = 'host_lockdown', serverTimeOffsetSec = 0 }) {
    const base = this._requireBaseUrl();
    const payload = await createSignedEnvelope({
      hostPrivateKey: hostKeypair.privateKey,
      roomId,
      action: 'lockdown',
      epoch,
      actionParams: { reason },
      serverTimeOffsetSec,
    });
    return postJson(`${base}/api/rooms/${encodeURIComponent(roomId.toLowerCase())}/lockdown`, payload, this._fetch);
  }

  async triggerUnlock({ roomId, hostKeypair, epoch, serverTimeOffsetSec = 0 }) {
    const base = this._requireBaseUrl();
    const payload = await createSignedEnvelope({
      hostPrivateKey: hostKeypair.privateKey,
      roomId,
      action: 'unlock',
      epoch,
      actionParams: {},
      serverTimeOffsetSec,
    });
    return postJson(`${base}/api/rooms/${encodeURIComponent(roomId.toLowerCase())}/unlock`, payload, this._fetch);
  }

  async transferOwnership({
    roomId,
    hostKeypair,
    epoch,
    targetHostPublicKey,
    serverTimeOffsetSec = 0,
  }) {
    const base = this._requireBaseUrl();
    const cleanTarget = String(targetHostPublicKey || '').trim();
    const valid = await isValidEcdsaPublicKeySpki(cleanTarget);
    if (!valid) {
      throw new Error('Target host public key must be a valid ECDSA P-256 SPKI key.');
    }
    const normalizedRoom = roomId.trim().toLowerCase();
    const transferEnvelope = {
      requestId: randomRequestId('xfer'),
      action: 'transfer_ownership',
      roomId: normalizedRoom,
      targetHostPublicKey: cleanTarget,
      epoch,
      timestamp: Math.floor(Date.now() / 1000) + serverTimeOffsetSec,
    };
    const currentHostSignature = await signEcdsaCanonicalEnvelope(hostKeypair.privateKey, transferEnvelope);
    return postJson(
      `${base}/api/rooms/${encodeURIComponent(normalizedRoom)}/transfer`,
      {
        roomId: normalizedRoom,
        targetHostPublicKey: cleanTarget,
        transferEnvelope,
        currentHostSignature,
      },
      this._fetch,
    );
  }

  /**
   * Sends ONLY the user's text prompt to the optional Cloudflare Workers AI endpoint.
   * Zero board objects, room IDs, or E2EE encryption keys ever leave the browser.
   */
  async generateDiagram({ prompt }) {
    const base = this._requireBaseUrl();
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) {
      throw new Error('Describe the diagram you want to generate.');
    }
    return postJson(`${base}/api/generate-diagram`, { prompt: cleanPrompt }, this._fetch);
  }
}
