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
