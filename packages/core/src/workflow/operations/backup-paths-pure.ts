// ---------------------------------------------------------------------------
// SyncVault — Sicherung source/destination nesting check (pure, browser-safe)
// ---------------------------------------------------------------------------
// CORE-20. A Sicherung whose destination folder lies inside one of its
// source folders packs every earlier archive into the next one: each backup
// is about the size of all previous ones together, until the disk is full.
// `createBackup` refuses to read its own destination at run time; this check
// is what lets the job builder and the save route say so BEFORE the job
// exists, so the user fixes the configuration instead of discovering it.
//
// Imports NOTHING from `node:*` (same contract as `backup-name-pure.ts`), so
// the renderer can run the exact check the service runs. It is therefore a
// LEXICAL check: it cannot see symlinks or junctions. The run-time exclusion
// in `createBackup` compares canonical paths and covers what this cannot.
// ---------------------------------------------------------------------------

/** One source root that contains (or is) the destination. */
export interface NestedBackupPathConflict {
  sourceRoot: string;
  destDir: string;
}

/**
 * Windows semantics when either side is spelled like a Windows path (drive
 * letter or UNC prefix). Decided from the input rather than from
 * `process.platform`, which does not exist in the renderer — and a path with
 * a drive letter is compared the Windows way on every host.
 */
function looksWindows(p: string): boolean {
  return /^[a-zA-Z]:([\\/]|$)/.test(p) || /^[\\/]{2}[^\\/]/.test(p);
}

/**
 * Lexically normalised, `/`-separated, without a trailing separator, with
 * `.` and `..` segments resolved; case-folded when `windows`.
 */
function normalise(p: string, windows: boolean): string {
  const unified = windows ? p.replace(/\\/g, '/') : p;
  const absolute = unified.startsWith('/');
  const out: string[] = [];
  for (const segment of unified.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      // Never climb above a drive root or `/`.
      if (out.length > 0 && !/^[a-zA-Z]:$/.test(out[out.length - 1] ?? '')) out.pop();
      continue;
    }
    out.push(segment);
  }
  const joined = (absolute ? '/' : '') + out.join('/');
  return windows ? joined.toLowerCase() : joined;
}

function isSameOrInside(child: string, parent: string): boolean {
  if (child === parent) return true;
  const prefix = parent.endsWith('/') ? parent : `${parent}/`;
  return child.startsWith(prefix);
}

/**
 * Every source root that contains — or is — the destination directory.
 * Empty array means the layout is fine.
 *
 * A source INSIDE the destination is deliberately not flagged: the archive is
 * written next to the source, never into it, so nothing grows.
 */
export function findNestedBackupPaths(
  sourceRoots: readonly string[],
  destDir: string,
): NestedBackupPathConflict[] {
  const conflicts: NestedBackupPathConflict[] = [];
  for (const sourceRoot of sourceRoots) {
    const windows = looksWindows(sourceRoot) || looksWindows(destDir);
    if (isSameOrInside(normalise(destDir, windows), normalise(sourceRoot, windows))) {
      conflicts.push({ sourceRoot, destDir });
    }
  }
  return conflicts;
}
