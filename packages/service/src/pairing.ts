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
import { challengeMac } from './auth.js';
import { SID_ADMINISTRATORS, SID_LOCAL_SYSTEM } from './windows-acl.js';

/**
 * A real user account SID: local or Active Directory (`S-1-5-21-…`) or
 * Microsoft Entra ID (`S-1-12-1-…`, cloud-joined machines). Well-known SIDs
 * (SYSTEM, groups) are refused: a pairing is for a person.
 */
const USER_SID = /^(S-1-5-21-\d+-\d+-\d+-\d+|S-1-12-1-\d+-\d+-\d+-\d+)$/;

export function isUserSid(sid: string): boolean {
  return USER_SID.test(sid);
}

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
  let res: Response;
  try {
    res = await fetchImpl(
      `${baseUrl}/auth/challenge?client=${encodeURIComponent(clientId)}&nonce=${nonce}`,
      { redirect: 'error' },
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
    return 'mismatch';
  }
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
