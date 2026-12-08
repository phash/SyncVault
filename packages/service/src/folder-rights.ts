// ---------------------------------------------------------------------------
// SyncVault — which right the service account needs on a job folder
// ---------------------------------------------------------------------------
// Field feedback 2026-12 #8: `service grant` gave `NT SERVICE\syncvault.exe`
// Modify on a folder that was only the SOURCE of a backup. Least privilege:
// the account must not be able to change or delete the user's source data.
//
// The right follows the folder's ROLE across every job and workflow:
//   - read   — every use only reads it: the source of a `backup` or
//              `sync-one` job, the folder of a workflow `source` step in a
//              workflow without move / delete / delete-condition steps;
//   - modify — any use writes it: a job destination, both sides of a
//              `sync-two` job, a workflow destination / copy / move /
//              pack / backup / retention target, the sources of a workflow
//              that moves or deletes, and anything not recognised.
// Verified in core (2026-12): one-way jobs write only into the destination
// (executor temp files, `deleteOrphans`, undo trash moves out of the
// destination; the undo trash itself lives in the data dir), reverse copies
// exist only for `sync-two`.
//
// A grant is inherited below the folder (`(OI)(CI)`), so a folder gets
// Modify when any folder that needs Modify is that folder or lies below it
// (review B2): RX on a parent would otherwise be what a child destination
// inherits. RX is granted additively (`windows-acl.ts`), so it never strips a
// Modify a folder already holds.
//
// A folder no job or workflow names gets Modify, as before. Unsure means
// Modify: a backup that cannot write is a failed backup. ONE table — the
// CLI, `service reconfigure` and the desktop app all ask this module.
// ---------------------------------------------------------------------------

import path from 'node:path';
import {
  grantsModify,
  grantsReadExecute,
  type AclReport,
  type FolderRight,
} from './windows-acl.js';

export type { FolderRight } from './windows-acl.js';

/** Folder key → right, keys from {@link folderRightKey}. */
export type FolderRights = ReadonlyMap<string, FolderRight>;

/** Job types that only read their source. */
const ONE_WAY_JOB_TYPES: ReadonlySet<string> = new Set(['backup', 'sync-one']);

/** Workflow steps that change files in the folder a `source` step read. */
const SOURCE_WRITING_STEPS: ReadonlySet<string> = new Set(['move', 'delete', 'delete-condition']);

/** Config keys of workflow steps that name a local folder. */
const PATH_KEYS: ReadonlySet<string> = new Set([
  'path',
  'localPath',
  'destPath',
  'destDir',
  'destination',
]);

/** Case-insensitive, resolved, no trailing separator (Windows paths). */
export function folderRightKey(folder: string): string {
  return path.win32.resolve(folder).toLowerCase();
}

export interface FolderRightSources {
  /**
   * Jobs as the API returns them or as stored (`source` / `destination`
   * may be JSON text).
   */
  jobs: readonly unknown[];
  /** Workflows as `{ steps }`, a bare steps array, or either as JSON text. */
  workflows: readonly unknown[];
}

function parsed(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Every string under a path key in `value`, at any depth. */
function pathsIn(value: unknown, key?: string, out: string[] = []): string[] {
  if (typeof value === 'string') {
    if (key !== undefined && PATH_KEYS.has(key) && value.trim() !== '') out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) pathsIn(item, undefined, out);
  } else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) pathsIn(v, k, out);
  }
  return out;
}

/**
 * Every folder `sources` names, as spelled in the first entry that names it,
 * once per {@link folderRightKey}. Field feedback 2026-12 (WP7): the folders
 * of migrated desktop jobs, checked against the service's allowlist.
 */
export function foldersNamed(sources: FolderRightSources): string[] {
  const seen = new Map<string, string>();
  visitFolders(sources, (folder) => {
    const key = folderRightKey(folder);
    if (!seen.has(key)) seen.set(key, folder);
  });
  return [...seen.values()];
}

/** The right each folder named by `sources` needs. Written anywhere wins. */
export function folderRights(sources: FolderRightSources): Map<string, FolderRight> {
  const rights = new Map<string, FolderRight>();
  visitFolders(sources, (folder, right) => {
    const key = folderRightKey(folder);
    if (right === 'modify' || rights.get(key) === undefined) rights.set(key, right);
  });
  return rights;
}

/** Calls `use` for every folder `sources` names, with the right that use needs. */
function visitFolders(
  sources: FolderRightSources,
  visit: (folder: string, right: FolderRight) => void,
): void {
  const use = (folder: unknown, right: FolderRight): void => {
    if (typeof folder !== 'string' || folder.trim() === '') return;
    visit(folder, right);
  };
  for (const raw of sources.jobs) {
    const job = record(parsed(raw));
    const sourceRight: FolderRight =
      typeof job['type'] === 'string' && ONE_WAY_JOB_TYPES.has(job['type']) ? 'read' : 'modify';
    use(record(parsed(job['source']))['path'], sourceRight);
    use(record(parsed(job['destination']))['path'], 'modify');
  }
  for (const raw of sources.workflows) {
    const workflow = parsed(raw);
    const steps = Array.isArray(workflow) ? workflow : record(workflow)['steps'];
    if (!Array.isArray(steps)) continue;
    const writesSources = steps.some((step) =>
      SOURCE_WRITING_STEPS.has(String(record(step)['type'])),
    );
    for (const step of steps) {
      const st = record(step);
      const right: FolderRight = st['type'] === 'source' && !writesSources ? 'read' : 'modify';
      for (const folder of pathsIn(st['config'])) use(folder, right);
    }
  }
}

/**
 * Whether a job or workflow writes into `folder` or a folder below it — the
 * folders `service grant --read-only` refuses (review B2).
 */
export function writtenByJobs(folder: string, rights: FolderRights): boolean {
  return writtenAtOrBelow(folderRightKey(folder), rights);
}

/** Whether a folder at or below `key` needs Modify (review B2). */
function writtenAtOrBelow(key: string, rights: FolderRights): boolean {
  const prefix = key.endsWith('\\') ? key : `${key}\\`;
  for (const [k, right] of rights) {
    if (right === 'modify' && (k === key || k.startsWith(prefix))) return true;
  }
  return false;
}

/**
 * The right to grant on `folder`: Modify when it or any folder below it is
 * written (the grant is inherited there); Modify for a folder no job names.
 */
export function rightFor(folder: string, rights: FolderRights): FolderRight {
  const key = folderRightKey(folder);
  if (writtenAtOrBelow(key, rights)) return 'modify';
  return rights.get(key) ?? 'modify';
}

/** Whether `ace` already gives the service account `right` (inherited). */
export function grantsFolderRight(ace: AclReport['aces'][number], right: FolderRight): boolean {
  return right === 'read' ? grantsReadExecute(ace) : grantsModify(ace);
}

/** Why a folder got its right — printed by `service grant`. */
export function rightReason(folder: string, rights: FolderRights): string {
  const key = folderRightKey(folder);
  const right = rights.get(key);
  if (right !== 'modify' && writtenAtOrBelow(key, rights)) {
    return 'a job or workflow writes into a folder below it (it inherits this grant)';
  }
  if (right === 'read') return 'every job and workflow only reads it';
  if (right === 'modify') return 'a job or workflow writes into it';
  return 'no job or workflow uses it yet';
}
