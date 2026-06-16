// ---------------------------------------------------------------------------
// SyncVault — URL Safety Helper (SSRF prevention)
// ---------------------------------------------------------------------------
// assertSafeExternalUrl validates that a caller-supplied URL:
//   1. Parses as a valid URL
//   2. Uses https:// (no plain http to external services)
//   3. Does NOT resolve to a private / loopback / link-local address
//      (prevents SSRF attacks against cloud metadata, localhost services, etc.)
//
// It resolves BOTH IPv4 (A) and IPv6 (AAAA) records (SSRF-REBIND fix: the old
// dns.resolve() only checked A records, so a private AAAA could slip through),
// and returns the validated addresses so the caller can PIN the outbound
// connection to them via createPinnedDispatcher(). Pinning closes the
// DNS-rebinding TOCTOU window where the validation lookup and the fetch's own
// lookup could disagree (attacker-controlled DNS → public for the check,
// private for the connect).
//
// Used by AI custom-provider routes (SEC-C3) and any future route that
// forwards a user-supplied URL to fetch().
// ---------------------------------------------------------------------------

import { promises as dns, type LookupAddress } from 'node:dns';
import { Agent } from 'undici';
import { SyncVaultError } from '@syncvault/core';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Result of a successful {@link assertSafeExternalUrl} check. */
export interface SafeExternalUrl {
  /** The parsed, validated URL. */
  url: URL;
  /** Validated resolved addresses (A + AAAA), every one confirmed public. */
  addresses: LookupAddress[];
}

/**
 * Validates that `rawUrl` is safe to use as an external fetch target.
 *
 * Throws {@link SyncVaultError} with a machine-readable `code` if:
 * - The URL is malformed → `INVALID_URL`
 * - The protocol is not `https:` → `INSECURE_PROTOCOL`
 * - DNS resolution fails / empty → `DNS_RESOLUTION_FAILED`
 * - Any resolved address is private/loopback/link-local → `PRIVATE_ADDRESS_BLOCKED`
 *
 * On success returns the parsed URL plus the validated addresses; pass the
 * result to {@link createPinnedDispatcher} and hand the dispatcher to `fetch`
 * so the connection cannot be rebound to an unvalidated address.
 */
export async function assertSafeExternalUrl(rawUrl: string): Promise<SafeExternalUrl> {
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

  // 3. Resolve both A and AAAA and verify every returned IP is public.
  // `dns.lookup({ all: true })` consults the system resolver for both
  // address families, closing the IPv6-only-AAAA bypass that `dns.resolve`
  // (A records only) left open.
  let addresses: LookupAddress[];
  try {
    addresses = await dns.lookup(url.hostname, { all: true, verbatim: true });
  } catch {
    throw new SyncVaultError(`Could not resolve hostname ${url.hostname}`, 'DNS_RESOLUTION_FAILED');
  }

  if (addresses.length === 0) {
    throw new SyncVaultError(`Could not resolve hostname ${url.hostname}`, 'DNS_RESOLUTION_FAILED');
  }

  for (const { address } of addresses) {
    if (isPrivateOrLoopback(address)) {
      throw new SyncVaultError(
        `Hostname ${url.hostname} resolves to a non-public address (${address})`,
        'PRIVATE_ADDRESS_BLOCKED',
      );
    }
  }

  return { url, addresses };
}

/**
 * Build an undici dispatcher that pins outbound connections to the addresses
 * already validated by {@link assertSafeExternalUrl}. The custom `connect`
 * lookup ignores the system resolver at connect time and hands back only the
 * pre-validated, confirmed-public IPs — so a DNS-rebinding attacker cannot
 * point the actual socket at `127.0.0.1` / `169.254.169.254` after the check
 * passed. The original hostname is preserved for TLS SNI + certificate
 * validation (we override resolution, not the host).
 */
export function createPinnedDispatcher(safe: SafeExternalUrl): Agent {
  const validated = safe.addresses.map((a) => ({ address: a.address, family: a.family }));

  return new Agent({
    connect: {
      lookup: (
        _hostname: string,
        _options: unknown,
        callback: (err: NodeJS.ErrnoException | null, address: LookupAddress[]) => void,
      ): void => {
        if (validated.length === 0) {
          const err: NodeJS.ErrnoException = new Error('No validated address to connect to');
          err.code = 'ENOTFOUND';
          callback(err, []);
          return;
        }
        callback(null, validated);
      },
    },
  });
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
 *   IPv6: ::1, fe80::/10 (link-local), fc00::/7 (ULA), ::ffff:x.x.x.x
 *         (IPv4-mapped — re-checked against the embedded IPv4)
 */
export function isPrivateOrLoopback(ip: string): boolean {
  const lower = ip.toLowerCase();

  // IPv4-mapped IPv6 (::ffff:127.0.0.1): unwrap and re-check the IPv4 part so
  // a mapped private address cannot bypass the IPv4 rules below.
  const mapped = lower.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mapped?.[1]) {
    return isPrivateOrLoopback(mapped[1]);
  }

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
  // ::1 — loopback (also bare "::" unspecified)
  if (lower === '::1' || lower === '::') return true;
  // fe80::/10 — link-local
  if (lower.startsWith('fe80:')) return true;
  // fc00::/7 — unique local (ULA): fc00:: – fdff::
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;

  return false;
}
