// ---------------------------------------------------------------------------
// SyncVault — folder lists shown in the service-mode notices (F11)
// ---------------------------------------------------------------------------

/**
 * One entry per folder: Windows paths are case-insensitive, and two jobs on
 * the same folder produced duplicate React keys and two checkboxes for one
 * grant. The first spelling wins.
 */
export function dedupeFolders(folders: readonly string[]): string[] {
  const seen = new Set<string>();
  return folders.filter((folder) => {
    const key = folder.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * A network share (`\\server\share`, `//server/share`). The app cannot grant
 * the service account access there — `service:grant` refuses it — so it is
 * listed without a checkbox, with an explanation.
 */
export function isUncPath(folder: string): boolean {
  return /^(\\\\|\/\/)/.test(folder);
}

/** A drive-letter or UNC path: Windows compares those case-insensitively. */
function isWindowsPath(folder: string): boolean {
  return /^[A-Za-z]:/.test(folder) || isUncPath(folder);
}

/** The comparison form of a folder for {@link sameFolder}. */
function folderKey(folder: string): string {
  if (isWindowsPath(folder)) {
    const back = folder.replace(/\//g, '\\').toLowerCase();
    // Keep the root's own separator (`d:\`); drop any other trailing one.
    return /^[a-z]:\\$/.test(back) ? back : back.replace(/\\+$/, '');
  }
  return folder.length > 1 ? folder.replace(/\/+$/, '') : folder;
}

/**
 * Review 2026-11-12 #156: do two spellings name the same folder? Only an
 * equality check for the allowlist's own entries (no duplicate row for
 * `d:\daten` and `D:\Daten`) — whether a folder is ALLOWED is still decided by
 * the service alone. Drive and UNC paths fold case and the separator; a POSIX
 * path stays case-sensitive.
 */
export function sameFolder(a: string, b: string): boolean {
  return folderKey(a) === folderKey(b);
}
