/**
 * NYM Board — Phase 1A Client Peer & Room Security Manager
 * Implements:
 * - Ed25519 SessionTicket verification
 * - Ephemeral ECDSA P-256 session keys & Proof-of-Possession challenge-response
 * - Mutual Peer Authentication state machine
 * - Authoritative peer role tracking (Viewer / Editor)
 * - Server-signed SYSTEM_LOCKDOWN verification + browser-restart persistence + safe Unlock
 * - Non-extractable Host Keypair storage in IndexedDB & RFC 8785 JCS Host Action signing
 */

import {
  canonicalJson,
  sha256Hex,
  bytesToBase64Url,
  utf8ToBytes,
  generateHostKeypair,
  generateSessionKeypair,
  exportPublicKeySpki,
  signEcdsaCanonicalEnvelope,
  verifyEcdsaCanonicalEnvelope,
  verifyEd25519Canonical,
  timingSafeEqualStrings,
} from '../utils/crypto.js';

import { IndexedDBService } from '../storage/indexeddb-service.js';
import { STORAGE_CONFIG } from '../storage/storage-constants.js';

export const LOCKDOWN_STORAGE_PREFIX = 'nym-board:lockdown:';
export const UNLOCK_REPLAY_STORAGE_PREFIX = 'nym-board:unlock-replay:';
export const SERVER_KEY_PIN_PREFIX = 'nym-board:server-pubkey-pin:';
export const HOST_KEY_DB_NAME = 'nym-board-keystore';
export const HOST_KEY_STORE_NAME = 'host_keys';
const MAX_PERSISTED_UNLOCK_RECORDS = 100;

function getCryptoAvailable() {
  return Boolean(typeof globalThis !== 'undefined' && globalThis.crypto?.subtle);
}

function randomHex(byteCount = 16) {
  const bytes = new Uint8Array(byteCount);
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < byteCount; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Stores and retrieves non-extractable Host ECDSA CryptoKeyPairs in IndexedDB.
 * Falls back to in-memory storage in environments without IndexedDB.
 */
export class HostKeyStore {
  constructor(indexedDBImpl = globalThis.indexedDB) {
    this._idb = indexedDBImpl;
    this._memory = new Map();
  }

  async getOrCreateHostKeypair(roomId) {
    const existing = await this.getHostKeypair(roomId);
    if (existing) {
      return existing;
    }
    if (!getCryptoAvailable()) {
      return null;
    }
    // extractable: false ensures XSS scripts cannot export raw private key bytes
    const keypair = await generateHostKeypair(false);
    await this.saveHostKeypair(roomId, keypair);
    return keypair;
  }

  async getHostKeypair(roomId) {
    const key = roomId.toLowerCase();
    if (this._memory.has(key)) {
      return this._memory.get(key);
    }
    if (!this._idb) {
      return null;
    }
    return new Promise((resolve) => {
      try {
        const req = this._idb.open(HOST_KEY_DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(HOST_KEY_STORE_NAME)) {
            db.createObjectStore(HOST_KEY_STORE_NAME, { keyPath: 'roomId' });
          }
        };
        req.onblocked = () => resolve(null);
        req.onsuccess = () => {
          const db = req.result;
          const closeDb = () => {
            try {
              db.close?.();
            } catch {
              // Ignore close errors
            }
          };
          db.onversionchange = closeDb;
          try {
            const tx = db.transaction(HOST_KEY_STORE_NAME, 'readonly');
            const store = tx.objectStore(HOST_KEY_STORE_NAME);
            const getReq = store.get(key);
            tx.oncomplete = closeDb;
            tx.onabort = closeDb;
            tx.onerror = closeDb;
            getReq.onsuccess = () => {
              const record = getReq.result;
              resolve(record ? record.keypair : null);
            };
            getReq.onerror = () => resolve(null);
          } catch {
            closeDb();
            resolve(null);
          }
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async saveHostKeypair(roomId, keypair) {
    const key = roomId.toLowerCase();
    this._memory.set(key, keypair);
    if (!this._idb) {
      return false;
    }
    return new Promise((resolve, reject) => {
      try {
        const req = this._idb.open(HOST_KEY_DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(HOST_KEY_STORE_NAME)) {
            db.createObjectStore(HOST_KEY_STORE_NAME, { keyPath: 'roomId' });
          }
        };
        req.onblocked = () => reject(new Error('Host keystore upgrade blocked by another tab.'));
        req.onsuccess = () => {
          const db = req.result;
          const closeDb = () => {
            try {
              db.close?.();
            } catch {
              // Ignore close errors
            }
          };
          db.onversionchange = closeDb;
          try {
            const tx = db.transaction(HOST_KEY_STORE_NAME, 'readwrite');
            const store = tx.objectStore(HOST_KEY_STORE_NAME);
            store.put({ roomId: key, keypair, savedAt: Date.now() });
            tx.oncomplete = () => {
              closeDb();
              resolve(true);
            };
            tx.onerror = () => {
              closeDb();
              reject(tx.error || new Error('Failed to persist host keypair.'));
            };
            tx.onabort = () => {
              closeDb();
              reject(tx.error || new Error('Host keypair transaction aborted.'));
            };
          } catch (err) {
            closeDb();
            reject(err);
          }
        };
        req.onerror = () => reject(req.error || new Error('Failed to open host keystore.'));
      } catch (err) {
        reject(err);
      }
    });
  }

  async deleteHostKeypair(roomId) {
    const key = String(roomId || '').toLowerCase();
    if (!key) {
      return false;
    }
    this._memory.delete(key);
    if (!this._idb) {
      return true;
    }
    return new Promise((resolve) => {
      try {
        const req = this._idb.open(HOST_KEY_DB_NAME, 1);
        req.onblocked = () => resolve(false);
        req.onsuccess = () => {
          const db = req.result;
          const closeDb = () => {
            try {
              db.close?.();
            } catch {
              // Ignore close errors
            }
          };
          db.onversionchange = closeDb;
          if (!db.objectStoreNames.contains(HOST_KEY_STORE_NAME)) {
            closeDb();
            resolve(true);
            return;
          }
          try {
            const tx = db.transaction(HOST_KEY_STORE_NAME, 'readwrite');
            tx.objectStore(HOST_KEY_STORE_NAME).delete(key);
            tx.oncomplete = () => {
              closeDb();
              resolve(true);
            };
            tx.onerror = () => {
              closeDb();
              resolve(false);
            };
            tx.onabort = () => {
              closeDb();
              resolve(false);
            };
          } catch {
            closeDb();
            resolve(false);
          }
        };
        req.onerror = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  }
}

/**
 * Manages runtime session tickets, mutual P2P Proof-of-Possession,
 * authoritative peer roles, and verified SYSTEM_LOCKDOWN state.
 */
export class PeerSecurityManager {
  constructor({
    roomId,
    peerId,
    storage = globalThis.localStorage,
    indexedDB = globalThis.indexedDB,
    dbService = null,
    pinnedServerPublicKey = '',
    serverPinScope = '',
  } = {}) {
    this.roomId = roomId;
    this.peerId = peerId;
    this._storage = storage;
    this._dbService = dbService || new IndexedDBService({ indexedDB });
    this._explicitPinKey = typeof pinnedServerPublicKey === 'string' ? pinnedServerPublicKey.trim() : '';
    this._serverPinScope = typeof serverPinScope === 'string' ? serverPinScope.trim().toLowerCase() : '';

    this._sessionKeypair = null;
    this._sessionPubkeySpki = '';
    this._serverPublicKey = this._explicitPinKey || '';
    this._serverKeyPinSource = this._explicitPinKey ? 'config' : 'none';
    this._localTicket = null;
    this._localTicketSig = '';
    this._localRole = 'editor';
    this._currentEpoch = 1;
    this._serverTimeOffsetSec = 0;

    // remotePeerId -> { role, verified, ticket, clientNonce, challengeNonce, awaitingProof }
    this._peerAuth = new Map();
    this._seenLockdownIds = new Set();
    this._seenUnlockIds = new Set();
    this._unlockHistory = new Map();
    this._latestUnlockTimestamp = 0;
    this._replayCorrupted = false;
    this._serverEpochSynced = false;
    this._hydratedRoomKey = null;
    this._lockdownState = this._loadPersistedLockdown();
    this._loadSyncUnlockReplayState();
    this._loadPinnedServerKey();
  }

  async initSessionIdentity() {
    await this.hydrateReplayState();
    if (this._sessionKeypair) {
      return this._sessionPubkeySpki;
    }
    if (!getCryptoAvailable()) {
      return '';
    }
    this._sessionKeypair = await generateSessionKeypair();
    this._sessionPubkeySpki = await exportPublicKeySpki(this._sessionKeypair.publicKey);
    return this._sessionPubkeySpki;
  }

  getSessionPublicKey() {
    return this._sessionPubkeySpki;
  }

  getLocalRole() {
    return this._localRole;
  }

  setLocalRole(role) {
    this._localRole = role === 'viewer' ? 'viewer' : 'editor';
  }

  getCurrentEpoch() {
    return this._currentEpoch;
  }

  isLockedDown() {
    return Boolean(this._lockdownState?.active);
  }

  getLockdownInfo() {
    return this._lockdownState;
  }

  switchRoom(roomId, role = null) {
    this.roomId = roomId;
    if (role !== null) {
      this.setLocalRole(role);
    }
    this._localTicket = null;
    this._localTicketSig = '';
    this._peerAuth.clear();
    this._seenLockdownIds.clear();
    this._seenUnlockIds.clear();
    this._unlockHistory.clear();
    this._currentEpoch = 1;
    this._latestUnlockTimestamp = 0;
    this._replayCorrupted = false;
    this._serverEpochSynced = false;
    this._hydratedRoomKey = null;
    this._lockdownState = this._loadPersistedLockdown();
    this._loadSyncUnlockReplayState();
    this._loadPinnedServerKey();
  }

  _getServerPinStorageKey() {
    const scope = this._serverPinScope || this._getNormalizedRoomId() || 'default';
    return `${SERVER_KEY_PIN_PREFIX}${scope}`;
  }

  _loadPinnedServerKey() {
    if (this._explicitPinKey) {
      this._serverPublicKey = this._explicitPinKey;
      this._serverKeyPinSource = 'config';
      return;
    }
    try {
      if (!this._storage || typeof this._storage.getItem !== 'function') {
        return;
      }
      const stored = this._storage.getItem(this._getServerPinStorageKey());
      if (typeof stored === 'string' && stored.trim().length >= 32) {
        this._serverPublicKey = stored.trim();
        this._serverKeyPinSource = 'tofu';
      } else {
        this._serverPublicKey = '';
        this._serverKeyPinSource = 'none';
      }
    } catch {
      this._serverPublicKey = '';
      this._serverKeyPinSource = 'none';
    }
  }

  _savePinnedServerKey(pubkey) {
    if (this._explicitPinKey) {
      return;
    }
    try {
      if (this._storage && typeof this._storage.setItem === 'function') {
        this._storage.setItem(this._getServerPinStorageKey(), pubkey);
      }
    } catch {
      // Non-fatal in private browser modes; key remains pinned in-memory for this session.
    }
    this._serverPublicKey = pubkey;
    this._serverKeyPinSource = 'tofu';
  }

  setServerPinScope(scope) {
    this._serverPinScope = typeof scope === 'string' ? scope.trim().toLowerCase() : '';
    this._loadPinnedServerKey();
  }

  getServerKeyStatus() {
    return {
      serverPublicKey: this._serverPublicKey || '',
      pinned: Boolean(this._serverPublicKey),
      source: this._serverKeyPinSource,
    };
  }

  resetPinnedServerKey() {
    if (this._explicitPinKey) {
      return false;
    }
    try {
      if (this._storage && typeof this._storage.removeItem === 'function') {
        this._storage.removeItem(this._getServerPinStorageKey());
      }
    } catch {
      // Ignore storage removal errors
    }
    this._serverPublicKey = '';
    this._serverKeyPinSource = 'none';
    return true;
  }

  verifyAndPinServerPublicKey(serverPublicKey) {
    const incoming = typeof serverPublicKey === 'string' ? serverPublicKey.trim() : '';
    if (!incoming) {
      return {
        valid: false,
        reason: 'Empty server public key.',
        ...this.getServerKeyStatus(),
      };
    }
    if (this._serverPublicKey) {
      if (!timingSafeEqualStrings(this._serverPublicKey, incoming)) {
        return {
          valid: false,
          keyMismatch: true,
          incomingServerPublicKey: incoming,
          canOverridePin: this._serverKeyPinSource !== 'config',
          reason:
            this._serverKeyPinSource === 'config'
              ? 'Server public key does not match configured pin.'
              : 'Server public key changed since last verified session (pin mismatch).',
          ...this.getServerKeyStatus(),
        };
      }
      return {
        valid: true,
        ...this.getServerKeyStatus(),
      };
    }
    this._savePinnedServerKey(incoming);
    return {
      valid: true,
      ...this.getServerKeyStatus(),
    };
  }

  /**
   * Explicitly replaces a TOFU-pinned server key after user confirmation.
   * Refuses to override an explicit configuration pin.
   */
  trustNewServerPublicKey(serverPublicKey) {
    if (this._explicitPinKey || this._serverKeyPinSource === 'config') {
      return {
        valid: false,
        canOverridePin: false,
        reason: 'Configured server public key pin cannot be overridden.',
        ...this.getServerKeyStatus(),
      };
    }
    const incoming = typeof serverPublicKey === 'string' ? serverPublicKey.trim() : '';
    if (!incoming) {
      return {
        valid: false,
        canOverridePin: true,
        reason: 'No pending server public key available to trust.',
        ...this.getServerKeyStatus(),
      };
    }
    this.resetPinnedServerKey();
    return this.verifyAndPinServerPublicKey(incoming);
  }

  getSessionTicketEnvelope() {
    if (!this._localTicket || !this._localTicketSig) {
      return '';
    }
    const t = this._localTicket;
    const normalizedRoom = this._getNormalizedRoomId();
    const estimatedNow = Math.floor(Date.now() / 1000) + this._serverTimeOffsetSec;
    if (
      t.aud !== 'nym-board-client' ||
      t.peerId !== this.peerId ||
      (normalizedRoom && String(t.roomId || '').toLowerCase() !== normalizedRoom) ||
      !this._sessionPubkeySpki ||
      !timingSafeEqualStrings(String(t.peerPublicKey || '').trim(), this._sessionPubkeySpki.trim()) ||
      t.epoch !== this._currentEpoch ||
      !Number.isFinite(t.exp) ||
      t.exp <= estimatedNow + 5
    ) {
      return '';
    }
    return bytesToBase64Url(
      utf8ToBytes(
        JSON.stringify({
          ticket: t,
          serverSignature: this._localTicketSig,
        }),
      ),
    );
  }

  async createHostSignedInvite(hostKeypair, { role = 'editor', ttlSeconds = 3600, epoch = null } = {}) {
    if (!hostKeypair?.privateKey || !hostKeypair?.publicKey) {
      throw new Error('Valid host ECDSA keypair is required.');
    }
    const normalizedRoom = this._getNormalizedRoomId();
    if (!normalizedRoom) {
      throw new Error('Cannot create host invite without a room ID.');
    }
    const hostPublicKey = await exportPublicKeySpki(hostKeypair.publicKey);
    const now = Math.floor(Date.now() / 1000) + this._serverTimeOffsetSec;
    const safeRole = role === 'viewer' ? 'viewer' : 'editor';
    const safeTtl = Math.max(60, Math.min(86400, Math.floor(Number(ttlSeconds) || 3600)));
    const safeEpoch = Number.isSafeInteger(epoch) && epoch >= 1 ? epoch : this._currentEpoch;
    const invite = {
      iss: 'https://nym-board-signaling.nym-tech.workers.dev',
      aud: 'nym-board-invite',
      roomId: normalizedRoom,
      hostPublicKey,
      jti: `jti_${randomHex(12)}`,
      role: safeRole,
      epoch: safeEpoch,
      iat: now,
      exp: now + safeTtl,
    };
    const hostSignature = await signEcdsaCanonicalEnvelope(hostKeypair.privateKey, invite);
    const inviteToken = bytesToBase64Url(
      utf8ToBytes(JSON.stringify({ invite, hostSignature })),
    );
    return { invite, hostSignature, inviteToken };
  }

  _loadPersistedLockdown() {
    try {
      if (!this._storage || !this.roomId) {
        return null;
      }
      const raw = this._storage.getItem(`${LOCKDOWN_STORAGE_PREFIX}${this.roomId.toLowerCase()}`);
      if (!raw) {
        return null;
      }
      const parsed = JSON.parse(raw);
      if (parsed && parsed.active) {
        if (parsed.lockdownId) {
          this._seenLockdownIds.add(parsed.lockdownId);
        }
        return parsed;
      }
    } catch {
      // Ignore storage read errors
    }
    return null;
  }

  _getNormalizedRoomId() {
    return typeof this.roomId === 'string' ? this.roomId.trim().toLowerCase() : '';
  }

  _getUnlockSyncKey() {
    const normalized = this._getNormalizedRoomId();
    return normalized ? `${UNLOCK_REPLAY_STORAGE_PREFIX}${normalized}` : '';
  }

  _getUnlockMetaKey() {
    const normalized = this._getNormalizedRoomId();
    return normalized ? `security:unlock-replay:${normalized}` : '';
  }

  _parseUnlockReplayRecord(rawValue) {
    const expectedRoom = this._getNormalizedRoomId();
    if (!expectedRoom || rawValue === null || rawValue === undefined || rawValue === '') {
      return { valid: true, record: null };
    }
    let parsed = rawValue;
    if (typeof rawValue === 'string') {
      try {
        parsed = JSON.parse(rawValue);
      } catch {
        return { valid: false, corrupted: true };
      }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { valid: false, corrupted: true };
    }
    if (typeof parsed.roomId !== 'string' || parsed.roomId.trim().toLowerCase() !== expectedRoom) {
      return { valid: false, corrupted: true };
    }
    if (!Number.isSafeInteger(parsed.epoch) || parsed.epoch < 1) {
      return { valid: false, corrupted: true };
    }
    if (!Array.isArray(parsed.entries)) {
      return { valid: false, corrupted: true };
    }

    const validEntries = [];
    for (const entry of parsed.entries) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        typeof entry.unlockId !== 'string' ||
        entry.unlockId.length < 4 ||
        entry.unlockId.length > 128 ||
        typeof entry.roomId !== 'string' ||
        entry.roomId.trim().toLowerCase() !== expectedRoom ||
        !Number.isSafeInteger(entry.epoch) ||
        entry.epoch < 1 ||
        !Number.isSafeInteger(entry.timestamp) ||
        entry.timestamp <= 0
      ) {
        return { valid: false, corrupted: true };
      }
      validEntries.push({
        unlockId: entry.unlockId,
        roomId: expectedRoom,
        epoch: entry.epoch,
        timestamp: entry.timestamp,
      });
    }

    const latestTimestamp = Number.isSafeInteger(parsed.latestTimestamp) && parsed.latestTimestamp >= 0
      ? parsed.latestTimestamp
      : validEntries.reduce((max, item) => Math.max(max, item.timestamp), 0);

    return {
      valid: true,
      record: {
        roomId: expectedRoom,
        epoch: parsed.epoch,
        latestTimestamp,
        entries: validEntries,
      },
    };
  }

  _mergeUnlockReplayRecord(record) {
    if (!record) {
      return;
    }
    if (Number.isSafeInteger(record.epoch)) {
      this._currentEpoch = Math.max(this._currentEpoch, record.epoch);
    }
    if (Number.isSafeInteger(record.latestTimestamp)) {
      this._latestUnlockTimestamp = Math.max(this._latestUnlockTimestamp, record.latestTimestamp);
    }
    for (const entry of record.entries || []) {
      this._seenUnlockIds.add(entry.unlockId);
      this._unlockHistory.set(entry.unlockId, entry);
      this._currentEpoch = Math.max(this._currentEpoch, entry.epoch);
      this._latestUnlockTimestamp = Math.max(this._latestUnlockTimestamp, entry.timestamp);
    }
  }

  _loadSyncUnlockReplayState() {
    const syncKey = this._getUnlockSyncKey();
    if (!syncKey || !this._storage || typeof this._storage.getItem !== 'function') {
      return;
    }
    try {
      const raw = this._storage.getItem(syncKey);
      const parsed = this._parseUnlockReplayRecord(raw);
      if (!parsed.valid) {
        this._replayCorrupted = true;
        return;
      }
      if (parsed.record) {
        this._mergeUnlockReplayRecord(parsed.record);
      }
    } catch {
      this._replayCorrupted = true;
    }
  }

  async hydrateReplayState() {
    const normalizedRoom = this._getNormalizedRoomId();
    if (!normalizedRoom) {
      return;
    }
    if (this._hydratedRoomKey !== normalizedRoom) {
      this._loadSyncUnlockReplayState();
      this._hydratedRoomKey = normalizedRoom;
    }
    if (!this._dbService?.isSupported()) {
      return;
    }
    try {
      const metaKey = this._getUnlockMetaKey();
      const rawRecord = await this._dbService.get(STORAGE_CONFIG.stores.meta, metaKey);
      const parsed = this._parseUnlockReplayRecord(rawRecord);
      if (!parsed.valid) {
        this._replayCorrupted = true;
        return;
      }
      if (parsed.record) {
        this._mergeUnlockReplayRecord(parsed.record);
      }
    } catch {
      this._replayCorrupted = true;
    }
  }

  _buildUnlockReplaySnapshot(extraEntry = null, nextEpoch = this._currentEpoch, nextTimestamp = this._latestUnlockTimestamp) {
    const normalizedRoom = this._getNormalizedRoomId();
    const map = new Map(this._unlockHistory);
    if (extraEntry) {
      map.set(extraEntry.unlockId, extraEntry);
    }
    const entries = Array.from(map.values())
      .sort((a, b) => (a.epoch !== b.epoch ? a.epoch - b.epoch : a.timestamp - b.timestamp))
      .slice(-MAX_PERSISTED_UNLOCK_RECORDS);
    return {
      key: this._getUnlockMetaKey(),
      roomId: normalizedRoom,
      epoch: nextEpoch,
      latestTimestamp: nextTimestamp,
      entries,
      updatedAt: Math.floor(Date.now() / 1000),
    };
  }

  async _persistUnlockReplayState(record) {
    const normalizedRoom = this._getNormalizedRoomId();
    if (!normalizedRoom) {
      return false;
    }
    const idbSupported = Boolean(this._dbService?.isSupported());
    const syncStorageAvailable = Boolean(this._storage && typeof this._storage.setItem === 'function');
    if (!idbSupported && !syncStorageAvailable) {
      return false;
    }

    if (idbSupported) {
      try {
        await this._dbService.put(STORAGE_CONFIG.stores.meta, record);
      } catch {
        return false;
      }
    }

    if (syncStorageAvailable) {
      try {
        this._storage.setItem(this._getUnlockSyncKey(), JSON.stringify(record));
      } catch {
        return false;
      }
    }

    return true;
  }

  _persistLockdown(state) {
    this._lockdownState = state;
    try {
      if (!this._storage || !this.roomId) {
        return;
      }
      const key = `${LOCKDOWN_STORAGE_PREFIX}${this.roomId.toLowerCase()}`;
      if (state && state.active) {
        this._storage.setItem(key, JSON.stringify(state));
      } else {
        this._storage.removeItem(key);
      }
    } catch {
      // Ignore storage write errors
    }
  }

  /**
   * Signs server auth-challenge with ephemeral session private key.
   */
  async signServerAuthChallenge(challengeNonce, sessionId) {
    if (!this._sessionKeypair?.privateKey) {
      return '';
    }
    const challengeStr = `NYM_CHALLENGE:${challengeNonce}:${sessionId || ''}`;
    return signEcdsaCanonicalEnvelope(this._sessionKeypair.privateKey, { challenge: challengeStr });
  }

  /**
   * Processes welcome payload from Signaling Server, verifies Ed25519 SessionTicket.
   */
  async processWelcomePayload(welcomeMsg) {
    if (!welcomeMsg) {
      return { valid: false, reason: 'Empty welcome payload.' };
    }
    await this.hydrateReplayState();

    if (typeof welcomeMsg.serverTime === 'number') {
      this._serverTimeOffsetSec = welcomeMsg.serverTime - Math.floor(Date.now() / 1000);
    }
    if (typeof welcomeMsg.serverPublicKey === 'string' && welcomeMsg.serverPublicKey.trim()) {
      const incomingKey = welcomeMsg.serverPublicKey.trim();
      if (this._serverPublicKey) {
        if (!timingSafeEqualStrings(this._serverPublicKey, incomingKey)) {
          return {
            valid: false,
            keyMismatch: true,
            incomingServerPublicKey: incomingKey,
            canOverridePin: this._serverKeyPinSource !== 'config',
            reason:
              this._serverKeyPinSource === 'config'
                ? 'Server public key does not match configured pin.'
                : 'Server public key changed since last verified session (pin mismatch).',
          };
        }
      } else {
        // TOFU fallback: pin the server Ed25519 key on first contact for this scope.
        this._savePinnedServerKey(incomingKey);
      }
    } else if (!this._serverPublicKey && welcomeMsg.sessionTicket) {
      return { valid: false, reason: 'Missing server public key for SessionTicket verification.' };
    }
    if (Number.isSafeInteger(welcomeMsg.epoch) && welcomeMsg.epoch >= 1) {
      this._currentEpoch = Math.max(this._currentEpoch, welcomeMsg.epoch);
      this._serverEpochSynced = true;
    }
    if (welcomeMsg.role) {
      this.setLocalRole(welcomeMsg.role);
    }

    if (welcomeMsg.sessionTicket) {
      if (!welcomeMsg.serverSignature || !this._serverPublicKey) {
        return { valid: false, reason: 'Missing server signature or server public key for SessionTicket.' };
      }
      const valid = await verifyEd25519Canonical(
        this._serverPublicKey,
        welcomeMsg.sessionTicket,
        welcomeMsg.serverSignature,
      );
      if (!valid) {
        return { valid: false, reason: 'Invalid server Ed25519 signature on SessionTicket.' };
      }
      const t = welcomeMsg.sessionTicket;
      const estimatedNow = Math.floor(Date.now() / 1000) + this._serverTimeOffsetSec;
      if (
        t.aud !== 'nym-board-client' ||
        t.peerId !== this.peerId ||
        typeof t.roomId !== 'string' ||
        (this.roomId && t.roomId.toLowerCase() !== this.roomId.toLowerCase()) ||
        (t.role !== 'editor' && t.role !== 'viewer') ||
        !Number.isFinite(t.exp) ||
        t.exp <= estimatedNow
      ) {
        return { valid: false, reason: 'Invalid SessionTicket claims.' };
      }
      this._localTicket = t;
      this._localTicketSig = welcomeMsg.serverSignature;
      this.setLocalRole(t.role);
      if (Number.isSafeInteger(t.epoch) && t.epoch >= 1) {
        this._currentEpoch = Math.max(this._currentEpoch, t.epoch);
        this._serverEpochSynced = true;
      }
    }

    if (Array.isArray(welcomeMsg.recentUnlocks)) {
      const normalizedRoom = this._getNormalizedRoomId();
      const entries = [];
      for (const item of welcomeMsg.recentUnlocks) {
        if (
          item &&
          typeof item === 'object' &&
          typeof item.unlockId === 'string' &&
          item.unlockId.length >= 4 &&
          typeof item.roomId === 'string' &&
          item.roomId.trim().toLowerCase() === normalizedRoom &&
          Number.isSafeInteger(item.epoch) &&
          item.epoch >= 1 &&
          Number.isSafeInteger(item.timestamp) &&
          item.timestamp > 0
        ) {
          entries.push({
            unlockId: item.unlockId,
            roomId: normalizedRoom,
            epoch: item.epoch,
            timestamp: item.timestamp,
          });
        }
      }
      if (entries.length > 0) {
        this._mergeUnlockReplayRecord({
          roomId: normalizedRoom,
          epoch: this._currentEpoch,
          latestTimestamp: this._latestUnlockTimestamp,
          entries,
        });
      }
      this._serverEpochSynced = true;
    }

    if (this._serverEpochSynced && this._getNormalizedRoomId()) {
      const snapshot = this._buildUnlockReplaySnapshot(null, this._currentEpoch, this._latestUnlockTimestamp);
      const saved = await this._persistUnlockReplayState(snapshot);
      if (saved) {
        this._replayCorrupted = false;
      }
    }

    if (welcomeMsg.peerRoles && typeof welcomeMsg.peerRoles === 'object') {
      for (const [remoteId, remoteRole] of Object.entries(welcomeMsg.peerRoles)) {
        if (remoteId && remoteId !== this.peerId) {
          this.setPeerRoleFromSignaling(remoteId, remoteRole);
        }
      }
    }

    if (welcomeMsg.lockdownFrame) {
      await this.verifyAndApplyLockdown(welcomeMsg.lockdownFrame);
    }

    return { valid: true, role: this._localRole, epoch: this._currentEpoch };
  }

  /**
   * Step 1 of Mutual Peer PoP: Creates AUTH_HELLO payload.
   */
  createAuthHelloPayload() {
    if (!this._localTicket || !this._localTicketSig) {
      return null;
    }
    const clientNonce = randomHex(16);
    return {
      ticket: this._localTicket,
      serverSignature: this._localTicketSig,
      clientNonce,
    };
  }

  /**
   * Step 2 of Mutual Peer PoP: Verifies remote AUTH_HELLO, emits AUTH_CHALLENGE.
   * Fail-closed: unconditionally requires Ed25519 signature, valid claims, and PoP key.
   */
  async handleAuthHello(remotePeerId, payload) {
    const ticket = payload?.ticket;
    if (!ticket || !payload?.serverSignature || !payload?.clientNonce) {
      return { valid: false, reason: 'Malformed AUTH_HELLO payload.' };
    }
    if (!this._serverPublicKey) {
      return { valid: false, reason: 'Server public key not initialized; cannot verify SessionTicket.' };
    }
    if (ticket.peerId !== remotePeerId) {
      return { valid: false, reason: 'SessionTicket peerId mismatch.' };
    }
    if (ticket.aud !== 'nym-board-client') {
      return { valid: false, reason: 'SessionTicket audience mismatch.' };
    }
    if (typeof ticket.roomId !== 'string' || !this.roomId || ticket.roomId.toLowerCase() !== this.roomId.toLowerCase()) {
      return { valid: false, reason: 'SessionTicket roomId mismatch.' };
    }
    if (typeof ticket.jti !== 'string' || ticket.jti.length < 4) {
      return { valid: false, reason: 'SessionTicket missing jti.' };
    }
    if (ticket.role !== 'editor' && ticket.role !== 'viewer') {
      return { valid: false, reason: 'SessionTicket invalid role.' };
    }
    if (!Number.isInteger(ticket.epoch) || ticket.epoch < this._currentEpoch) {
      return { valid: false, reason: 'SessionTicket from revoked or invalid epoch.' };
    }
    const estimatedNow = Math.floor(Date.now() / 1000) + this._serverTimeOffsetSec;
    if (!Number.isFinite(ticket.exp) || ticket.exp <= estimatedNow) {
      return { valid: false, reason: 'SessionTicket expired.' };
    }
    if (typeof ticket.peerPublicKey !== 'string' || !ticket.peerPublicKey.trim()) {
      return { valid: false, reason: 'SessionTicket missing peerPublicKey for Proof-of-Possession.' };
    }

    const sigOk = await verifyEd25519Canonical(
      this._serverPublicKey,
      ticket,
      payload.serverSignature,
    );
    if (!sigOk) {
      return { valid: false, reason: 'Invalid server signature on peer SessionTicket.' };
    }

    const challengeNonce = randomHex(16);
    this._peerAuth.set(remotePeerId, {
      role: ticket.role,
      verified: false,
      ticket,
      clientNonce: payload.clientNonce,
      challengeNonce,
      awaitingProof: true,
    });

    return {
      valid: true,
      verified: false,
      challenge: { challengeNonce, sessionId: ticket.sessionId },
    };
  }

  /**
   * Step 3 of Mutual Peer PoP: Responds to remote AUTH_CHALLENGE with ECDSA signature.
   */
  async signPeerPopChallenge(remoteChallengeNonce, remoteClientNonce, targetSessionId) {
    if (!this._sessionKeypair?.privateKey) {
      return null;
    }
    const proofPayload = {
      context: 'NYM_POP',
      challengeNonce: remoteChallengeNonce,
      sessionId: targetSessionId || this._localTicket?.sessionId || '',
    };
    const sig = await signEcdsaCanonicalEnvelope(this._sessionKeypair.privateKey, proofPayload);
    return { signature: sig, proofPayload };
  }

  /**
   * Step 4 of Mutual Peer PoP: Verifies AUTH_PROOF from remote peer.
   */
  async handleAuthProof(remotePeerId, payload) {
    const entry = this._peerAuth.get(remotePeerId);
    if (!entry || !entry.awaitingProof) {
      return { valid: false, reason: 'No active PoP challenge for peer.' };
    }
    const expectedPayload = {
      context: 'NYM_POP',
      challengeNonce: entry.challengeNonce,
      sessionId: entry.ticket.sessionId || '',
    };
    const ok = await verifyEcdsaCanonicalEnvelope(
      entry.ticket.peerPublicKey,
      expectedPayload,
      payload?.signature || '',
    );
    if (!ok) {
      this._peerAuth.delete(remotePeerId);
      return { valid: false, reason: 'Peer Proof-of-Possession signature invalid.' };
    }
    entry.verified = true;
    entry.awaitingProof = false;
    return { valid: true, role: entry.role };
  }

  setPeerRoleFromSignaling(remotePeerId, role) {
    const normalized = role === 'viewer' ? 'viewer' : 'editor';
    const existing = this._peerAuth.get(remotePeerId) || {
      role: normalized,
      verified: false,
    };
    existing.role = normalized;
    this._peerAuth.set(remotePeerId, existing);
  }

  getPeerRole(remotePeerId) {
    return this._peerAuth.get(remotePeerId)?.role || null;
  }

  isPeerVerified(remotePeerId) {
    return Boolean(this._peerAuth.get(remotePeerId)?.verified);
  }

  removePeer(remotePeerId) {
    this._peerAuth.delete(remotePeerId);
  }

  /**
   * Verifies a server-signed SYSTEM_LOCKDOWN frame.
   * Rejects fake, tampered, wrong-room, stale-epoch, or replayed lockdowns.
   */
  async verifyAndApplyLockdown(frame) {
    if (!frame || frame.type !== 'SYSTEM_LOCKDOWN') {
      return { valid: false, reason: 'Not a SYSTEM_LOCKDOWN frame.' };
    }
    if (!frame.serverSignature || !this._serverPublicKey) {
      return { valid: false, reason: 'Missing server signature or server public key.' };
    }
    if (typeof frame.roomId !== 'string' || !this.roomId || frame.roomId.toLowerCase() !== this.roomId.toLowerCase()) {
      return { valid: false, reason: 'Lockdown roomId mismatch.' };
    }
    if (typeof frame.lockdownId !== 'string' || frame.lockdownId.length < 4) {
      return { valid: false, reason: 'Missing lockdownId.' };
    }
    if (this._seenLockdownIds.has(frame.lockdownId)) {
      return { valid: false, duplicate: true, reason: 'Duplicate lockdownId ignored.' };
    }
    if (!Number.isInteger(frame.epoch) || frame.epoch < this._currentEpoch) {
      return { valid: false, reason: 'Lockdown epoch is stale or invalid.' };
    }

    const estimatedServerNow = Math.floor(Date.now() / 1000) + this._serverTimeOffsetSec;
    if (!Number.isFinite(frame.timestamp) || Math.abs(estimatedServerNow - frame.timestamp) > 300) {
      return { valid: false, reason: 'Lockdown timestamp outside acceptable freshness window.' };
    }

    const { serverSignature, ...canonicalBody } = frame;
    const isSigValid = await verifyEd25519Canonical(
      this._serverPublicKey,
      canonicalBody,
      serverSignature,
    );

    if (!isSigValid) {
      return { valid: false, reason: 'Invalid Ed25519 server signature on SYSTEM_LOCKDOWN.' };
    }

    this._seenLockdownIds.add(frame.lockdownId);
    const nextState = {
      active: true,
      lockdownId: frame.lockdownId,
      reason: frame.reason || 'maintenance_read_only',
      epoch: frame.epoch,
      timestamp: frame.timestamp,
    };
    this._persistLockdown(nextState);

    return { valid: true, state: nextState };
  }

  /**
   * Verifies a server-signed SYSTEM_UNLOCK frame and safely unlocks the room.
   * Persists unlock replay state (unlockId, roomId, epoch, timestamp) BEFORE clearing lockdown,
   * and fails closed if persistence fails or replay state is corrupted without server sync.
   */
  async verifyAndClearLockdown(frame) {
    await this.hydrateReplayState();

    if (!frame || frame.type !== 'SYSTEM_UNLOCK') {
      return { valid: false, reason: 'Not a SYSTEM_UNLOCK frame.' };
    }
    if (!frame.serverSignature || !this._serverPublicKey) {
      return { valid: false, reason: 'Missing server signature or server public key for unlock.' };
    }
    const normalizedRoom = this._getNormalizedRoomId();
    if (typeof frame.roomId !== 'string' || !normalizedRoom || frame.roomId.trim().toLowerCase() !== normalizedRoom) {
      return { valid: false, reason: 'Unlock roomId mismatch.' };
    }
    if (typeof frame.unlockId !== 'string' || frame.unlockId.length < 4 || frame.unlockId.length > 128) {
      return { valid: false, reason: 'Missing or invalid unlockId.' };
    }
    if (this._replayCorrupted && !this._serverEpochSynced) {
      return { valid: false, reason: 'Corrupted unlock replay state; cannot unlock without server re-sync.' };
    }
    if (this._seenUnlockIds.has(frame.unlockId)) {
      return { valid: false, duplicate: true, reason: 'Duplicate unlockId ignored.' };
    }
    if (!Number.isSafeInteger(frame.epoch) || frame.epoch < 1 || frame.epoch < this._currentEpoch) {
      return { valid: false, reason: 'Unlock epoch is stale or invalid.' };
    }
    const estimatedServerNow = Math.floor(Date.now() / 1000) + this._serverTimeOffsetSec;
    if (!Number.isSafeInteger(frame.timestamp) || frame.timestamp <= 0 || Math.abs(estimatedServerNow - frame.timestamp) > 300) {
      return { valid: false, reason: 'Unlock timestamp outside acceptable freshness window.' };
    }

    const { serverSignature, ...canonicalBody } = frame;
    const isSigValid = await verifyEd25519Canonical(
      this._serverPublicKey,
      canonicalBody,
      serverSignature,
    );
    if (!isSigValid) {
      return { valid: false, reason: 'Invalid Ed25519 server signature on SYSTEM_UNLOCK.' };
    }

    const nextEpoch = Math.max(this._currentEpoch, frame.epoch);
    const nextTimestamp = Math.max(this._latestUnlockTimestamp, frame.timestamp);
    const newEntry = {
      unlockId: frame.unlockId,
      roomId: normalizedRoom,
      epoch: frame.epoch,
      timestamp: frame.timestamp,
    };
    const snapshot = this._buildUnlockReplaySnapshot(newEntry, nextEpoch, nextTimestamp);

    const persisted = await this._persistUnlockReplayState(snapshot);
    if (!persisted) {
      return { valid: false, reason: 'Failed to persist unlock replay state; lockdown retained.' };
    }

    this._seenUnlockIds.add(frame.unlockId);
    this._unlockHistory.set(frame.unlockId, newEntry);
    this._currentEpoch = nextEpoch;
    this._latestUnlockTimestamp = nextTimestamp;
    this._replayCorrupted = false;
    this._persistLockdown(null);
    return { valid: true };
  }

  /**
   * Builds a signed RFC 8785 JCS Host Action Envelope.
   */
  async createSignedHostAction(hostPrivateKey, action, actionParams = {}) {
    const requestId = `req_${randomHex(16)}`;
    const timestamp = Math.floor(Date.now() / 1000) + this._serverTimeOffsetSec;
    const canonParams = canonicalJson(actionParams);
    const payloadHash = await sha256Hex(canonParams);

    const envelope = {
      requestId,
      roomId: this.roomId,
      action,
      epoch: this._currentEpoch,
      timestamp,
      payloadHash,
    };
    const hostSignature = await signEcdsaCanonicalEnvelope(hostPrivateKey, envelope);
    return {
      ...envelope,
      actionParams,
      hostSignature,
    };
  }
}
