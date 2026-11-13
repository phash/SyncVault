// ---------------------------------------------------------------------------
// SyncVault — offer the switch to the virtual service account ("Dienst härten")
// ---------------------------------------------------------------------------
// Owner decision 2026-10-03: an update leaves an existing service on
// LocalSystem; the switch to NT SERVICE\syncvault.exe is offered here, once
// nothing would break. This lists every job folder and whether the service
// account can already reach it, so the user can grant what is missing and
// then run the (elevated) `syncvault service reconfigure`, which itself
// refuses to switch while a folder is still not ready.
// ---------------------------------------------------------------------------

import { dedupeFolders } from './service-folder-access.js';

/**
 * `mapped-drive` (review 2026-11-12 #80): a drive letter mapped in the user's
 * session — it does not exist for the service, and no grant can change that.
 */
export type FolderState = 'granted' | 'needs-grant' | 'missing' | 'network' | 'mapped-drive';

export interface HardeningStatus {
  /** True while the service runs as LocalSystem and the switch is possible. */
  offer: boolean;
  folders: Array<{ path: string; state: FolderState }>;
}

export interface HardeningDeps {
  /** GET a service API path with the verified client token; null on failure. */
  getJson: (path: string) => Promise<unknown>;
  collectFolders: (sources: {
    jobs: readonly string[];
    workflows: readonly string[];
    allowedRoots: string | null;
  }) => string[];
  /**
   * Whether the service SID holds an Allow ACE on `folder` — read with the
   * user's own rights; null when the folder does not exist.
   */
  hasServiceAce: (folder: string) => Promise<boolean | null>;
  /** Whether `folder` is on a drive letter mapped to a share (user session). */
  isMappedDrive?: (folder: string) => Promise<boolean>;
}

function dataArray(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  if (
    body !== null &&
    typeof body === 'object' &&
    Array.isArray((body as { data?: unknown }).data)
  ) {
    return (body as { data: unknown[] }).data;
  }
  return [];
}

export async function hardeningStatus(deps: HardeningDeps): Promise<HardeningStatus> {
  const health = await deps.getJson('/health');
  const account =
    health !== null && typeof health === 'object'
      ? (health as Record<string, unknown>)['serviceAccount']
      : undefined;
  if (account !== 'localsystem') return { offer: false, folders: [] };

  const jobs = dataArray(await deps.getJson('/api/jobs')).map((j) => JSON.stringify(j));
  const workflows = dataArray(await deps.getJson('/api/workflows')).map((w) => JSON.stringify(w));
  const folders: HardeningStatus['folders'] = [];
  // F11: one entry per folder (case-insensitive) — see dedupeFolders.
  for (const folder of dedupeFolders(
    deps.collectFolders({ jobs, workflows, allowedRoots: null }),
  )) {
    if (/^(\\\\|\/\/)/.test(folder)) {
      folders.push({ path: folder, state: 'network' });
      continue;
    }
    if (deps.isMappedDrive && (await deps.isMappedDrive(folder))) {
      folders.push({ path: folder, state: 'mapped-drive' });
      continue;
    }
    const ace = await deps.hasServiceAce(folder);
    folders.push({
      path: folder,
      state: ace === null ? 'missing' : ace ? 'granted' : 'needs-grant',
    });
  }
  return { offer: true, folders };
}
