// ---------------------------------------------------------------------------
// SyncVault — plain UNC paths (WP10, network shares)
// ---------------------------------------------------------------------------
// The one parser for `\\server\share\…`. Pure string logic — no filesystem,
// no network — so it runs before anything could make the machine account
// authenticate against a server (SEC-7), and identically on every host.
//
// Accepted: exactly two leading BACKSLASHES, a sane server name (host name,
// NetBIOS name, IPv4, or the `…ipv6-literal.net` form Windows uses for IPv6
// in UNC), a share name, and a tail without alternate data streams or
// trailing-dot/space aliases. Refused: device namespaces (`\\?\`, `\\.\`),
// the administrative shares (`C$`, `ADMIN$`, `IPC$`, `PRINT$`), and every
// other spelling (`//server/share`, `\/server`, …) — one form to compare.
//
// Comparison key: server and share lower-cased (SMB names are
// case-insensitive), the tail too (NTFS / SMB folders are case-insensitive).
// ---------------------------------------------------------------------------

import path from 'node:path';

export type UncRefusal =
  | 'not-unc'
  | 'device-path'
  | 'bad-server'
  | 'bad-share'
  | 'admin-share'
  | 'bad-segment';

export interface UncPath {
  server: string;
  share: string;
  /** `\\server\share`, as written (display form), no trailing separator. */
  root: string;
  /** `root` lower-cased: the comparison key of the share. */
  key: string;
  /** The whole path, normalised (`path.win32`), no trailing separator. */
  path: string;
}

export type UncParse = { ok: true; value: UncPath } | { ok: false; reason: UncRefusal };

/** One DNS / NetBIOS label: letters, digits, `_`, inner `-`. */
const LABEL = /^[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?$/;
/** Characters no share name and no path segment may hold. */
// eslint-disable-next-line no-control-regex
const RESERVED = /[\u0000-\u001f<>:"/\\|?*]/;
const ADMIN_SHARES = /^(?:[A-Za-z]\$|admin\$|ipc\$|print\$)$/i;

function validServer(server: string): boolean {
  if (server === '' || server.length > 253) return false;
  return server.split('.').every((label) => LABEL.test(label));
}

function validSegment(segment: string): boolean {
  return (
    segment !== '' &&
    segment.length <= 255 &&
    !RESERVED.test(segment) &&
    !segment.endsWith('.') &&
    !segment.endsWith(' ')
  );
}

/**
 * Parses a plain UNC path. Never throws, never touches the disk or network.
 */
export function parseUncPath(input: string): UncParse {
  if (typeof input !== 'string' || !input.startsWith('\\\\')) {
    return { ok: false, reason: 'not-unc' };
  }
  const third = input.charAt(2);
  if (third === '?' || third === '.' || third === '/') {
    // `\\?\`, `\\.\` and `\\/` (a mixed spelling) — never a share.
    return { ok: false, reason: third === '/' ? 'not-unc' : 'device-path' };
  }
  if (input.includes('\0')) return { ok: false, reason: 'bad-segment' };

  // Server and share from the RAW input: `path.win32.normalize` would turn a
  // malformed prefix (`\\\data`) into something else before it is judged.
  const raw = input.slice(2).replace(/\//g, '\\');
  const parts = raw.split('\\');
  const server = parts[0] ?? '';
  if (!validServer(server)) return { ok: false, reason: 'bad-server' };
  const share = parts[1] ?? '';
  if (ADMIN_SHARES.test(share)) return { ok: false, reason: 'admin-share' };
  if (!validSegment(share) || share.length > 80) return { ok: false, reason: 'bad-share' };

  // The tail, normalised: `..` collapses and never climbs above the share
  // (it is the root of `path.win32`'s UNC form).
  const normalised = path.win32.normalize(`\\\\${server}\\${share}\\${parts.slice(2).join('\\')}`);
  const root = `\\\\${server}\\${share}`;
  const tail = normalised
    .slice(root.length)
    .split('\\')
    .filter((s) => s !== '');
  if (!tail.every(validSegment)) return { ok: false, reason: 'bad-segment' };
  const full = tail.length === 0 ? root : `${root}\\${tail.join('\\')}`;
  return {
    ok: true,
    value: { server, share, root, key: root.toLowerCase(), path: full },
  };
}

/** {@link parseUncPath} for the ROOT of a share: nothing below it. */
export function parseUncRoot(
  input: string,
): { ok: true; value: UncPath } | { ok: false; reason: UncRefusal | 'below-share' } {
  const parsed = parseUncPath(input);
  if (!parsed.ok) return parsed;
  if (parsed.value.path !== parsed.value.root) return { ok: false, reason: 'below-share' };
  return parsed;
}

/**
 * True when `child` is `root` or lies below it, both plain UNC paths.
 * Lexical and case-insensitive — no network I/O.
 */
export function isUncPathWithin(child: string, root: string): boolean {
  const c = parseUncPath(child);
  const r = parseUncPath(root);
  if (!c.ok || !r.ok) return false;
  const childKey = c.value.path.toLowerCase();
  const rootKey = r.value.path.toLowerCase();
  return childKey === rootKey || childKey.startsWith(`${rootKey}\\`);
}

/** The registered share `p` lies under, if any. */
export function findShareFor<T extends { uncRoot: string }>(
  p: string,
  shares: readonly T[],
): T | undefined {
  return shares.find((share) => isUncPathWithin(p, share.uncRoot));
}
