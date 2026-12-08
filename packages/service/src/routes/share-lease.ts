// ---------------------------------------------------------------------------
// SyncVault — routes that touch a network share outside a run (WP10 10d)
// ---------------------------------------------------------------------------
// The rule of 10c: no filesystem call on a UNC path before a credentialed
// `New-SmbMapping` for its share succeeded in this process. A run connects
// its shares itself; a ROUTE that reaches a share folder between runs (undo
// restore onto a NAS destination, a config snapshot to the NAS, the backup
// history's existence checks, the photo organizer) takes the same lease
// first — same connector, same ref-counted registry, released in `finally`.
// A share that cannot be connected is an answer with the connector's code
// (a share without password: NETWORK_SHARE_CREDENTIALS_MISSING), never a
// lookup as the process identity.
// ---------------------------------------------------------------------------

import {
  NetworkShareConnectError,
  type NetworkShareErrorCode,
  type ShareConnector,
} from '../network-share-connect.js';

/** The client answer for a share that could not be connected. */
export interface ShareRefusal {
  /** 409: the user must act (enter the password, fix the account); 503: try again. */
  status: 409 | 503;
  body: { error: string; code: NetworkShareErrorCode };
}

export type LeaseResult<T> = { ok: true; value: T } | { ok: false; refusal: ShareRefusal };

/** The answer for a failed connect. The message names the share, never a password. */
export function shareRefusal(err: NetworkShareConnectError): ShareRefusal {
  return {
    status: err.code === 'NETWORK_SHARE_UNREACHABLE' ? 503 : 409,
    body: { error: err.message, code: err.code },
  };
}

/**
 * Runs `fn` while every registered share that `paths` lie on is connected.
 * Nothing to connect (local folders, not Windows): `fn` runs as before. The
 * lease is released after `fn` settled, also when it throws.
 */
export async function withShareLease<T>(
  connector: ShareConnector,
  paths: readonly string[],
  fn: () => Promise<T>,
): Promise<LeaseResult<T>> {
  if (!connector.needsConnect(paths)) return { ok: true, value: await fn() };
  let lease;
  try {
    lease = await connector.acquireForPaths(paths);
  } catch (err) {
    if (err instanceof NetworkShareConnectError) return { ok: false, refusal: shareRefusal(err) };
    throw err;
  }
  try {
    return { ok: true, value: await fn() };
  } finally {
    await lease.release();
  }
}
