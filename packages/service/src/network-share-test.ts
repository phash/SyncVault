// ---------------------------------------------------------------------------
// SyncVault — "Verbindung testen" for a network share (WP10 10b)
// ---------------------------------------------------------------------------
// Runs in the ENGINE process — in service mode as the service account — so
// it answers what a run will meet, not what the signed-in user can reach:
// connect (as a run does), list the root, create a uniquely named probe file
// (`wx`, never overwrites) and remove it, let go of the connection.
//
// Review A7: a connection that was there before the test (a run held it, or
// a mapping of the session) proves nothing about the password: the saved
// share's test still probes and answers `ok` with
// `already-connected-not-verified`; the unsaved test answers
// `already-connected` without touching the share (also for a competing
// connection under another user, Win32 1219).
//
// The answer carries a connect error's text (already scrubbed of the password
// by the connector) or an errno CODE — never an errno message, which embeds
// paths.
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { promises as nodeFs } from 'node:fs';
import { NetworkShareConnectError, type ShareLease } from './network-share-connect.js';

export type ShareTestResult =
  | 'ok'
  | 'auth-failed'
  | 'unreachable'
  | 'read-only'
  | 'already-connected'
  | 'secret-unreadable'
  | 'credentials-missing';

export interface ShareTestAnswer {
  result: ShareTestResult;
  detail?: string;
}

export interface ShareTestFs {
  readdir(p: string): Promise<unknown>;
  writeFile(p: string, data: string, options: { flag: 'wx' }): Promise<void>;
  unlink(p: string): Promise<void>;
}

const realFs: ShareTestFs = {
  readdir: (p) => nodeFs.readdir(p),
  writeFile: (p, data, options) => nodeFs.writeFile(p, data, options),
  unlink: (p) => nodeFs.unlink(p),
};

const DENIED = new Set(['EACCES', 'EPERM']);
const READ_ONLY = new Set(['EACCES', 'EPERM', 'EROFS']);

function codeOf(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : 'UNKNOWN';
}

const CONNECT_RESULT: Record<NetworkShareConnectError['code'], ShareTestResult> = {
  NETWORK_SHARE_AUTH_FAILED: 'auth-failed',
  NETWORK_SHARE_UNREACHABLE: 'unreachable',
  NETWORK_SHARE_SECRET_UNREADABLE: 'secret-unreadable',
  NETWORK_SHARE_CREDENTIALS_MISSING: 'credentials-missing',
};

/**
 * @param connect  connects the share with its credentials (10c: a share
 *                 without them fails there, before the filesystem is asked);
 *                 a `NetworkShareConnectError` is an answer, anything else
 *                 propagates.
 */
export async function testShareAccess(
  uncRoot: string,
  connect: () => Promise<ShareLease>,
  fs: ShareTestFs = realFs,
  options: { unsaved?: boolean } = {},
): Promise<ShareTestAnswer> {
  const unsaved = options.unsaved === true;
  let lease: ShareLease;
  try {
    lease = await connect();
  } catch (err) {
    if (err instanceof NetworkShareConnectError) {
      if (unsaved && err.win32Code === 1219) return { result: 'already-connected' };
      return { result: CONNECT_RESULT[err.code], detail: err.message };
    }
    throw err;
  }
  const reused = lease.reused === true;
  if (unsaved && reused) {
    await lease.release();
    return { result: 'already-connected' };
  }
  const ok: ShareTestAnswer = reused
    ? { result: 'ok', detail: 'already-connected-not-verified' }
    : { result: 'ok' };
  try {
    try {
      await fs.readdir(uncRoot);
    } catch (err) {
      const code = codeOf(err);
      return { result: DENIED.has(code) ? 'auth-failed' : 'unreachable', detail: code };
    }
    const probe = path.win32.join(uncRoot, `.syncvault-probe-${randomUUID()}.tmp`);
    try {
      await fs.writeFile(probe, '', { flag: 'wx' });
    } catch (err) {
      const code = codeOf(err);
      return { result: READ_ONLY.has(code) ? 'read-only' : 'unreachable', detail: code };
    }
    try {
      await fs.unlink(probe);
    } catch {
      return { result: 'ok', detail: 'probe-not-removed' };
    }
    return ok;
  } finally {
    await lease.release();
  }
}
