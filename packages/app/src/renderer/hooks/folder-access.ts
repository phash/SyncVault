// ---------------------------------------------------------------------------
// SyncVault — granting a folder (allowlist) from the renderer
// ---------------------------------------------------------------------------
// Shared by the folder notice under every builder field and by the builder's
// own save, so both append the same way. The renderer never decides whether a
// folder is allowed — it only asks the service (`checkPath`) and, with the
// user's consent, adds the folder to the list the service keeps.
// ---------------------------------------------------------------------------

import { ServiceApiError, type ServiceApi } from './useServiceApi.js';
import { sameFolder } from '../utils/folders.js';

/**
 * Append `p` to the allowlist. `PUT` REPLACES the whole list, so sending just
 * this folder would revoke every root the user already had — the full list
 * goes out every time.
 */
export async function grantFolder(
  api: Pick<ServiceApi, 'fetchAllowedRoots' | 'saveAllowedRoots'>,
  p: string,
): Promise<void> {
  const current = await api.fetchAllowedRoots();
  // Review 2026-11-12 #156: `d:\daten` already covers `D:\Daten`.
  const listed = current.some((root) => sameFolder(root, p));
  await api.saveAllowedRoots(listed ? current : [...current, p]);
}

/**
 * The size limit when a grant was refused because the list is full
 * (review 2026-11-12 #107), otherwise `null`.
 */
export function allowlistFullMax(err: unknown): number | null {
  if (!(err instanceof ServiceApiError) || err.code !== 'too-many-roots') return null;
  const max = err.body?.['max'];
  return typeof max === 'number' ? max : 32;
}

/**
 * Review 2026-11-12 #0: the grant was refused because the folder's drive did
 * not reply (a NAS asleep) — nothing was stored.
 */
export function isDriveUnreachable(err: unknown): boolean {
  return err instanceof ServiceApiError && err.code === 'root-unreachable';
}
