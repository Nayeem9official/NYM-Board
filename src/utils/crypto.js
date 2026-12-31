/**
 * NYM Board — Cryptographic Utilities
 * Standard: Web Crypto API (Zero external dependencies).
 * Features:
 * - RFC 8785 JSON Canonicalization Scheme (JCS)
 * - ECDSA P-256 (Host actions & Session Proof-of-Possession, IEEE P1363 64-byte format)
 * - Ed25519 (Server-signed SessionTickets and Lockdown Frames)
 * - AES-GCM 256-bit (Zero-Knowledge E2EE) & PBKDF2 Key Derivation
 */

const subtle = (typeof globalThis !== 'undefined' && globalThis.crypto?.subtle)
  ? globalThis.crypto.subtle
  : null;

/**
 * Base64 & Base64URL conversions
 */
export function bytesToBase64(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    bytes = new Uint8Array(bytes);
  }
  let binary = '';
  const len = bytes.byteLength;
  for (let i = 0; i < len; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToBytes(str) {
  let base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4 !== 0) {
    base64 += '=';
  }
  return base64ToBytes(base64);
}

export function utf8ToBytes(str) {
  return new TextEncoder().encode(str);
}

export function bytesToUtf8(bytes) {
  return new TextDecoder().decode(bytes);
}

/**
 * RFC 8785: JSON Canonicalization Scheme (JCS)
 * Recursively canonicalizes object/primitive structures into deterministic JSON string.
 */
export function canonicalJson(obj) {
  if (obj === null || typeof obj !== 'object') {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return '[' + obj.map((item) => canonicalJson(item)).join(',') + ']';
  }
  // Sort object keys by UTF-16 code units
  const sortedKeys = Object.keys(obj).sort();
  const pairs = [];
  for (const key of sortedKeys) {
    const value = obj[key];
    if (value !== undefined && typeof value !== 'function' && typeof value !== 'symbol') {
      pairs.push(JSON.stringify(key) + ':' + canonicalJson(value));
    }
  }
  return '{' + pairs.join(',') + '}';
}

/**
 * Computes SHA-256 digest of string or bytes, returns lowercase hex string.
 */
export async function sha256Hex(data) {
  const bytes = typeof data === 'string' ? utf8ToBytes(data) : data;
  const hashBuf = await subtle.digest('SHA-256', bytes);
  const hashArray = Array.from(new Uint8Array(hashBuf));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Host Keypair (ECDSA P-256)
 * hostPrivateKey is non-extractable when saved on host client.
 */
export async function generateHostKeypair(extractable = false) {
  return subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    extractable,
    ['sign', 'verify'],
  );
}

/**
 * Session Keypair (ECDSA P-256)
 * Ephemeral in-memory keypair used for Proof-of-Possession.
 */
export async function generateSessionKeypair() {
  return subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
}

export async function exportPublicKeySpki(key) {
  const spki = await subtle.exportKey('spki', key);
  return bytesToBase64(new Uint8Array(spki));
}

export async function importEcdsaPublicKeySpki(spkiBase64) {
  const bytes = base64ToBytes(spkiBase64);
  return subtle.importKey(
    'spki',
    bytes,
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['verify'],
  );
}

/**
 * Signs an RFC 8785 canonicalized envelope using ECDSA P-256 (IEEE P1363 64-byte raw format)
 */
export async function signEcdsaCanonicalEnvelope(privateKey, envelope) {
  const canonStr = canonicalJson(envelope);
  const dataBytes = utf8ToBytes(canonStr);
  const sigBuf = await subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    dataBytes,
  );
  return bytesToBase64(new Uint8Array(sigBuf));
}

/**
 * Verifies an RFC 8785 canonicalized envelope using an ECDSA P-256 public key.
 */
export async function verifyEcdsaCanonicalEnvelope(publicKeySpkiBase64, envelope, signatureBase64) {
  try {
    const publicKey = await importEcdsaPublicKeySpki(publicKeySpkiBase64);
    const canonStr = canonicalJson(envelope);
    const dataBytes = utf8ToBytes(canonStr);
    const sigBytes = base64ToBytes(signatureBase64);
    return await subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      publicKey,
      sigBytes,
      dataBytes,
    );
  } catch {
    return false;
  }
}

/**
 * Ed25519 Server Signatures (SessionTickets & SYSTEM_LOCKDOWN)
 */
export async function generateEd25519Keypair() {
  return subtle.generateKey(
    { name: 'Ed25519' },
    true,
    ['sign', 'verify'],
  );
}

export async function exportEd25519PublicKeySpki(key) {
  const spki = await subtle.exportKey('spki', key);
  return bytesToBase64(new Uint8Array(spki));
}

export async function exportEd25519PrivateKeyPkcs8(key) {
  const pkcs8 = await subtle.exportKey('pkcs8', key);
  return bytesToBase64(new Uint8Array(pkcs8));
}

export async function importEd25519PublicKeySpki(spkiBase64) {
  const bytes = base64ToBytes(spkiBase64);
  return subtle.importKey(
    'spki',
    bytes,
    { name: 'Ed25519' },
    true,
    ['verify'],
  );
}

export async function importEd25519PrivateKeyPkcs8(pkcs8Base64) {
  const bytes = base64ToBytes(pkcs8Base64);
  return subtle.importKey(
    'pkcs8',
    bytes,
    { name: 'Ed25519' },
    true,
    ['sign'],
  );
}

export async function signEd25519Canonical(privateKey, payload) {
  const canonStr = canonicalJson(payload);
  const dataBytes = utf8ToBytes(canonStr);
  const sigBuf = await subtle.sign(
    { name: 'Ed25519' },
    privateKey,
    dataBytes,
  );
  return bytesToBase64(new Uint8Array(sigBuf));
}

export async function verifyEd25519Canonical(publicKeySpkiBase64, payload, signatureBase64) {
  try {
    const publicKey = await importEd25519PublicKeySpki(publicKeySpkiBase64);
    const canonStr = canonicalJson(payload);
    const dataBytes = utf8ToBytes(canonStr);
    const sigBytes = base64ToBytes(signatureBase64);
    return await subtle.verify(
      { name: 'Ed25519' },
      publicKey,
      sigBytes,
      dataBytes,
    );
  } catch {
    return false;
  }
}

export async function isValidEcdsaPublicKeySpki(spkiBase64) {
  if (typeof spkiBase64 !== 'string' || !spkiBase64.trim()) {
    return false;
  }
  try {
    await importEcdsaPublicKeySpki(spkiBase64.trim());
    return true;
  } catch {
    return false;
  }
}

export async function deriveEd25519PublicKeySpkiFromPrivateKey(privateKey) {
  try {
    const jwk = await subtle.exportKey('jwk', privateKey);
    if (!jwk || !jwk.x) {
      return '';
    }
    const pubJwk = {
      kty: jwk.kty || 'OKP',
      crv: jwk.crv || 'Ed25519',
      x: jwk.x,
      ext: true,
      key_ops: ['verify'],
    };
    const pubKey = await subtle.importKey('jwk', pubJwk, { name: 'Ed25519' }, true, ['verify']);
    return await exportEd25519PublicKeySpki(pubKey);
  } catch {
    return '';
  }
}

export function timingSafeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false;
  }
  const bytesA = utf8ToBytes(a);
  const bytesB = utf8ToBytes(b);
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i += 1) {
    const byteA = i < bytesA.length ? bytesA[i] : 0;
    const byteB = i < bytesB.length ? bytesB[i] : 0;
    diff |= byteA ^ byteB;
  }
  return diff === 0 && bytesA.length > 0;
}


/**
 * AES-GCM 256-bit (Client-side Zero-Knowledge End-to-End Encryption)
 */
export async function generateRoomAesKey() {
  return subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt'],
  );
}

export async function exportAesKeyRaw(key) {
  const raw = await subtle.exportKey('raw', key);
  return bytesToBase64Url(new Uint8Array(raw));
}

export function isValidAesKeyBase64Url(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{42,44}$/.test(value)) {
    return false;
  }
  try {
    return base64UrlToBytes(value).byteLength === 32;
  } catch {
    return false;
  }
}

export async function generateRoomE2eeKeyString() {
  const key = await generateRoomAesKey();
  return exportAesKeyRaw(key);
}

export async function importAesKeyRaw(base64UrlKey) {
  if (!isValidAesKeyBase64Url(base64UrlKey)) {
    throw new Error('Invalid AES-256-GCM key (expected 32-byte base64url string).');
  }
  const bytes = base64UrlToBytes(base64UrlKey);
  return subtle.importKey(
    'raw',
    bytes,
    { name: 'AES-GCM' },
    true,
    ['encrypt', 'decrypt'],
  );
}

export async function deriveAesKeyFromPassphrase(passphrase, saltHex) {
  const passBytes = utf8ToBytes(passphrase);
  const saltBytes = base64ToBytes(btoa(saltHex));
  const baseKey = await subtle.importKey('raw', passBytes, 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: 100000,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt'],
  );
}

/**
 * Encrypts arbitrary bytes with AES-GCM.
 * Wire format: [ 12-byte IV ] + [ Ciphertext + 16-byte Auth Tag ]
 */
export async function encryptAesGcm(key, plaintextBytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encryptedBuf = await subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    plaintextBytes,
  );
  const result = new Uint8Array(iv.byteLength + encryptedBuf.byteLength);
  result.set(iv, 0);
  result.set(new Uint8Array(encryptedBuf), iv.byteLength);
  return result;
}

/**
 * Decrypts wire format [ 12-byte IV ] + [ Ciphertext + Tag ]
 */
export async function decryptAesGcm(key, wireBytes) {
  if (wireBytes.byteLength < 28) {
    throw new Error('Encrypted payload too short (minimum 28 bytes required).');
  }
  const iv = wireBytes.slice(0, 12);
  const ciphertext = wireBytes.slice(12);
  const decryptedBuf = await subtle.decrypt(
    { name: 'AES-GCM', iv },
    key,
    ciphertext,
  );
  return new Uint8Array(decryptedBuf);
}
