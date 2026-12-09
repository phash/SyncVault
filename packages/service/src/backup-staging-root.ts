// ---------------------------------------------------------------------------
// SyncVault — where packed Sicherungen are built (0.10.4 §C.1)
// ---------------------------------------------------------------------------
// One function answers "which work folder does the next packed backup use",
// for the executor (SyncEngineService) and for the settings route alike, so
// the folder the UI shows is the folder the engine uses.
//
// Defaults (owner decisions 2026-10-11):
//   - embedded app: `C:\temp` on Windows, `/tmp` elsewhere;
//   - service: `<data dir>\staging` = `%ProgramData%\SyncVault\staging` on
//     Windows — below the data directory `service install` locks down to
//     SYSTEM, Administrators and the service account. That default is
//     internal and deliberately NOT run through `FilePathPolicy`: ProgramData
//     is on the denylist precisely so no USER-SUPPLIED path can point there.
// A STORED value is user-supplied. It is re-validated on every use, and a
// value the policy refuses is reported and never used.
// ---------------------------------------------------------------------------

import path from 'node:path';
import {
  collectJobLocalPaths,
  collectWorkflowLocalPaths,
  isNetworkSharePath,
  isPathWithinRoot,
  resolveSafePath,
} from '@syncvault/core';
import { resolveDataDir } from './paths.js';
import type { Repositories } from './server.js';

/** Settings key — written only by `PUT /api/settings/backup-staging`. */
export const BACKUP_STAGING_SETTING = 'backup_staging_dir';

/** A job or Sicherung whose folder contains the requested work folder. */
export interface StagingConflict {
  id: string;
  name: string;
  kind: 'job' | 'workflow';
}

/**
 * Every job and workflow with a local path that `canonical` lies in (or is).
 * Same containment as the allowlist (`isPathWithinRoot`) — one implementation.
 */
export function findStagingConflicts(
  repos: Pick<Repositories, 'jobs' | 'workflows'>,
  canonical: string,
  isReachable: (p: string) => boolean = () => true,
): StagingConflict[] {
  // `isPathWithinRoot` dereferences `p` synchronously. A folder on a drive
  // that did not answer the probe is not asked (review 2026-11-12 #0): it
  // cannot contain a work folder that lives on an answering drive.
  const contains = (p: string): boolean => isReachable(p) && isPathWithinRoot(canonical, p);
  const conflicts: StagingConflict[] = [];
  for (const job of repos.jobs.findAll()) {
    if (collectJobLocalPaths(job).some(contains)) {
      conflicts.push({ id: job.id, name: job.name, kind: 'job' });
    }
  }
  for (const workflow of repos.workflows.findAll()) {
    if (collectWorkflowLocalPaths(workflow).some(contains)) {
      conflicts.push({ id: workflow.id, name: workflow.name, kind: 'workflow' });
    }
  }
  return conflicts;
}

export interface StagingDefaultInput {
  serviceMode: boolean;
  /** Injected by specs; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Injected by specs; defaults to `resolveDataDir()`. */
  dataDir?: string;
}

export interface StagingRootInput extends StagingDefaultInput {
  stored: string | undefined;
  /** True when a job or Sicherung created later now contains the canonical folder. */
  isInUse?: (canonical: string) => boolean;
  /** Told when a stored folder is refused; the default is used instead. */
  onIgnored?: (stored: string, err: unknown) => void;
  /**
   * From a drive probe that included `stored`: false for a path on a drive
   * that did not answer. Such a stored folder is not resolved (the policy
   * call is synchronous) and the default is used.
   */
  isReachable?: (p: string) => boolean;
}

export function defaultStagingRoot(input: StagingDefaultInput): string {
  const platform = input.platform ?? process.platform;
  if (input.serviceMode) {
    const p = platform === 'win32' ? path.win32 : path.posix;
    return p.join(input.dataDir ?? resolveDataDir(), 'staging');
  }
  return platform === 'win32' ? 'C:\\temp' : '/tmp';
}

export function resolveStagingRoot(input: StagingRootInput): string {
  const stored = input.stored?.trim() ?? '';
  if (stored !== '' && isNetworkSharePath(stored)) {
    // Never on a share, and never asked about (SEC-7): neither the drive
    // probe nor the policy may contact the server a stored value names.
    input.onIgnored?.(stored, new Error('it is a network path'));
  } else if (stored !== '' && input.isReachable?.(stored) === false) {
    input.onIgnored?.(stored, new Error('its drive did not answer'));
  } else if (stored !== '') {
    try {
      // Canonical form (audit A-1): every later fs op uses what the policy returned.
      const canonical = resolveSafePath(stored);
      if (input.isInUse?.(canonical) !== true) return canonical;
      input.onIgnored?.(stored, new Error('it lies inside a folder a job or Sicherung uses'));
    } catch (err) {
      input.onIgnored?.(stored, err);
    }
  }
  return defaultStagingRoot(input);
}
