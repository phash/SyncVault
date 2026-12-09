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
import { isIPv4, isIPv6 } from 'node:net';
import type { Agent } from 'undici';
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
    addresses = await dns.lookup(url.hostname, { all: true, order: 'verbatim' });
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
export async function createPinnedDispatcher(safe: SafeExternalUrl): Promise<Agent> {
  const validated = safe.addresses.map((a) => ({ address: a.address, family: a.family }));
  // Review 2026-11-12 #16: undici is loaded for a custom-provider call only.
  const { Agent: PinnedAgent } = await import('undici');

  return new PinnedAgent({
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
 * Returns true when `ip` is anything but a plain public unicast address, and
 * must therefore not be reachable from an external provider URL.
 *
 * Covered ranges:
 *   IPv4: 0.0.0.0/8 ("this network"), 10.0.0.0/8, 100.64.0.0/10 (CGNAT),
 *         127.0.0.0/8, 169.254.0.0/16 (link-local / cloud metadata),
 *         172.16.0.0/12, 192.168.0.0/16, 198.18.0.0/15 (benchmarking),
 *         224.0.0.0/3 (multicast, reserved, broadcast)
 *   IPv6: ::, ::1, fe80::/10, fc00::/7, ff00::/8, and every form that
 *         carries an IPv4 address inside it — ::ffff:a.b.c.d (mapped),
 *         ::a.b.c.d (IPv4-compatible), 64:ff9b::/96 (NAT64) and 2002::/16
 *         (6to4) — which are judged by the IPv4 address they embed.
 *
 * SEC-19 (review 2026-10-03): the first cut matched string prefixes, so it
 * missed CGNAT, 0/8 and multicast entirely, read `fe80:` as the whole /10, and
 * let `::127.0.0.1`, `64:ff9b::7f00:1` and `2002:7f00:1::` through because
 * only the `::ffff:` spelling was unwrapped. Parsing to numbers removes the
 * spelling question. Anything that does not parse is refused: this only ever
 * sees resolver output, and an address we cannot read is not one we can vouch
 * for.
 */
export function isPrivateOrLoopback(ip: string): boolean {
  if (isIPv4(ip)) return isNonPublicIPv4(parseIPv4(ip));
  if (isIPv6(ip)) return isNonPublicIPv6(parseIPv6(ip));
  return true;
}

/** `a.b.c.d` → unsigned 32-bit integer. Caller has checked `isIPv4`. */
function parseIPv4(ip: string): number {
  return ip.split('.').reduce((acc, octet) => acc * 256 + Number(octet), 0);
}

/** True when `addr` lies in `base/prefix`. */
function inV4(addr: number, base: string, prefix: number): boolean {
  const size = 2 ** (32 - prefix);
  const start = parseIPv4(base);
  return addr >= start && addr < start + size;
}

function isNonPublicIPv4(addr: number): boolean {
  return (
    inV4(addr, '0.0.0.0', 8) ||
    inV4(addr, '10.0.0.0', 8) ||
    inV4(addr, '100.64.0.0', 10) ||
    inV4(addr, '127.0.0.0', 8) ||
    inV4(addr, '169.254.0.0', 16) ||
    inV4(addr, '172.16.0.0', 12) ||
    inV4(addr, '192.168.0.0', 16) ||
    inV4(addr, '198.18.0.0', 15) ||
    // IETF protocol assignments and the three documentation networks: never
    // a provider's address, so nothing legitimate is lost by refusing them.
    inV4(addr, '192.0.0.0', 24) ||
    inV4(addr, '192.0.2.0', 24) ||
    inV4(addr, '198.51.100.0', 24) ||
    inV4(addr, '203.0.113.0', 24) ||
    // 224/4 multicast + 240/4 reserved, including 255.255.255.255.
    inV4(addr, '224.0.0.0', 3)
  );
}

/**
 * IPv6 text → eight 16-bit groups. Handles `::` compression and a trailing
 * dotted quad. Caller has checked `isIPv6`, so the shape is valid; a zone
 * suffix (`%eth0`) is dropped because it does not change the address.
 */
function parseIPv6(ip: string): number[] {
  let text = ip.toLowerCase();
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);

  const toGroups = (part: string): number[] => {
    if (part === '') return [];
    const groups: number[] = [];
    for (const piece of part.split(':')) {
      if (piece.includes('.')) {
        const v4 = parseIPv4(piece);
        groups.push(Math.floor(v4 / 65536), v4 % 65536);
      } else {
        groups.push(parseInt(piece, 16));
      }
    }
    return groups;
  };

  const [head = '', tail] = text.split('::');
  const left = toGroups(head);
  if (tail === undefined) return left;
  const right = toGroups(tail);
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/** The IPv4 address held in two 16-bit groups. */
function v4From(high: number, low: number): number {
  return high * 65536 + low;
}

function isNonPublicIPv6(g: number[]): boolean {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  const firstFiveZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;

  // ::ffff:a.b.c.d (mapped) and ::a.b.c.d (compatible, which also covers
  // `::` and `::1` — both are inside 0.0.0.0/8 once read as IPv4).
  if (firstFiveZero && (g5 === 0xffff || g5 === 0)) return isNonPublicIPv4(v4From(g6, g7));
  // ::ffff:0:a.b.c.d — IPv4-translated (SIIT, RFC 6145): same embedding, one
  // group further left.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isNonPublicIPv4(v4From(g6, g7));
  }
  // 2001::/32 — Teredo. The real endpoint is an obfuscated IPv4 reached
  // through a relay we do not control; there is no provider to lose.
  if (g0 === 0x2001 && g1 === 0) return true;
  // 2001:db8::/32 — documentation.
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  // 100::/64 — discard-only.
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // fec0::/10 — site-local, deprecated but still routed inside some sites.
  if ((g0 & 0xffc0) === 0xfec0) return true;
  // 64:ff9b::/96 — NAT64: the gateway connects to the embedded IPv4.
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isNonPublicIPv4(v4From(g6, g7));
  }
  // 64:ff9b:1::/48 — local-use NAT64 (RFC 8215), never a public route.
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return true;
  // 2002::/16 — 6to4: the relay tunnels to the IPv4 in groups 1-2.
  if (g0 === 0x2002) return isNonPublicIPv4(v4From(g1, g2));
  // fe80::/10 — link-local.
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // fc00::/7 — unique local.
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // ff00::/8 — multicast.
  if ((g0 & 0xff00) === 0xff00) return true;
  return false;
}
