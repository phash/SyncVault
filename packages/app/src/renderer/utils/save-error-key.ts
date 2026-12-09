// ---------------------------------------------------------------------------
// SyncVault — why a save was refused, as a text key
// ---------------------------------------------------------------------------
// One mapping for the simple job builder and the advanced editor (review
// 2026-11-12 #37: the editor always said "try again", although a refused
// configuration fails the same way on every retry). The renderer only
// translates the service's verdict; it never decides path overlap itself.
// ---------------------------------------------------------------------------

import { ServiceApiError } from '../hooks/useServiceApi.js';

const FOLDER_PATH_KEYS = new Set(['path', 'localPath', 'destDir']);

/** True when a Zod `details` list has an issue on a folder path field. */
function refusesAFolderPath(details: unknown): boolean {
  if (!Array.isArray(details)) return false;
  return details.some((issue: unknown) => {
    if (typeof issue !== 'object' || issue === null || !('path' in issue)) return false;
    const where: unknown = issue.path;
    return (
      Array.isArray(where) &&
      where.some((k: unknown) => typeof k === 'string' && FOLDER_PATH_KEYS.has(k))
    );
  });
}

/** True when a Zod `details` list has an issue inside a workflow step's config. */
function refusesAStepValue(details: unknown): boolean {
  if (!Array.isArray(details)) return false;
  return details.some((issue: unknown) => {
    if (typeof issue !== 'object' || issue === null || !('path' in issue)) return false;
    const where: unknown = issue.path;
    return Array.isArray(where) && where[0] === 'steps' && where[2] === 'config';
  });
}

/** True when a Zod `details` list refuses a pack step's archive name (#5). */
function refusesAnArchiveName(details: unknown): boolean {
  if (!Array.isArray(details)) return false;
  return details.some((issue: unknown) => {
    if (typeof issue !== 'object' || issue === null || !('path' in issue)) return false;
    const where: unknown = issue.path;
    return (
      Array.isArray(where) &&
      where[0] === 'steps' &&
      where[2] === 'config' &&
      (where[3] === 'outputName' || where[3] === 'archiveName')
    );
  });
}

/** The text key for a refused save, or `fallbackKey` when the reason is unknown. */
export function saveErrorKey(err: unknown, fallbackKey: string): string {
  if (!(err instanceof ServiceApiError)) return fallbackKey;
  if (err.code === 'nested-sync-roots') {
    const overlap = err.body?.['overlap'];
    if (overlap === 'same') return 'simpleJob.error.sameAsSource';
    if (overlap === 'source-inside-dest') return 'simpleJob.error.sourceInsideDest';
    // Review 2026-11-12 #119: only a sync JOB is refused this way — the
    // Sicherung's wording ("backs up the previous Sicherung") did not fit.
    return 'simpleJob.error.syncDestInsideSource';
  }
  if (err.code === 'BACKUP_DEST_INSIDE_SOURCE') return 'simpleJob.error.destInsideSource';
  if (err.code === 'COPY_DEST_INSIDE_SOURCE') return 'simpleJob.error.copyDestInsideSource';
  if (err.code === 'WORKFLOW_CYCLE') return 'pipeline.errorCycle';
  // Review 2026-11-12 #11 / #69: the service's copy of the editor's checks.
  if (err.code === 'STEP_NO_DESTINATION') return 'pipeline.validation.needsDestination';
  if (err.code === 'DELETE_STEP_OUTPUT') return 'pipeline.validation.deletesOutput';
  if (err.code === 'adapter-not-wired') return 'pipeline.errorAdapterNotWired';
  // Review 2026-11-12 #0: a folder on a drive that does not reply.
  if (err.code === 'root-unreachable') return 'simpleJob.error.driveUnreachable';
  // Review C1/D1: a file-change trigger cannot watch a folder on a share.
  if (err.code === 'watch-on-network-share') return 'simpleJob.error.watchOnNetworkShare';
  // Review 2026-11-12 #32: a folder the path schema refuses (a share, a
  // device path) — retrying can never help, so do not say it would.
  if (err.status === 400 && refusesAFolderPath(err.body?.['details'])) {
    return 'simpleJob.error.pathRejected';
  }
  // Security review 2026-11-13 #5: an archive name with a folder in it.
  if (err.status === 400 && refusesAnArchiveName(err.body?.['details'])) {
    return 'pipeline.errorArchiveName';
  }
  // Review 2026-11-12 (3) #80: any other value of a step the schema refuses
  // (a name template, a long regex, a number out of range).
  if (err.status === 400 && refusesAStepValue(err.body?.['details'])) {
    return 'pipeline.errorInvalidStepValue';
  }
  return fallbackKey;
}
