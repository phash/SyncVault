// ---------------------------------------------------------------------------
// SyncVault — service-mode pairing (SVC-6 / SEC-10, review 2026-10-03)
// ---------------------------------------------------------------------------
// In service mode the master token lives in the service database, which only
// SYSTEM and Administrators can read. A standard user's desktop app gets its
// OWN client token through `syncvault service pair`, run elevated once with an
// administrator's consent:
//
//   1. The CLI (elevated) proves the listener on 7432 is the real service
//      (`verifyServiceIdentity`), then asks it for a client token.
//   2. It writes the token to `%ProgramData%\SyncVault-pairing\<SID>.json`.
//      NOT to a path the requesting user chooses: an elevated write to a
//      user-controlled path is a file-creation primitive for that user (one
//      junction, and the administrator writes wherever the user likes). The
//      pairing directory is administrator-only with a protected ACL, so no
//      link can be planted in it; the file itself is readable and deletable
//      by the target user only.
//   3. The app reads it, keeps it encrypted (Electron safeStorage / DPAPI) and
//      deletes the file.
// ---------------------------------------------------------------------------

import crypto from 'node:crypto';
import path from 'node:path';
import { challengeMac } from './auth-mac.js';
import {
  isLockedDown,
  isUserSid,
  SID_ADMINISTRATORS,
  SecurityUnreadableError,
  SID_LOCAL_SYSTEM,
  type AclReport,
} from './windows-acl.js';

// The SID shape check lives with the other ACL building blocks so auth.ts can
// use it without importing this module (which imports auth.ts).
export { isUserSid };

/** `%ProgramData%\SyncVault-pairing` — administrator-only. */
export function pairingDir(env: NodeJS.ProcessEnv = process.env): string {
  const programData = env['ProgramData'];
  const base =
    programData !== undefined && /^[A-Za-z]:\\/.test(programData) ? programData : 'C:\\ProgramData';
  return path.win32.join(base, 'SyncVault-pairing');
}

/** Where the pairing for `sid` is handed over. Throws for a non-user SID. */
export function pairingFilePath(sid: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!isUserSid(sid)) throw new Error(`Not a user account SID: ${sid}`);
  return path.win32.join(pairingDir(env), `${sid}.json`);
}

/** Owners an administrator-created entry has: SYSTEM or Administrators. */
const ADMIN_OWNERS: ReadonlySet<string> = new Set([
  SID_LOCAL_SYSTEM.slice(1),
  SID_ADMINISTRATORS.slice(1),
]);

/** What `prepareAdminOnlyDir` needs; the CLI wires the real filesystem + PowerShell. */
export interface AdminOnlyDirDeps {
  exists: (p: string) => boolean;
  /** Create `dir` WITH its protected ACL in one call (createProtectedDirectoryScript). */
  createProtected: (dir: string) => void;
  /** Re-apply the protected ACL to an existing `dir` (protectedDirectoryAclScript). */
  reapplyAcl: (dir: string) => void;
  isLink: (p: string) => boolean;
  realpath: (p: string) => string;
  securityOf: (p: string) => AclReport | null;
  /** Why the last `securityOf(p)` was null (`timeout`, …), when known. */
  securityFailure?: (p: string) => string | null;
}

/** What `preparePairingDir` needs on top of {@link AdminOnlyDirDeps}. */
export interface PairingDirDeps extends AdminOnlyDirDeps {
  /** Full paths of the entries in `dir`. */
  list: (dir: string) => string[];
  /** Remove one entry (a link itself, never its target). Throws on failure. */
  remove: (p: string) => void;
}

/**
 * Make `dir` an administrator-only folder, or throw: a missing folder is
 * created with its protected ACL in one call; an existing one must not be or
 * pass through a link, must be owned by SYSTEM/Administrators, and is
 * re-locked if it is not protected. Shared by the pairing hand-over folder
 * and the uninstall backup (#115).
 */
/**
 * Review 2026-11-12 #163: an administrator-only folder that someone else
 * owns — typically created first by a standard user, which blocks pairing
 * (or the uninstall backup) for everyone. Never taken over automatically:
 * re-owning a folder a user planted, with what is in it, would cross the
 * privilege boundary. The message names the folder and the remedy.
 */
export class ForeignOwnedAdminDirError extends Error {
  constructor(
    readonly dir: string,
    readonly owner: string | null,
  ) {
    super(
      `${dir} is owned by ${owner ?? 'an unreadable owner'}, not by Administrators — another ` +
        `user created it. Delete it as an administrator (rmdir /s "${dir}") or take ownership ` +
        `(icacls "${dir}" /setowner *S-1-5-32-544 /L), then run this again.`,
    );
    this.name = 'ForeignOwnedAdminDirError';
  }
}

export function prepareAdminOnlyDir(dir: string, deps: AdminOnlyDirDeps): void {
  if (!deps.exists(dir)) deps.createProtected(dir);
  if (deps.isLink(dir)) throw new Error(`${dir} is a link`);
  if (deps.realpath(dir).toLowerCase() !== path.win32.resolve(dir).toLowerCase()) {
    throw new Error(`${dir} passes through a link`);
  }
  const allowed = [...ADMIN_OWNERS];
  let security = deps.securityOf(dir);
  // An owner that could not be read is a failure of its own — telling the
  // user "another user created it, delete it" would name the wrong remedy.
  if (security === null)
    throw new SecurityUnreadableError(dir, deps.securityFailure?.(dir) ?? null);
  if (!ADMIN_OWNERS.has(security.owner)) {
    throw new ForeignOwnedAdminDirError(dir, security.owner);
  }
  if (!isLockedDown(security, allowed)) {
    deps.reapplyAcl(dir);
    security = deps.securityOf(dir);
    if (security === null)
      throw new SecurityUnreadableError(dir, deps.securityFailure?.(dir) ?? null);
    if (!isLockedDown(security, allowed)) {
      throw new Error(`${dir} could not be protected (administrators only)`);
    }
  }
}

/**
 * Make the pairing folder safe to write a token into (F8). Returns the
 * entries it removed.
 *
 * `mkdirSync` left it, until a Set-Acl a second later, with ProgramData's
 * inherited `Users:(CI)(WD,AD)` — long enough for a standard user to plant a
 * `<victim SID>.json` carrying a token of their own, which the victim's app
 * would then use to "verify" a listener the planter controls. So: a missing
 * folder is created with its ACL in one call; an existing one must not be or
 * pass through a link, must be owned by SYSTEM/Administrators, and is
 * re-locked if it is not protected; and every entry that SYSTEM or
 * Administrators did not create — or that is a link — is removed.
 */
export function preparePairingDir(dir: string, deps: PairingDirDeps): string[] {
  prepareAdminOnlyDir(dir, deps);
  const removed: string[] = [];
  for (const entry of deps.list(dir)) {
    const entrySecurity = deps.isLink(entry) ? null : deps.securityOf(entry);
    // VM smoke before 0.12.0: an owner that could not be read (timeout) is
    // neither trusted nor deleted — a real hand-over file must not vanish.
    if (!deps.isLink(entry) && entrySecurity === null) {
      throw new SecurityUnreadableError(entry, deps.securityFailure?.(entry) ?? null);
    }
    if (entrySecurity !== null && ADMIN_OWNERS.has(entrySecurity.owner)) continue;
    deps.remove(entry);
    removed.push(entry);
  }
  return removed;
}

/**
 * icacls arguments for the hand-over file: the target user may read and
 * delete it (`M` — see below), SYSTEM and Administrators keep full control,
 * nothing is inherited. No `(OI)(CI)` — it is a file.
 */
export function pairingFileAclArgs(file: string, sid: string): string[] {
  if (!isUserSid(sid)) throw new Error(`Not a user account SID: ${sid}`);
  return [
    file,
    '/inheritance:r',
    '/grant:r',
    // Modify on this one file: the user must be able to DELETE it, and
    // Node's unlink on Windows also needs write-attributes — with only
    // (R,D) the delete failed silently and the plaintext token stayed.
    `*${sid}:(M)`,
    `${SID_LOCAL_SYSTEM}:F`,
    `${SID_ADMINISTRATORS}:F`,
    '/Q',
  ];
}

/** What the hand-over file contains. */
export interface PairingRecord {
  clientId: string;
  token: string;
  createdAt: string;
}

export function parsePairingRecord(raw: string): PairingRecord | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== 'object') return null;
    const v = value as Record<string, unknown>;
    return typeof v['clientId'] === 'string' &&
      typeof v['token'] === 'string' &&
      typeof v['createdAt'] === 'string'
      ? { clientId: v['clientId'], token: v['token'], createdAt: v['createdAt'] }
      : null;
  } catch {
    return null;
  }
}

/**
 * The outcome of the identity challenge. ONLY `verified` permits sending the
 * token; every other verdict means "do not send it", and differs only in what
 * the user is told (and whether a later retry may help: `unreachable`).
 */
export type IdentityVerdict = 'verified' | 'mismatch' | 'unknown-client' | 'unreachable';

/** How long the identity challenge may take before it counts as unanswered. */
export const IDENTITY_TIMEOUT_MS = 5_000;

/**
 * Ask the listener on `baseUrl` to prove it holds `token`, before sending it.
 *
 * A process squatting on port 7432 while the service is stopped would
 * otherwise receive the token of whoever talks to it first (SEC-10). The
 * service answers with an HMAC over our random nonce, keyed with the hash of
 * the token — which it stores, and a squatter does not have.
 */
export async function verifyServiceIdentity(
  baseUrl: string,
  clientId: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<IdentityVerdict> {
  const nonce = crypto.randomBytes(32).toString('hex');
  // A listener that accepts the connection and then says nothing must not
  // hold the caller (the app's start, its link, its token) for minutes. A
  // timeout is "could not ask" — never a verdict that releases a token.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), IDENTITY_TIMEOUT_MS);
  try {
    let res: Response;
    try {
      res = await fetchImpl(
        `${baseUrl}/auth/challenge?client=${encodeURIComponent(clientId)}&nonce=${nonce}`,
        { redirect: 'error', signal: abort.signal },
      );
    } catch {
      return 'unreachable';
    }
    if (res.status === 404) return 'unknown-client';
    // Rate limited is "could not ask (yet)", not "an impostor": any local
    // process can flood the challenge into 429s, and reading that as a
    // mismatch made the app show 'foreign'. Every other failure stays a
    // mismatch. Either way the token is NOT sent — see IdentityVerdict.
    if (res.status === 429) return 'unreachable';
    if (!res.ok) return 'mismatch';
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      // Out of time while reading the body: not answered, not an impostor.
      return abort.signal.aborted ? 'unreachable' : 'mismatch';
    }
    return macVerdict(body, token, nonce);
  } finally {
    clearTimeout(timer);
  }
}

function macVerdict(body: unknown, token: string, nonce: string): IdentityVerdict {
  const mac =
    body !== null && typeof body === 'object'
      ? (body as Record<string, unknown>)['mac']
      : undefined;
  if (typeof mac !== 'string') return 'mismatch';
  const expected = Buffer.from(challengeMac(token, nonce), 'utf8');
  const actual = Buffer.from(mac, 'utf8');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual)
    ? 'verified'
    : 'mismatch';
}
