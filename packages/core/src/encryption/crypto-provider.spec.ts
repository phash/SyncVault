// ---------------------------------------------------------------------------
// SyncVault — CryptoProvider tests
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { CryptoProvider } from './crypto-provider.js';
import { EncryptionError } from '../models/errors.js';

const provider = new CryptoProvider();

describe('CryptoProvider', () => {
  // ── Encrypt / Decrypt round-trip ────────────────────────────────────────

  describe('encrypt + decrypt round-trip', () => {
    it('should round-trip a simple string', () => {
      const plaintext = Buffer.from('Hello, SyncVault!');
      const password = 'my-strong-password';

      const encrypted = provider.encrypt(plaintext, password);
      const decrypted = provider.decrypt(encrypted, password);

      expect(decrypted.toString()).toBe('Hello, SyncVault!');
    });

    it('should round-trip an empty buffer', () => {
      const plaintext = Buffer.alloc(0);
      const password = 'password123';

      const encrypted = provider.encrypt(plaintext, password);
      const decrypted = provider.decrypt(encrypted, password);

      expect(decrypted.length).toBe(0);
    });

    it('should round-trip binary data', () => {
      const plaintext = Buffer.from([0x00, 0xff, 0x80, 0x7f, 0x01, 0xfe]);
      const password = 'binary-test';

      const encrypted = provider.encrypt(plaintext, password);
      const decrypted = provider.decrypt(encrypted, password);

      expect(decrypted).toEqual(plaintext);
    });

    it('should round-trip a large buffer', () => {
      const plaintext = Buffer.alloc(1024 * 100, 0xab);
      const password = 'large-file-password';

      const encrypted = provider.encrypt(plaintext, password);
      const decrypted = provider.decrypt(encrypted, password);

      expect(decrypted).toEqual(plaintext);
    });

    it('should produce different ciphertext for the same input (random salt/IV)', () => {
      const plaintext = Buffer.from('determinism test');
      const password = 'same-password';

      const encrypted1 = provider.encrypt(plaintext, password);
      const encrypted2 = provider.encrypt(plaintext, password);

      // The two encrypted buffers should differ (different salt + IV).
      expect(encrypted1.equals(encrypted2)).toBe(false);

      // But both should decrypt to the same plaintext.
      expect(provider.decrypt(encrypted1, password).toString()).toBe('determinism test');
      expect(provider.decrypt(encrypted2, password).toString()).toBe('determinism test');
    });
  });

  // ── File format structure ───────────────────────────────────────────────

  describe('encrypted file format', () => {
    it('should have the correct header layout', () => {
      const plaintext = Buffer.from('format-check');
      const encrypted = provider.encrypt(plaintext, 'pass');

      // [4 version][16 salt][12 IV][N ciphertext][16 auth tag]
      // Minimum size: 4 + 16 + 12 + 0 + 16 = 48 (for empty plaintext)
      // For 12-byte plaintext: 4 + 16 + 12 + 12 + 16 = 60
      expect(encrypted.length).toBeGreaterThanOrEqual(48);

      // Version should be 1 (uint32 LE).
      const version = encrypted.readUInt32LE(0);
      expect(version).toBe(1);
    });

    it('should have the expected size for a given plaintext', () => {
      const plaintext = Buffer.from('x'.repeat(100));
      const encrypted = provider.encrypt(plaintext, 'pass');

      // 4 (version) + 16 (salt) + 12 (iv) + 100 (ciphertext = same length for GCM) + 16 (tag) = 148
      expect(encrypted.length).toBe(148);
    });
  });

  // ── Wrong password ────────────────────────────────────────────────────

  describe('wrong password', () => {
    it('should throw EncryptionError when decrypting with wrong password', () => {
      const plaintext = Buffer.from('secret message');
      const encrypted = provider.encrypt(plaintext, 'correct-password');

      expect(() => provider.decrypt(encrypted, 'wrong-password')).toThrow(EncryptionError);
    });

    it('should include a helpful error message', () => {
      const encrypted = provider.encrypt(Buffer.from('test'), 'right');

      try {
        provider.decrypt(encrypted, 'wrong');
        expect.unreachable('Expected EncryptionError');
      } catch (err) {
        expect(err).toBeInstanceOf(EncryptionError);
        expect((err as EncryptionError).message).toContain('wrong password or corrupted data');
      }
    });
  });

  // ── Tampered data ─────────────────────────────────────────────────────

  describe('tampered data', () => {
    it('should throw EncryptionError when ciphertext is modified', () => {
      const encrypted = provider.encrypt(Buffer.from('tamper test'), 'password');

      // Flip a byte in the middle of the ciphertext.
      const tampered = Buffer.from(encrypted);
      const ciphertextOffset = 32; // after version + salt + iv
      if (tampered.length > ciphertextOffset + 1) {
        tampered[ciphertextOffset] = (tampered[ciphertextOffset]! ^ 0xff) & 0xff;
      }

      expect(() => provider.decrypt(tampered, 'password')).toThrow(EncryptionError);
    });

    it('should throw EncryptionError when auth tag is modified', () => {
      const encrypted = provider.encrypt(Buffer.from('auth tag test'), 'password');

      const tampered = Buffer.from(encrypted);
      // Flip last byte (within auth tag).
      tampered[tampered.length - 1] = (tampered[tampered.length - 1]! ^ 0xff) & 0xff;

      expect(() => provider.decrypt(tampered, 'password')).toThrow(EncryptionError);
    });

    it('should throw EncryptionError when data is too short', () => {
      const tooShort = Buffer.alloc(10);

      expect(() => provider.decrypt(tooShort, 'password')).toThrow(EncryptionError);
    });

    it('should throw EncryptionError when version is unsupported', () => {
      const encrypted = provider.encrypt(Buffer.from('version test'), 'password');

      const tampered = Buffer.from(encrypted);
      tampered.writeUInt32LE(99, 0); // unsupported version

      expect(() => provider.decrypt(tampered, 'password')).toThrow(EncryptionError);
    });
  });

  // ── verifyPassword() ──────────────────────────────────────────────────

  describe('verifyPassword()', () => {
    it('should return true for the correct password', () => {
      const encrypted = provider.encrypt(Buffer.from('verify me'), 'correctpass');

      expect(provider.verifyPassword(encrypted, 'correctpass')).toBe(true);
    });

    it('should return false for a wrong password', () => {
      const encrypted = provider.encrypt(Buffer.from('verify me'), 'correctpass');

      expect(provider.verifyPassword(encrypted, 'wrongpass')).toBe(false);
    });

    it('should return false for empty password', () => {
      const encrypted = provider.encrypt(Buffer.from('data'), 'pass');

      expect(provider.verifyPassword(encrypted, '')).toBe(false);
    });

    it('should return false for corrupted data', () => {
      const garbage = Buffer.from('not-encrypted-at-all');

      expect(provider.verifyPassword(garbage, 'any')).toBe(false);
    });

    it('should return false for tampered data', () => {
      const encrypted = provider.encrypt(Buffer.from('test'), 'password');
      const tampered = Buffer.from(encrypted);
      tampered[tampered.length - 1] = (tampered[tampered.length - 1]! ^ 0xff) & 0xff;

      expect(provider.verifyPassword(tampered, 'password')).toBe(false);
    });
  });

  // ── Edge cases ────────────────────────────────────────────────────────

  describe('edge cases', () => {
    it('should throw EncryptionError when encrypting with empty password', () => {
      expect(() => provider.encrypt(Buffer.from('data'), '')).toThrow(EncryptionError);
    });

    it('should throw EncryptionError when decrypting with empty password', () => {
      const encrypted = provider.encrypt(Buffer.from('data'), 'pass');

      expect(() => provider.decrypt(encrypted, '')).toThrow(EncryptionError);
    });

    it('should handle unicode passwords', () => {
      const plaintext = Buffer.from('unicode password test');
      const password = '密码パスワード🔑';

      const encrypted = provider.encrypt(plaintext, password);
      const decrypted = provider.decrypt(encrypted, password);

      expect(decrypted.toString()).toBe('unicode password test');
    });
  });
});
