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

import {
  dedupeFolders,
  switchedOnRows,
  type FolderRight,
  type RightOf,
} from './service-folder-access.js';

/**
 * `mapped-drive` (review 2026-11-12 #80): a drive letter mapped in the user's
 * session — it does not exist for the service, and no grant can change that.
 */
/**
 * Review 2026-11-12 #58: exit codes of `syncvault service reconfigure`
 * (EXIT_RECONFIGURE_LEFT_STOPPED / EXIT_RECONFIGURE_ACCOUNT_NOT_RESTORED in
 * the service CLI): the switch failed and its rollback left the service
 * stopped, or the previous account is not in effect again.
 */
export const RECONFIGURE_LEFT_STOPPED_EXIT = 8;
export const RECONFIGURE_ACCOUNT_NOT_RESTORED_EXIT = 9;

/**
 * `network-share` (WP10 10d): a folder below a share registered WITH user and
 * password — reached as that user, no grant, does not block the switch.
 * `network-share-password` (review A4): the same, but the password was saved
 * under another account (DPAPI) — it must be entered again after the switch;
 * named, never blocking.
 * `network`: any other UNC folder (no registration, or no password) — blocks.
 */
export type FolderState =
  | 'granted'
  | 'needs-grant'
  | 'missing'
  | 'network'
  | 'network-share'
  | 'network-share-password'
  | 'mapped-drive';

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
   * Whether the service SID holds an Allow ACE on `folder` that gives it
   * `right` — read with the user's own rights; null when the folder does not
   * exist.
   */
  hasServiceAce: (folder: string, right: FolderRight) => Promise<boolean | null>;
  /**
   * Field feedback 2026-12 #8: the shared role table — a folder every job
   * only reads needs Read & execute. Absent: every folder needs Modify.
   */
  rightOf?: RightOf;
  /** Whether `folder` is on a drive letter mapped to a share (user session). */
  isMappedDrive?: (folder: string) => Promise<boolean>;
  /**
   * WP10 10d: `uncShareKey` from @syncvault/service/client — the lexical
   * `\\server\share` of a UNC folder. Absent: every UNC folder blocks.
   */
  shareKeyOf?: (p: string) => string | null;
}

/**
 * The share roots registered with user AND password (GET /api/network-shares),
 * and whether the hardened service account can read the password (review A4:
 * `passwordForService` false = saved under another account).
 */
function credentialedShareRoots(body: unknown): Array<{ root: string; readable: boolean }> {
  return dataArray(body).flatMap((row) => {
    if (row === null || typeof row !== 'object') return [];
    const { uncRoot, hasPassword, username, passwordForService } = row as Record<string, unknown>;
    return typeof uncRoot === 'string' &&
      hasPassword === true &&
      typeof username === 'string' &&
      username !== ''
      ? [{ root: uncRoot, readable: passwordForService !== false }]
      : [];
  });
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

/** `stored` of GET /api/settings/backup-staging, when set. */
function storedStagingFolder(body: unknown): string | null {
  if (body === null || typeof body !== 'object') return null;
  const data = (body as { data?: unknown }).data;
  if (data === null || typeof data !== 'object') return null;
  const stored = (data as { stored?: unknown }).stored;
  return typeof stored === 'string' && stored.trim() !== '' ? stored.trim() : null;
}

/**
 * Whether the switch is offered at all: only while the service runs as
 * LocalSystem — decided by /health alone (review 2026-11-12 #15: Settings
 * needs nothing more, and the full status probes every job folder).
 */
export async function hardeningOffer(getJson: HardeningDeps['getJson']): Promise<boolean> {
  const health = await getJson('/health');
  const account =
    health !== null && typeof health === 'object'
      ? (health as Record<string, unknown>)['serviceAccount']
      : undefined;
  return account === 'localsystem';
}

export async function hardeningStatus(deps: HardeningDeps): Promise<HardeningStatus> {
  if (!(await hardeningOffer(deps.getJson))) return { offer: false, folders: [] };

  // Round 3, T2: switched-on entries only, like `service reconfigure`.
  const jobRows = switchedOnRows(dataArray(await deps.getJson('/api/jobs')));
  const workflowRows = switchedOnRows(dataArray(await deps.getJson('/api/workflows')));
  const jobs = jobRows.map((j) => JSON.stringify(j));
  const workflows = workflowRows.map((w) => JSON.stringify(w));
  const rightOf =
    deps.rightOf?.({ jobs: jobRows, workflows: workflowRows }) ?? ((): FolderRight => 'modify');
  const folders: HardeningStatus['folders'] = [];
  // Review 2026-11-12 #92: a stored work folder for packed Sicherungen is
  // written by the service too. The default sits in the data dir (prepared).
  const configured = deps.collectFolders({ jobs, workflows, allowedRoots: null });
  const staging = storedStagingFolder(await deps.getJson('/api/settings/backup-staging'));
  if (staging !== null) configured.push(staging);
  const keyOf = deps.shareKeyOf;
  /** Share key → whether the service account can read its password. */
  const readyShares = new Map<string, boolean>();
  if (keyOf !== undefined && configured.some((f) => /^(\\\\|\/\/)/.test(f))) {
    for (const share of credentialedShareRoots(await deps.getJson('/api/network-shares'))) {
      const key = keyOf(share.root);
      if (key !== null) readyShares.set(key, share.readable);
    }
  }
  // F11: one entry per folder (case-insensitive) — see dedupeFolders.
  for (const folder of dedupeFolders(configured)) {
    if (/^(\\\\|\/\/)/.test(folder)) {
      // Never looked at on disk (10c): decided from the registration alone.
      const key = keyOf?.(folder) ?? null;
      const readable = key === null ? undefined : readyShares.get(key);
      folders.push({
        path: folder,
        state:
          readable === undefined
            ? 'network'
            : readable
              ? 'network-share'
              : 'network-share-password',
      });
      continue;
    }
    if (deps.isMappedDrive && (await deps.isMappedDrive(folder))) {
      folders.push({ path: folder, state: 'mapped-drive' });
      continue;
    }
    const ace = await deps.hasServiceAce(folder, rightOf(folder));
    folders.push({
      path: folder,
      state: ace === null ? 'missing' : ace ? 'granted' : 'needs-grant',
    });
  }
  return { offer: true, folders };
}
