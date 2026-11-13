// ---------------------------------------------------------------------------
// SyncVault — "Ausblenden" for the unreachable-folders notice (review #149)
// ---------------------------------------------------------------------------
// The notice above every page could not be hidden, also for a folder that
// can never be granted. The user hides it for the CURRENT set of folders; a
// changed set shows it again. A per-viewer convenience like the hardening
// "Später" — a lost entry only means the notice returns.
// ---------------------------------------------------------------------------

const STORAGE_KEY = 'sv.unreachableFolders.dismissed';

/** The folder set as one comparable key (case-insensitive, order-free). */
export function folderSetKey(folders: readonly string[]): string {
  return [...new Set(folders.map((f) => f.toLowerCase()))].sort().join('\n');
}

export function dismissedFolderSet(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export function dismissFolderSet(folders: readonly string[]): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, folderSetKey(folders));
  } catch {
    /* per-viewer convenience — nothing to do */
  }
}
