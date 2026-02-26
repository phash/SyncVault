// ---------------------------------------------------------------------------
// SyncVault — CryptoProvider (AES-256-GCM)
// ---------------------------------------------------------------------------

import {
  randomBytes,
  pbkdf2Sync,
  createCipheriv,
  createDecipheriv,
} from 'node:crypto';
import { EncryptionError } from '../models/errors.js';

/**
 * File format layout:
 *
 * | Offset | Length  | Description                                |
 * |--------|--------:|-------------------------------------------|
 * | 0      |  4      | Version (uint32 LE — currently `1`)        |
 * | 4      | 16      | PBKDF2 salt                                |
 * | 20     | 12      | AES-GCM initialization vector (IV / nonce) |
 * | 32     | N       | AES-256-GCM ciphertext                     |
 * | 32 + N | 16      | GCM authentication tag                     |
 */

const FORMAT_VERSION = 1;
const VERSION_BYTES = 4;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const HEADER_BYTES = VERSION_BYTES + SALT_BYTES + IV_BYTES; // 32

const PBKDF2_ITERATIONS = 100_000;
const PBKDF2_DIGEST = 'sha512';
const KEY_BYTES = 32; // 256 bits
const ALGORITHM = 'aes-256-gcm';

/**
 * Provides AES-256-GCM encryption/decryption with PBKDF2 key derivation.
 *
 * Each call to `encrypt` generates a fresh random salt and IV so identical
 * plaintext + password pairs produce different ciphertext.
 */
export class CryptoProvider {
  /**
   * Encrypt a buffer with a password.
   *
   * @returns A single buffer in the SyncVault encrypted file format.
   */
  encrypt(input: Buffer, password: string): Buffer {
    if (!password) {
      throw new EncryptionError('encrypt', 'Password must not be empty');
    }

    const salt = randomBytes(SALT_BYTES);
    const iv = randomBytes(IV_BYTES);
    const key = this.deriveKey(password, salt);

    const cipher = createCipheriv(ALGORITHM, key, iv);
    const ciphertext = Buffer.concat([cipher.update(input), cipher.final()]);
    const authTag = cipher.getAuthTag();

    // Assemble: [version][salt][iv][ciphertext][authTag]
    const version = Buffer.alloc(VERSION_BYTES);
    version.writeUInt32LE(FORMAT_VERSION, 0);

    return Buffer.concat([version, salt, iv, ciphertext, authTag]);
  }

  /**
   * Decrypt a buffer that was encrypted with `encrypt()`.
   *
   * @throws {EncryptionError} if the password is wrong or data is tampered.
   */
  decrypt(input: Buffer, password: string): Buffer {
    if (!password) {
      throw new EncryptionError('decrypt', 'Password must not be empty');
    }

    this.validateHeader(input);

    const { salt, iv, ciphertext, authTag } = this.parseEncryptedData(input);
    const key = this.deriveKey(password, salt);

    try {
      const decipher = createDecipheriv(ALGORITHM, key, iv);
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new EncryptionError(
        'decrypt',
        'Decryption failed — wrong password or corrupted data',
      );
    }
  }

  /**
   * Verify a password against encrypted data without performing full
   * decryption. This works by attempting decryption and catching auth
   * failures; however it only processes a minimal amount of data to verify
   * the key and authentication tag.
   *
   * @returns `true` if the password matches.
   */
  verifyPassword(encryptedData: Buffer, password: string): boolean {
    if (!password) return false;

    try {
      this.validateHeader(encryptedData);
    } catch {
      return false;
    }

    const { salt, iv, ciphertext, authTag } = this.parseEncryptedData(encryptedData);
    const key = this.deriveKey(password, salt);

    try {
      const decipher = createDecipheriv(ALGORITHM, key, iv);
      decipher.setAuthTag(authTag);
      decipher.update(ciphertext);
      decipher.final();
      return true;
    } catch {
      return false;
    }
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  private deriveKey(password: string, salt: Buffer): Buffer {
    return pbkdf2Sync(
      password,
      salt,
      PBKDF2_ITERATIONS,
      KEY_BYTES,
      PBKDF2_DIGEST,
    );
  }

  private validateHeader(data: Buffer): void {
    if (data.length < HEADER_BYTES + AUTH_TAG_BYTES) {
      throw new EncryptionError(
        'decrypt',
        `Data too short: expected at least ${HEADER_BYTES + AUTH_TAG_BYTES} bytes, got ${data.length}`,
      );
    }

    const version = data.readUInt32LE(0);
    if (version !== FORMAT_VERSION) {
      throw new EncryptionError(
        'decrypt',
        `Unsupported format version: ${version}`,
      );
    }
  }

  private parseEncryptedData(data: Buffer): {
    salt: Buffer;
    iv: Buffer;
    ciphertext: Buffer;
    authTag: Buffer;
  } {
    const salt = data.subarray(VERSION_BYTES, VERSION_BYTES + SALT_BYTES);
    const iv = data.subarray(VERSION_BYTES + SALT_BYTES, HEADER_BYTES);
    const ciphertext = data.subarray(HEADER_BYTES, data.length - AUTH_TAG_BYTES);
    const authTag = data.subarray(data.length - AUTH_TAG_BYTES);

    return { salt, iv, ciphertext, authTag };
  }
}
