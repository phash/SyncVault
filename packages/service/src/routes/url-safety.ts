// ---------------------------------------------------------------------------
// SyncVault — URL Safety Helper (SSRF prevention)
// ---------------------------------------------------------------------------
// assertSafeExternalUrl validates that a caller-supplied URL:
//   1. Parses as a valid URL
//   2. Uses https:// (no plain http to external services)
//   3. Does NOT resolve to a private / loopback / link-local address
//      (prevents SSRF attacks against cloud metadata, localhost services, etc.)
//
// Used by AI custom-provider routes (SEC-C3) and any future route that
// forwards a user-supplied URL to fetch().
// ---------------------------------------------------------------------------

import { promises as dns } from 'node:dns';
import { SyncVaultError } from '@syncvault/core';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Validates that `rawUrl` is safe to use as an external fetch target.
 *
 * Throws {@link SyncVaultError} with a machine-readable `code` if:
 * - The URL is malformed → `INVALID_URL`
 * - The protocol is not `https:` → `INSECURE_PROTOCOL`
 * - DNS resolution fails → `DNS_RESOLUTION_FAILED`
 * - Any resolved address is private/loopback/link-local → `PRIVATE_ADDRESS_BLOCKED`
 */
export async function assertSafeExternalUrl(rawUrl: string): Promise<void> {
  // 1. Parse
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SyncVaultError(`Invalid URL: ${rawUrl}`, 'INVALID_URL');
  }

  // 2. Require HTTPS
  if (url.protocol !== 'https:') {
    throw new SyncVaultError(
      `Only https:// URLs are allowed for external providers (got ${url.protocol})`,
      'INSECURE_PROTOCOL',
    );
  }

  // 3. Resolve DNS once and verify all returned IPs are public.
  // We check every address — if any resolves to a private range we block the
  // request. This reduces the attack surface for DNS rebinding.
  let addresses: string[];
  try {
    addresses = await dns.resolve(url.hostname);
  } catch {
    throw new SyncVaultError(`Could not resolve hostname ${url.hostname}`, 'DNS_RESOLUTION_FAILED');
  }

  for (const addr of addresses) {
    if (isPrivateOrLoopback(addr)) {
      throw new SyncVaultError(
        `Hostname ${url.hostname} resolves to a non-public address (${addr})`,
        'PRIVATE_ADDRESS_BLOCKED',
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Returns true when `ip` falls inside a private / loopback / link-local range
 * that must not be reachable from an external provider URL.
 *
 * Covered ranges:
 *   IPv4: 127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16,
 *         169.254.0.0/16 (link-local / cloud metadata), 0.0.0.0
 *   IPv6: ::1, fe80::/10 (link-local), fc00::/7 (ULA)
 */
export function isPrivateOrLoopback(ip: string): boolean {
  // ── IPv4 ────────────────────────────────────────────────────────────────

  // 127.0.0.0/8 — loopback
  if (/^127\./.test(ip)) return true;
  // 10.0.0.0/8 — private
  if (/^10\./.test(ip)) return true;
  // 192.168.0.0/16 — private
  if (/^192\.168\./.test(ip)) return true;
  // 172.16.0.0/12 — private (172.16.x.x – 172.31.x.x)
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  // 169.254.0.0/16 — link-local (includes AWS 169.254.169.254 metadata)
  if (/^169\.254\./.test(ip)) return true;
  // 0.0.0.0 — any-address
  if (ip === '0.0.0.0') return true;

  // ── IPv6 ────────────────────────────────────────────────────────────────
  const lower = ip.toLowerCase();
  // ::1 — loopback
  if (lower === '::1') return true;
  // fe80::/10 — link-local
  if (lower.startsWith('fe80:')) return true;
  // fc00::/7 — unique local (ULA): fc00:: – fdff::
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;

  return false;
}
