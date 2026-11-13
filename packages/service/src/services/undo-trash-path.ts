// ---------------------------------------------------------------------------
// SyncVault — containment in the undo-trash
// ---------------------------------------------------------------------------
// Every path an undo row names is data from the database, and a database can
// come from a restored config backup. Restore, the retention sweep and the
// job-delete cleanup all act on such a path only once it is known to lie in
// the undo-trash (review 2026-11-12 #151: the sweep and the cleanup deleted
// whatever path a row named).

import { promises as fs } from 'node:fs';
import path from 'node:path';

/** The form of a run id (`crypto.randomUUID()`), and so of a run's trash folder. */
export const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Case-folded on Windows, where `C:\\Data` and `c:\\data` are one path. */
function samePathKey(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

/** `child` lies below `root` — never `root` itself. Lexical, both resolved. */
export function isStrictlyInside(child: string, root: string): boolean {
  const c = samePathKey(path.resolve(child));
  const r = samePathKey(path.resolve(root));
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return c.startsWith(prefix) && c.length > prefix.length;
}

export type UndoBackupLocation =
  | { kind: 'ok'; path: string }
  | { kind: 'missing' }
  /**
   * `transient` (review 2026-11-12 #173): the path is inside the trash but
   * could not be looked at just now (lstat / realpath failed with something
   * other than ENOENT). The retention sweep keeps such a row and tries again;
   * a refusal by containment or link is for good.
   */
  | { kind: 'refused'; transient?: true };

/**
 * Locate an undo backup, or say why it cannot be used.
 *
 * SVC-4 (review 2026-10-03): backups are written by the executor into the
 * undo-trash (`<data dir>/undo-trash`), which is never on the user's path
 * allowlist — ProgramData is even on the denylist — so validating the backup
 * against that allowlist refused every restore in production. The authority
 * for a backup is the undo-trash itself: the path must lie inside it both
 * lexically and after resolving every link, and the file itself must not be a
 * link. A DB row pointing anywhere else is refused, never followed.
 */
export async function locateUndoBackup(
  undoDir: string | undefined,
  backupPath: string,
): Promise<UndoBackupLocation> {
  if (!undoDir) return { kind: 'refused' };
  const root = path.resolve(undoDir);
  const candidate = path.resolve(backupPath);
  if (!isStrictlyInside(candidate, root)) return { kind: 'refused' };

  let stat;
  try {
    stat = await fs.lstat(candidate);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
      ? { kind: 'missing' }
      : { kind: 'refused', transient: true };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return { kind: 'refused' };

  // A linked directory on the way in (junction, symlink) would pass the
  // lexical check above; the resolved path has to stay inside too.
  try {
    const [realRoot, realCandidate] = await Promise.all([
      fs.realpath(root),
      fs.realpath(candidate),
    ]);
    if (!isStrictlyInside(realCandidate, realRoot)) return { kind: 'refused' };
    return { kind: 'ok', path: realCandidate };
  } catch {
    return { kind: 'refused', transient: true };
  }
}
