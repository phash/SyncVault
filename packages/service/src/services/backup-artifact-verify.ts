// ---------------------------------------------------------------------------
// SyncVault — re-check a recorded Sicherung archive (review 2026-11-12 #98)
// ---------------------------------------------------------------------------
// A packed Sicherung records the SHA-256 of the archive as it was read back
// from the destination (`backup_artifacts.sha256`). Until now nothing ever
// read it again: a NAS that lost blocks, or a tool that replaced the file,
// stayed invisible until the day of the restore.
//
// Only a row of THIS workflow is read, and only through the same "is this our
// artifact" guards the retention step uses before it deletes one:
//   1. the ledger row exists and belongs to the workflow,
//   2. the canonical path lies inside the recorded destination folder and the
//      runtime allowlist, and the leaf is no link (`resolveSafeReadPath`),
//   3. the file name starts with the recorded prefix,
//   4. what is on disk is still a regular file (else: missing),
//   5. the handle that is hashed is the file that was checked (dev + ino).
// ---------------------------------------------------------------------------

import { constants as fsConstants, promises as fs } from 'node:fs';
import type { Stats } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { resolveSafeReadPath } from '@syncvault/core';
import type { BackupArtifact } from '@syncvault/core';
import { BACKUP_VERIFY_FS_TIMEOUT_MS, BACKUP_VERIFY_IDLE_TIMEOUT_MS } from '../constants.js';

export type ArtifactVerifyResult = 'match' | 'mismatch' | 'missing' | 'size-mismatch';

export type ArtifactVerifyOutcome =
  | { kind: 'result'; result: ArtifactVerifyResult }
  | { kind: 'refused'; status: 403 | 404 | 409 | 503; code: string };

/** Follow-up of #98: the destination did not answer in time. */
const UNREACHABLE: ArtifactVerifyOutcome = { kind: 'refused', status: 503, code: 'unreachable' };

const TIMED_OUT = Symbol('timed-out');

/**
 * `p`, or {@link TIMED_OUT} after `ms`. The fs call cannot be cancelled — it
 * keeps its pool thread until the OS gives up — but the caller (and the
 * verify gate it holds) is released. A value that arrives late goes to
 * `onLate` (a handle is closed there, never leaked).
 */
async function withDeadline<T>(
  p: Promise<T>,
  ms: number,
  onLate?: (value: T) => void,
): Promise<T | typeof TIMED_OUT> {
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve(TIMED_OUT);
    }, ms);
    timer.unref();
  });
  p.then(
    (value) => {
      if (timedOut) onLate?.(value);
    },
    () => undefined,
  );
  try {
    return await Promise.race([p, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export interface VerifyDeadlines {
  /** Each metadata step (lstat, open, stat). */
  deadlineMs?: number;
  /** The longest wait for the next chunk of the archive. */
  idleMs?: number;
}

const MISSING_CODES = new Set(['ENOENT', 'ENOTDIR']);

function errnoCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

function abortError(): Error {
  return new DOMException('The verification was aborted', 'AbortError');
}

/**
 * @throws an `AbortError` when `signal` fires, and the errno error of a read
 *         that failed for any reason other than "not there".
 */
export async function verifyBackupArtifact(
  row: BackupArtifact | null,
  workflowId: string,
  allowedRoots: string[],
  signal: AbortSignal,
  {
    deadlineMs = BACKUP_VERIFY_FS_TIMEOUT_MS,
    idleMs = BACKUP_VERIFY_IDLE_TIMEOUT_MS,
  }: VerifyDeadlines = {},
): Promise<ArtifactVerifyOutcome> {
  if (row === null || row.workflowId !== workflowId) {
    return { kind: 'refused', status: 404, code: 'not-found' };
  }
  if (row.kind !== 'archive' || row.sha256 === null || row.sha256 === '') {
    return { kind: 'refused', status: 409, code: 'not-verifiable' };
  }

  let canonical: string;
  try {
    canonical = resolveSafeReadPath(row.path, { allowedRoots, root: row.destDir });
  } catch {
    return { kind: 'refused', status: 403, code: 'PATH_POLICY' };
  }
  if (!path.basename(row.path).startsWith(row.namePrefix)) {
    return { kind: 'refused', status: 409, code: 'not-our-artifact' };
  }

  let checked: Stats;
  try {
    const st = await withDeadline(fs.lstat(canonical), deadlineMs);
    if (st === TIMED_OUT) return UNREACHABLE;
    checked = st;
  } catch (err) {
    if (MISSING_CODES.has(errnoCode(err) ?? '')) return { kind: 'result', result: 'missing' };
    throw err;
  }
  // Something of another kind at the recorded name: the archive is gone.
  if (!checked.isFile()) return { kind: 'result', result: 'missing' };
  if (signal.aborted) throw abortError();

  // O_NOFOLLOW where the platform has it; the dev/ino check below is what
  // holds on Windows.
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: fs.FileHandle;
  try {
    const opened = await withDeadline(fs.open(canonical, flags), deadlineMs, (late) => {
      void late.close().catch(() => undefined);
    });
    if (opened === TIMED_OUT) return UNREACHABLE;
    handle = opened;
  } catch (err) {
    if (MISSING_CODES.has(errnoCode(err) ?? '')) return { kind: 'result', result: 'missing' };
    throw err;
  }
  // A handle with a hung operation is closed in the background: `close()`
  // waits for pending operations, and awaiting it would hold the gate again.
  let stalled = false;
  try {
    const opened = await withDeadline(handle.stat(), deadlineMs);
    if (opened === TIMED_OUT) {
      stalled = true;
      return UNREACHABLE;
    }
    if (!opened.isFile() || opened.dev !== checked.dev || opened.ino !== checked.ino) {
      return { kind: 'refused', status: 409, code: 'artifact-changed' };
    }
    if (opened.size !== row.size) return { kind: 'result', result: 'size-mismatch' };

    const hash = createHash('sha256');
    const stream = handle.createReadStream({ autoClose: false });
    const onAbort = (): void => {
      stream.destroy(abortError());
    };
    // No chunk for `idleMs`: the share stopped answering mid-read.
    let idle: NodeJS.Timeout | undefined;
    const armIdle = (): void => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        stalled = true;
        stream.destroy(new Error('The destination stopped answering'));
      }, idleMs);
      idle.unref();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      if (signal.aborted) throw abortError();
      armIdle();
      for await (const chunk of stream) {
        armIdle();
        hash.update(chunk as Buffer);
      }
    } catch (err) {
      if (stalled && !signal.aborted) return UNREACHABLE;
      throw err;
    } finally {
      clearTimeout(idle);
      signal.removeEventListener('abort', onAbort);
      stream.destroy();
    }
    const actual = hash.digest('hex');
    return {
      kind: 'result',
      result: actual === row.sha256.toLowerCase() ? 'match' : 'mismatch',
    };
  } finally {
    if (stalled) void handle.close().catch(() => undefined);
    else await handle.close();
  }
}
