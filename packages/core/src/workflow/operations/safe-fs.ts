// ---------------------------------------------------------------------------
// SyncVault — path guards around filesystem preparation
// ---------------------------------------------------------------------------
// CLAUDE.md's audit A-1 rule has two halves. The first — "capture the
// canonical return value of `resolveSafePath` up-front AND use that canonical
// value for every downstream fs op" — this feature already honoured. The
// second is this module:
//
//   "Re-validate after `mkdir(..., {recursive:true})` in particular — that
//    call can resolve through a freshly-planted symlink."
//
// WHY THAT IS NOT PARANOIA. `resolveSafePath` canonicalises by realpath-ing
// the longest EXISTING ancestor and re-appending the non-existent tail. On a
// first run into a destination that does not exist yet, the final component
// is therefore LEXICAL — nothing has looked at it, because there is nothing
// there to look at. An attacker who creates that component as a directory
// junction between the validation and the `mkdir` gets the recursive `mkdir`
// to succeed on the junction, and every byte the step writes goes through it,
// outside the allowlist. Under the LocalSystem Windows Service that is an
// arbitrary-write-as-SYSTEM primitive.
//
// The guard is cheap and total: resolve, create, resolve again, and refuse if
// the answer moved.
// ---------------------------------------------------------------------------

import fs from 'node:fs/promises';
import { SyncVaultError } from '../../models/errors.js';

/**
 * Thrown when a path resolved to one place before a filesystem operation and
 * to a different place afterwards.
 *
 * Not a "try again" condition. Something changed the shape of the filesystem
 * underneath a validated path while the step was preparing to write to it,
 * and the only safe response is to write nothing.
 */
export class PathChangedError extends SyncVaultError {
  constructor(requested: string, before: string, after: string) {
    super(
      `Refusing to use "${requested}": it resolved to "${before}" before the directory was ` +
        `created and to "${after}" afterwards. Something replaced a directory on that path ` +
        'while the step was preparing it, so nothing was written.',
      'PATH_CHANGED_DURING_PREPARE',
      { requested, before, after },
    );
    this.name = 'PathChangedError';
  }
}

export interface SafeMkdirDeps {
  /**
   * The path policy. Throws for a path outside the allowlist; returns the
   * canonical (realpath-ed) form otherwise. In production this is
   * `resolveSafePath(p, { allowedRoots })`.
   */
  resolve: (p: string) => string;
  /** Creates the directory and its ancestors. In production `fs.mkdir(p, { recursive: true })`. */
  mkdir: (p: string) => Promise<void>;
}

/**
 * Validate a directory, create it, and validate it AGAIN.
 *
 * Returns the canonical path — the one every downstream fs op must use.
 *
 * The two `resolve` calls are the whole point, so neither may be optimised
 * away: the first is the policy decision, the second is the proof that the
 * decision still describes what is on disk. A mismatch means the tail was
 * replaced in between.
 */
export async function mkdirAndReverify(dir: string, deps: SafeMkdirDeps): Promise<string> {
  const before = deps.resolve(dir);
  await deps.mkdir(before);
  // A junction planted at the tail can point OUTSIDE the allowlist, in which
  // case this throws `PathNotAllowedError` and the step fails with the code
  // the UI already explains. It can also point at another ALLOWED directory,
  // which is the case the comparison below exists for — the policy would be
  // satisfied and the bytes would still land somewhere the user never chose.
  const after = deps.resolve(before);
  if (after !== before) throw new PathChangedError(dir, before, after);
  return after;
}

/**
 * Re-prove that a canonical path still resolves to itself, immediately before
 * acting on it.
 *
 * L1: `probeOnDisk` stats the canonical path and the retention loop then
 * `fs.rm`s it, and a PARENT component swapped for a junction in between
 * redirects the removal. This narrows that window to the two adjacent calls;
 * it cannot close it (no POSIX or Win32 API removes a path atomically with
 * respect to its own ancestors), and it deliberately does not pretend to.
 * What it does buy is that the long window — plan the whole retention pass,
 * then delete each decision in turn — is no longer the window.
 */
export function assertPathUnchanged(canonical: string, resolve: (p: string) => string): void {
  const again = resolve(canonical);
  if (again !== canonical) throw new PathChangedError(canonical, canonical, again);
}

/**
 * Give the finished file `staged` the name `target` — only if nothing is
 * there yet. A taken name rejects with the filesystem's own EEXIST (an
 * ErrnoException with `code: 'EEXIST'`) and leaves both files as they were.
 *
 * A hard link claims the name atomically; `staged` is removed afterwards
 * (best-effort — a leftover temp is collected later, a lost original is not
 * possible here). Some destinations have no hard links at all (exFAT / FAT32,
 * many SMB shares): there the name is RESERVED first with `open(…, 'wx')`,
 * which fails with EEXIST if anything is there, and the rename then replaces
 * a zero-byte file this function created (L6). The window does not vanish —
 * nothing renames atomically-if-absent on either platform — but taking the
 * name now requires deleting our reservation rather than merely creating a
 * file, and the ordinary collision is a clean EEXIST instead of silent loss.
 *
 * Shared by the backup artifact (`moveIntoPlace`) and the workflow copy
 * (review 2026-11-12 #105), so there is one copy of this rule.
 */
export async function claimNameExclusive(staged: string, target: string): Promise<void> {
  try {
    await fs.link(staged, target);
  } catch (err) {
    if (errnoOf(err) === 'EEXIST') throw err;
    // Closed before the rename: Windows refuses to replace a file that still
    // has an open handle.
    const reservation = await fs.open(target, 'wx');
    await reservation.close();
    try {
      await fs.rename(staged, target);
    } catch (renameErr) {
      // Our own zero-byte reservation must not stay behind as "the file" —
      // every later run would refuse the name. Removed only while it still
      // IS an empty regular file; anything else there is not ours.
      const left = await fs.lstat(target).catch(() => null);
      if (left !== null && left.isFile() && left.size === 0) {
        await fs.unlink(target).catch(() => undefined);
      }
      throw renameErr;
    }
    return;
  }
  await fs.unlink(staged).catch(() => undefined);
}

function errnoOf(err: unknown): string | undefined {
  return err instanceof Error && 'code' in err && typeof err.code === 'string'
    ? err.code
    : undefined;
}
