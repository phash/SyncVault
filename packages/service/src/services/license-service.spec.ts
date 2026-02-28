// ---------------------------------------------------------------------------
// SyncVault — License Service Tests (SDD)
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { validateLicenseKey, generateLicenseKey, deriveChecksum } from './license-service.js';

describe('LicenseService', () => {
  describe('generateLicenseKey', () => {
    it('returns a key with format XXXXX-XXXXX-XXXXX-XXXXX', () => {
      const key = generateLicenseKey('ABCDE12345FGHIJ');
      expect(key).toMatch(/^[A-Z0-9]{5}-[A-Z0-9]{5}-[A-Z0-9]{5}-[A-Z0-9]{5}$/);
    });

    it('throws for payload that is not exactly 15 uppercase alphanumeric chars', () => {
      expect(() => generateLicenseKey('SHORT')).toThrow();
      expect(() => generateLicenseKey('TOOLONGINPUT12345678')).toThrow();
      expect(() => generateLicenseKey('lowercase12345')).toThrow();
    });
  });

  describe('validateLicenseKey', () => {
    it('returns true for a key generated with generateLicenseKey', () => {
      const key = generateLicenseKey('TESTPAYLOAD12345'.slice(0, 15));
      expect(validateLicenseKey(key)).toBe(true);
    });

    it('returns false for an empty string', () => {
      expect(validateLicenseKey('')).toBe(false);
    });

    it('returns false for wrong format (too few groups)', () => {
      expect(validateLicenseKey('AAAAA-BBBBB-CCCCC')).toBe(false);
    });

    it('returns false for wrong format (too many groups)', () => {
      expect(validateLicenseKey('AAAAA-BBBBB-CCCCC-DDDDD-EEEEE')).toBe(false);
    });

    it('returns false when checksum group is wrong', () => {
      const key = generateLicenseKey('ABCDE12345FGHIJ');
      const parts = key.split('-');
      parts[3] = 'XXXXX'; // corrupt checksum
      expect(validateLicenseKey(parts.join('-'))).toBe(false);
    });

    it('returns false when payload is tampered', () => {
      const key = generateLicenseKey('ABCDE12345FGHIJ');
      const parts = key.split('-');
      parts[0] = 'ZZZZZ'; // corrupt first group
      expect(validateLicenseKey(parts.join('-'))).toBe(false);
    });

    it('returns false for lowercase input', () => {
      const key = generateLicenseKey('ABCDE12345FGHIJ');
      expect(validateLicenseKey(key.toLowerCase())).toBe(false);
    });
  });

  describe('deriveChecksum', () => {
    it('returns exactly 5 uppercase alphanumeric characters', () => {
      const cs = deriveChecksum(['ABCDE', '12345', 'FGHIJ']);
      expect(cs).toMatch(/^[A-Z0-9]{5}$/);
    });

    it('is deterministic — same inputs produce same checksum', () => {
      const cs1 = deriveChecksum(['HELLO', 'WORLD', '12345']);
      const cs2 = deriveChecksum(['HELLO', 'WORLD', '12345']);
      expect(cs1).toBe(cs2);
    });

    it('changes when any input group changes', () => {
      const cs1 = deriveChecksum(['AAAAA', 'BBBBB', 'CCCCC']);
      const cs2 = deriveChecksum(['AAAAA', 'BBBBB', 'DDDDD']);
      expect(cs1).not.toBe(cs2);
    });
  });
});
