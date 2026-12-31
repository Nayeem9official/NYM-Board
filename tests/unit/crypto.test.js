import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  sha256Hex,
  generateHostKeypair,
  generateSessionKeypair,
  exportPublicKeySpki,
  signEcdsaCanonicalEnvelope,
  verifyEcdsaCanonicalEnvelope,
  generateEd25519Keypair,
  exportEd25519PublicKeySpki,
  signEd25519Canonical,
  verifyEd25519Canonical,
  generateRoomAesKey,
  exportAesKeyRaw,
  importAesKeyRaw,
  encryptAesGcm,
  decryptAesGcm,
  deriveAesKeyFromPassphrase,
  utf8ToBytes,
  bytesToUtf8,
} from '../../src/utils/crypto.js';

describe('utils/crypto', () => {
  describe('RFC 8785 JSON Canonicalization Scheme (JCS)', () => {
    it('sorts keys by UTF-16 code units and removes extraneous whitespace', () => {
      const unordered = {
        z: 1,
        a: 'hello',
        m: [3, 1, 2],
        sub: { c: true, b: false },
      };
      const expected = '{"a":"hello","m":[3,1,2],"sub":{"b":false,"c":true},"z":1}';
      expect(canonicalJson(unordered)).toBe(expected);
    });

    it('produces identical output regardless of initial key order', () => {
      const obj1 = { timestamp: 1775000000, requestId: 'req-01', roomId: 'room-1', action: 'revoke_epoch' };
      const obj2 = { action: 'revoke_epoch', roomId: 'room-1', requestId: 'req-01', timestamp: 1775000000 };
      expect(canonicalJson(obj1)).toBe(canonicalJson(obj2));
      expect(canonicalJson(obj1)).toBe(
        '{"action":"revoke_epoch","requestId":"req-01","roomId":"room-1","timestamp":1775000000}',
      );
    });

    it('handles nested structures, primitives, empty objects and arrays', () => {
      expect(canonicalJson({})).toBe('{}');
      expect(canonicalJson([])).toBe('[]');
      expect(canonicalJson('str')).toBe('"str"');
      expect(canonicalJson(42)).toBe('42');
      expect(canonicalJson(null)).toBe('null');
      expect(canonicalJson(true)).toBe('true');
    });
  });

  describe('ECDSA P-256 (Host Action Signatures)', () => {
    it('signs and verifies canonical host action envelope successfully', async () => {
      const keypair = await generateHostKeypair(true);
      const pubkeySpki = await exportPublicKeySpki(keypair.publicKey);

      const envelope = {
        requestId: '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d',
        roomId: 'room-1234',
        action: 'revoke_epoch',
        epoch: 1,
        timestamp: 1775000000,
        payloadHash: await sha256Hex(canonicalJson({ newEpoch: 2 })),
      };

      const signature = await signEcdsaCanonicalEnvelope(keypair.privateKey, envelope);
      expect(typeof signature).toBe('string');
      expect(signature.length).toBeGreaterThan(40);

      const isValid = await verifyEcdsaCanonicalEnvelope(pubkeySpki, envelope, signature);
      expect(isValid).toBe(true);
    });

    it('rejects signature if envelope payload is altered by a single character', async () => {
      const keypair = await generateHostKeypair(true);
      const pubkeySpki = await exportPublicKeySpki(keypair.publicKey);

      const envelope = {
        requestId: 'req-01',
        roomId: 'room-1234',
        action: 'revoke_epoch',
        epoch: 1,
        timestamp: 1775000000,
        payloadHash: 'hash-abc',
      };

      const signature = await signEcdsaCanonicalEnvelope(keypair.privateKey, envelope);

      // Tampered epoch: 1 -> 2
      const tampered = { ...envelope, epoch: 2 };
      const isValid = await verifyEcdsaCanonicalEnvelope(pubkeySpki, tampered, signature);
      expect(isValid).toBe(false);
    });

    it('rejects signature if signature bytes are corrupt', async () => {
      const keypair = await generateHostKeypair(true);
      const pubkeySpki = await exportPublicKeySpki(keypair.publicKey);

      const envelope = { action: 'test', roomId: 'r1' };
      const signature = await signEcdsaCanonicalEnvelope(keypair.privateKey, envelope);

      // Corrupt signature
      const corruptedSig = 'AAAA' + signature.slice(4);
      const isValid = await verifyEcdsaCanonicalEnvelope(pubkeySpki, envelope, corruptedSig);
      expect(isValid).toBe(false);
    });
  });

  describe('Ed25519 (Server-Signed SessionTickets & Lockdowns)', () => {
    it('signs and verifies server Ed25519 canonical payloads', async () => {
      const serverKeypair = await generateEd25519Keypair();
      const serverPubkeySpki = await exportEd25519PublicKeySpki(serverKeypair.publicKey);

      const ticket = {
        iss: 'https://nym-board-signaling.nym-tech.workers.dev',
        aud: 'nym-board-client',
        roomId: 'room-1234',
        sessionId: 'sess-001',
        peerId: 'peer_alpha',
        role: 'editor',
        epoch: 1,
        iat: 1775000000,
        exp: 1775086400,
      };

      const signature = await signEd25519Canonical(serverKeypair.privateKey, ticket);
      const isValid = await verifyEd25519Canonical(serverPubkeySpki, ticket, signature);
      expect(isValid).toBe(true);

      // Tampered ticket (role: editor -> admin or viewer)
      const tampered = { ...ticket, role: 'viewer' };
      const isTamperedValid = await verifyEd25519Canonical(serverPubkeySpki, tampered, signature);
      expect(isTamperedValid).toBe(false);
    });
  });

  describe('AES-GCM 256-bit (Zero-Knowledge E2EE)', () => {
    it('encrypts and decrypts binary payloads cleanly with authentication tag', async () => {
      const key = await generateRoomAesKey();
      const plaintext = utf8ToBytes('NYM Board End-to-End Encrypted Drawing Stroke Payload');

      const wireBytes = await encryptAesGcm(key, plaintext);
      expect(wireBytes.byteLength).toBe(plaintext.byteLength + 12 + 16); // 12 IV + 16 Tag

      const decrypted = await decryptAesGcm(key, wireBytes);
      expect(bytesToUtf8(decrypted)).toBe('NYM Board End-to-End Encrypted Drawing Stroke Payload');
    });

    it('rejects decryption when ciphertext is tampered with', async () => {
      const key = await generateRoomAesKey();
      const plaintext = utf8ToBytes('Secret');
      const wireBytes = await encryptAesGcm(key, plaintext);

      // Flip 1 bit in ciphertext body
      wireBytes[20] ^= 0x01;
      await expect(decryptAesGcm(key, wireBytes)).rejects.toThrow();
    });

    it('derives consistent AES key from passphrase and salt', async () => {
      const key1 = await deriveAesKeyFromPassphrase('correct-horse-battery', 'salt-123');
      const key2 = await deriveAesKeyFromPassphrase('correct-horse-battery', 'salt-123');
      const key3 = await deriveAesKeyFromPassphrase('different-passphrase', 'salt-123');

      const raw1 = await exportAesKeyRaw(key1);
      const raw2 = await exportAesKeyRaw(key2);
      const raw3 = await exportAesKeyRaw(key3);

      expect(raw1).toBe(raw2);
      expect(raw1).not.toBe(raw3);
    });
  });
});
