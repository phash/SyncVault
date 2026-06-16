// ---------------------------------------------------------------------------
// SyncVault — URL Safety Helper Tests (SDD)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SyncVaultError } from '@syncvault/core';

// ---------------------------------------------------------------------------
// Mock node:dns so tests never perform real network lookups
// ---------------------------------------------------------------------------

vi.mock('node:dns', () => ({
  promises: {
    lookup: vi.fn(),
  },
}));

import { assertSafeExternalUrl, isPrivateOrLoopback } from './url-safety.js';
import { promises as dns } from 'node:dns';

const mockLookup = vi.mocked(dns.lookup);

/** Build the LookupAddress[] shape `dns.lookup(host, { all: true })` returns. */
function lookupResult(...ips: string[]): { address: string; family: number }[] {
  return ips.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
}

// ---------------------------------------------------------------------------
// isPrivateOrLoopback — unit tests
// ---------------------------------------------------------------------------

describe('isPrivateOrLoopback', () => {
  // ── IPv4 loopback ────────────────────────────────────────────────────────
  it('returns true for 127.0.0.1 (loopback)', () => {
    expect(isPrivateOrLoopback('127.0.0.1')).toBe(true);
  });

  it('returns true for 127.255.255.255 (loopback /8)', () => {
    expect(isPrivateOrLoopback('127.255.255.255')).toBe(true);
  });

  // ── IPv4 RFC1918 ─────────────────────────────────────────────────────────
  it('returns true for 10.0.0.1 (RFC1918)', () => {
    expect(isPrivateOrLoopback('10.0.0.1')).toBe(true);
  });

  it('returns true for 10.255.255.255 (RFC1918 /8)', () => {
    expect(isPrivateOrLoopback('10.255.255.255')).toBe(true);
  });

  it('returns true for 192.168.1.1 (RFC1918)', () => {
    expect(isPrivateOrLoopback('192.168.1.1')).toBe(true);
  });

  it('returns true for 172.16.0.1 (RFC1918 /12 lower)', () => {
    expect(isPrivateOrLoopback('172.16.0.1')).toBe(true);
  });

  it('returns true for 172.31.255.255 (RFC1918 /12 upper)', () => {
    expect(isPrivateOrLoopback('172.31.255.255')).toBe(true);
  });

  it('returns false for 172.15.0.1 (just below /12 range)', () => {
    expect(isPrivateOrLoopback('172.15.0.1')).toBe(false);
  });

  it('returns false for 172.32.0.1 (just above /12 range)', () => {
    expect(isPrivateOrLoopback('172.32.0.1')).toBe(false);
  });

  // ── IPv4 link-local ──────────────────────────────────────────────────────
  it('returns true for 169.254.169.254 (AWS metadata)', () => {
    expect(isPrivateOrLoopback('169.254.169.254')).toBe(true);
  });

  it('returns true for 169.254.0.1 (link-local)', () => {
    expect(isPrivateOrLoopback('169.254.0.1')).toBe(true);
  });

  // ── IPv4 any-address ─────────────────────────────────────────────────────
  it('returns true for 0.0.0.0', () => {
    expect(isPrivateOrLoopback('0.0.0.0')).toBe(true);
  });

  // ── IPv4 public ──────────────────────────────────────────────────────────
  it('returns false for 8.8.8.8 (Google DNS)', () => {
    expect(isPrivateOrLoopback('8.8.8.8')).toBe(false);
  });

  it('returns false for 1.1.1.1 (Cloudflare DNS)', () => {
    expect(isPrivateOrLoopback('1.1.1.1')).toBe(false);
  });

  it('returns false for 52.1.0.0 (AWS EC2 public range)', () => {
    expect(isPrivateOrLoopback('52.1.0.0')).toBe(false);
  });

  // ── IPv6 ─────────────────────────────────────────────────────────────────
  it('returns true for ::1 (IPv6 loopback)', () => {
    expect(isPrivateOrLoopback('::1')).toBe(true);
  });

  it('returns true for fe80::1 (IPv6 link-local)', () => {
    expect(isPrivateOrLoopback('fe80::1')).toBe(true);
  });

  it('returns true for fc00::1 (IPv6 ULA)', () => {
    expect(isPrivateOrLoopback('fc00::1')).toBe(true);
  });

  it('returns true for fd12:3456::1 (IPv6 ULA fd prefix)', () => {
    expect(isPrivateOrLoopback('fd12:3456::1')).toBe(true);
  });

  it('returns false for 2001:4860:4860::8888 (Google public IPv6)', () => {
    expect(isPrivateOrLoopback('2001:4860:4860::8888')).toBe(false);
  });

  // ── IPv4-mapped IPv6 + unspecified ───────────────────────────────────────
  it('returns true for ::ffff:127.0.0.1 (IPv4-mapped loopback)', () => {
    expect(isPrivateOrLoopback('::ffff:127.0.0.1')).toBe(true);
  });

  it('returns true for ::ffff:169.254.169.254 (IPv4-mapped metadata)', () => {
    expect(isPrivateOrLoopback('::ffff:169.254.169.254')).toBe(true);
  });

  it('returns false for ::ffff:8.8.8.8 (IPv4-mapped public)', () => {
    expect(isPrivateOrLoopback('::ffff:8.8.8.8')).toBe(false);
  });

  it('returns true for :: (unspecified)', () => {
    expect(isPrivateOrLoopback('::')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// assertSafeExternalUrl — integration-style tests (DNS mocked)
// ---------------------------------------------------------------------------

describe('assertSafeExternalUrl', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // 1. Happy path — public IP ──────────────────────────────────────────────
  it('returns validated addresses for an https URL with a public IP', async () => {
    mockLookup.mockResolvedValueOnce(lookupResult('93.184.216.34'));
    const result = await assertSafeExternalUrl('https://api.anthropic.com');
    expect(result.url.hostname).toBe('api.anthropic.com');
    expect(result.addresses).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  // 2. Non-https → INSECURE_PROTOCOL ───────────────────────────────────────
  it('throws INSECURE_PROTOCOL for http:// URL', async () => {
    await expect(assertSafeExternalUrl('http://api.anthropic.com')).rejects.toMatchObject({
      code: 'INSECURE_PROTOCOL',
    });
  });

  it('throws INSECURE_PROTOCOL for ftp:// URL', async () => {
    await expect(assertSafeExternalUrl('ftp://api.anthropic.com/foo')).rejects.toMatchObject({
      code: 'INSECURE_PROTOCOL',
    });
  });

  // 3. Private-range resolution → PRIVATE_ADDRESS_BLOCKED ─────────────────
  it('throws PRIVATE_ADDRESS_BLOCKED when hostname resolves to 10.x', async () => {
    mockLookup.mockResolvedValueOnce(lookupResult('10.0.0.1'));
    await expect(assertSafeExternalUrl('https://example.com')).rejects.toMatchObject({
      code: 'PRIVATE_ADDRESS_BLOCKED',
    });
  });

  it('throws PRIVATE_ADDRESS_BLOCKED when hostname resolves to 169.254.169.254', async () => {
    mockLookup.mockResolvedValueOnce(lookupResult('169.254.169.254'));
    await expect(assertSafeExternalUrl('https://example.com')).rejects.toMatchObject({
      code: 'PRIVATE_ADDRESS_BLOCKED',
    });
  });

  it('throws PRIVATE_ADDRESS_BLOCKED when hostname resolves to 127.0.0.1', async () => {
    mockLookup.mockResolvedValueOnce(lookupResult('127.0.0.1'));
    await expect(assertSafeExternalUrl('https://example.com')).rejects.toMatchObject({
      code: 'PRIVATE_ADDRESS_BLOCKED',
    });
  });

  it('throws PRIVATE_ADDRESS_BLOCKED when hostname resolves to ::1', async () => {
    mockLookup.mockResolvedValueOnce(lookupResult('::1'));
    await expect(assertSafeExternalUrl('https://example.com')).rejects.toMatchObject({
      code: 'PRIVATE_ADDRESS_BLOCKED',
    });
  });

  // SSRF-REBIND: a private IPv6 (AAAA) address must be blocked even when an
  // IPv4 A record would have looked public — dns.lookup({all}) returns both.
  it('throws PRIVATE_ADDRESS_BLOCKED when a private AAAA is present', async () => {
    mockLookup.mockResolvedValueOnce(lookupResult('93.184.216.34', 'fd00::1'));
    await expect(assertSafeExternalUrl('https://example.com')).rejects.toMatchObject({
      code: 'PRIVATE_ADDRESS_BLOCKED',
    });
  });

  it('throws PRIVATE_ADDRESS_BLOCKED for an IPv4-mapped loopback', async () => {
    mockLookup.mockResolvedValueOnce(lookupResult('::ffff:127.0.0.1'));
    await expect(assertSafeExternalUrl('https://example.com')).rejects.toMatchObject({
      code: 'PRIVATE_ADDRESS_BLOCKED',
    });
  });

  it('throws PRIVATE_ADDRESS_BLOCKED when any resolved address is private', async () => {
    // Multiple addresses returned: first is public, second is private
    mockLookup.mockResolvedValueOnce(lookupResult('93.184.216.34', '192.168.1.1'));
    await expect(assertSafeExternalUrl('https://example.com')).rejects.toMatchObject({
      code: 'PRIVATE_ADDRESS_BLOCKED',
    });
  });

  // 4. DNS failure → DNS_RESOLUTION_FAILED ─────────────────────────────────
  it('throws DNS_RESOLUTION_FAILED when DNS lookup throws', async () => {
    mockLookup.mockRejectedValueOnce(new Error('ENOTFOUND'));
    await expect(assertSafeExternalUrl('https://nonexistent.invalid')).rejects.toMatchObject({
      code: 'DNS_RESOLUTION_FAILED',
    });
  });

  it('throws DNS_RESOLUTION_FAILED when DNS returns no addresses', async () => {
    mockLookup.mockResolvedValueOnce(lookupResult());
    await expect(assertSafeExternalUrl('https://example.com')).rejects.toMatchObject({
      code: 'DNS_RESOLUTION_FAILED',
    });
  });

  // 5. Malformed URL → INVALID_URL ─────────────────────────────────────────
  it('throws INVALID_URL for a non-URL string', async () => {
    await expect(assertSafeExternalUrl('not-a-url')).rejects.toMatchObject({
      code: 'INVALID_URL',
    });
  });

  it('throws INVALID_URL for an empty string', async () => {
    await expect(assertSafeExternalUrl('')).rejects.toMatchObject({
      code: 'INVALID_URL',
    });
  });

  // 6. All thrown errors are SyncVaultError instances ──────────────────────
  it('throws SyncVaultError instances (not plain Error)', async () => {
    await expect(assertSafeExternalUrl('http://example.com')).rejects.toBeInstanceOf(
      SyncVaultError,
    );
  });
});
