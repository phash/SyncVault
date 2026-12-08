// ---------------------------------------------------------------------------
// SyncVault — the folder check before a save
// ---------------------------------------------------------------------------
// One check for the simple job builder and the advanced editor (review
// 2026-11-12 (3) #13: the editor saved folders that were never granted, and
// every run then failed with PATH_NOT_ALLOWED). The service decides
// (`POST /api/settings/allowed-roots/check`), never the renderer. A folder the
// user PICKED in the folder dialog is granted here — the pick is the consent —
// with the full list (`grantFolder`); a typed one never is.
// ---------------------------------------------------------------------------

import type { PathCheck, ServiceApi } from '../hooks/useServiceApi.js';
import { grantFolder } from '../hooks/folder-access.js';

export type FolderCheckApi = Pick<
  ServiceApi,
  'checkPath' | 'fetchAllowedRoots' | 'saveAllowedRoots'
>;

/** The service's verdict on `folder`, after granting it if it was picked. */
export async function checkFolderForSave(
  api: FolderCheckApi,
  folder: string,
  picked: ReadonlySet<string>,
): Promise<PathCheck> {
  const check = await api.checkPath(folder);
  if (check.status !== 'not-allowed' || !picked.has(folder)) return check;
  try {
    await grantFolder(api, folder);
  } catch {
    // The notice under the field tried the same grant and names why it
    // failed (e.g. a full list); the save stops on the refusal below.
    return check;
  }
  return api.checkPath(folder);
}

/**
 * The text key for a folder the save must stop on, or `null` when the folder
 * may be saved (allowed, or the check could not be made — the engine
 * enforces the policy either way).
 */
export function folderCheckErrorKey(check: PathCheck): string | null {
  switch (check.status) {
    case 'unreachable':
      // #0: the drive did not reply; saving would only be refused.
      return 'simpleJob.error.driveUnreachable';
    case 'denied':
      if (check.reason !== 'network-path') return 'simpleJob.error.folderDenied';
      // WP10 10c: an unregistered share names Netzwerkfreigaben as the way out.
      return check.hint === 'register-share'
        ? 'simpleJob.error.networkShareNotRegistered'
        : 'simpleJob.error.networkPath';
    case 'not-allowed':
      return 'simpleJob.error.folderNotGranted';
    default:
      return null;
  }
}
