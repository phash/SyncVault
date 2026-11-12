// ---------------------------------------------------------------------------
// SyncVault — is a sync destination present, merely missing, or unreachable?
// ---------------------------------------------------------------------------
// Review 2026-11-12 #19. A destination folder that does not exist yet is the
// normal state before the first run: it is created and everything is copied
// (regression-guarded by `14-missing-destination.spec.ts`). A destination
// that CANNOT be reached is something else — and a plain "does it exist?"
// could not tell the two apart, so an unplugged drive was planned as a first
// run and failed once per file.
//
// Async `stat` only: this runs in the Electron main process in the desktop
// app, where a synchronous call against a network drive blocks the window.
// ---------------------------------------------------------------------------

import { stat as fsStat } from 'node:fs/promises';
import { dirname } from 'node:path';

export type DestinationRootState =
  | { state: 'present' }
  | { state: 'missing' }
  | { state: 'unreachable'; reason: string };

interface StatLike {
  isDirectory(): boolean;
}

type StatFn = (p: string) => Promise<StatLike>;

function errorCode(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return 'UNKNOWN';
}

/**
 * - `present`: the folder exists.
 * - `missing`: it does not, but an existing folder above it does — it can be
 *   created.
 * - `unreachable`: the path or something above it is not a folder, answers
 *   with anything other than "not found", or nothing at all exists up to the
 *   root (on Windows: the drive letter is not there).
 */
export async function classifyDestinationRoot(
  destRoot: string,
  stat: StatFn = fsStat,
): Promise<DestinationRootState> {
  let current = destRoot;
  let first = true;
  for (;;) {
    try {
      const info = await stat(current);
      if (!info.isDirectory()) {
        return { state: 'unreachable', reason: `not a folder: ${current}` };
      }
      return first ? { state: 'present' } : { state: 'missing' };
    } catch (err) {
      const code = errorCode(err);
      if (code !== 'ENOENT') return { state: 'unreachable', reason: code };
    }
    const parent = dirname(current);
    if (parent === current) {
      return { state: 'unreachable', reason: 'no existing folder above it' };
    }
    current = parent;
    first = false;
  }
}
