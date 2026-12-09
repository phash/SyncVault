// ---------------------------------------------------------------------------
// SyncVault — Backup Operation (Sicherung)
// ---------------------------------------------------------------------------
// Produces EXACTLY ONE artifact per run: either a dated archive or a dated
// run folder, both carrying the source-folder level (`a/…`, `b/…`).
//
// Two invariants a backup tool cannot compromise on:
//   1. A partial artifact never survives UNDER THE ARTIFACT'S OWN NAME.
//      Archives are built inside a `<target>.tmp` staging directory and moved
//      into place only after the last group succeeded; a failed run folder is
//      removed entirely. Where the removal itself fails — a locked file, a
//      share that dropped — the folder is renamed to `<target>.tmp` so it
//      still cannot be mistaken for a finished backup and the next run's
//      sweep collects it; only if THAT also fails does anything partial
//      remain, and then the run fails with `BACKUP_PARTIAL_LEFT_BEHIND`
//      naming the path. Nothing partial ever reaches the caller, so nothing
//      partial can later count as one of the kept backups.
//   2. Nothing is ever overwritten. The name counter from backup-name.ts
//      resolves collisions with `_2`, `_3`, …
//
// This module is the SOLE owner of artifact lifetime. `sevenzip.ts`
// deliberately does not delete anything on a non-zero exit — a mixed group
// (one readable file, one missing path) exits 1 while a real archive holding
// the readable file is already on disk, and deleting that would turn one bad
// file into the loss of the whole group. The `.tmp` cleanup below is the only
// place a failed packed artifact is removed.
// ---------------------------------------------------------------------------

import { constants as fsConstants } from 'node:fs';
import type { Dirent, Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SyncVaultError, WorkflowAbortedError } from '../../models/errors.js';
import {
  expandNameTemplate,
  nameTemplatePrefix,
  resolveArtifactName,
  stagingPathFor,
} from './backup-name.js';
import { appendGroupToArchive, findSevenZip, SevenZipNotFoundError } from './sevenzip.js';
import type { SevenZipAppendResult } from './sevenzip.js';
import { overallSevenZipPercent } from './sevenzip-progress.js';
import type { SevenZipProgress } from './sevenzip-progress.js';
import { packEntries } from './pack.js';
import { copyFileTo } from './copy.js';
import { planEntryNames, sanitiseComponent } from './entry-name.js';
import type { EntryRewriteReason, PlannedEntry } from './entry-name.js';
import {
  BackupTransferFailedError,
  BackupVerifyMismatchError,
  copyVerified,
  createPrivateStagingDir,
  hashFile,
  prepareStagingWorkRoot,
  removeOwnFilesAndDir,
  reserveDestinationSpace,
  reserveStagingSpace,
  StagingNotPrivateError,
  sweepOrphanPrivateStagingDirs,
} from './backup-staging.js';
import type { PrivateStagingDir } from './backup-staging.js';
import { claimNameExclusive } from './safe-fs.js';

// CORE-20: the save-time half of the destination-inside-source guard. Lives
// in a node-free module so the renderer can run the same check.
export { findNestedBackupPaths } from './backup-paths-pure.js';
export type { NestedBackupPathConflict } from './backup-paths-pure.js';

export type BackupKind = 'archive' | 'directory';

export interface BackupOptions {
  destDir: string;
  nameTemplate: string;
  packed: boolean;
  format: '7z' | 'zip' | 'tar.gz';
  /** Paths of the predecessor `source` steps, used to group the inputs. */
  sourceRoots: string[];
  /** Injected so specs are deterministic. */
  now: Date;
  /**
   * 0.10.4 §B.3: whole-backup percent while a 7z archive is packed, 0-100,
   * never decreasing, byte-weighted across source groups; `current` is the
   * entry 7-Zip is on. The last call is always 100. Not called for zip /
   * tar.gz / unpacked: nothing there measures a percent, and a made-up
   * number is worse than none.
   *
   * `sourceBytesTotal`: the source bytes the percent is a share of (the
   * pre-flight sizes), so a caller can turn the percent into approximate
   * source bytes packed. 0 when every input is empty.
   */
  onPercent?: (percent: number, current?: string, sourceBytesTotal?: number) => void;
  /**
   * 0.10.4 §C: the work folder packed archives are BUILT in. When set, the
   * archive is written into a private per-run folder below it, hashed,
   * copied in one piece to `<target>.tmp/` at the destination, read back and
   * compared, and only then moved into place. Unset: built in the
   * destination's own `<target>.tmp/` as before. Ignored for a run folder.
   */
  stagingRoot?: string;
}

export interface BackupIoContext {
  /** Return true to continue after a per-file error, false to abort the run. */
  onFileError: (absolutePath: string, err: unknown) => boolean;
  /** Lets the name counter reserve paths that only exist in the ledger. */
  existsInLedger: (absolutePath: string) => boolean;
  /**
   * Announces each input as its writer reaches it. `sizeBytes` is the size
   * the pre-flight `stat` saw, passed by the zip / tar.gz / unpacked writers
   * (a 7z backup reports its bytes through `onPercent` instead).
   */
  onFile?: (absolutePath: string, index: number, total: number, sizeBytes?: number) => void;
  /**
   * M2/L7: a file whose name inside the artifact is NOT its name on disk.
   *
   * Fires for a zip-slip-shaped name that had to be folded into one component
   * and for a collision that had to be suffixed. Neither is an error — the
   * file IS in the backup — but the user has to be able to find it again, so
   * the rename is announced rather than done quietly.
   */
  onEntryRenamed?: (absolutePath: string, entryName: string, reason: EntryRewriteReason) => void;
  /** Abort at file boundaries — same contract as SyncExecutor (STABILITY-H1). */
  signal?: AbortSignal;
  /**
   * CORE-20: an input deliberately left out because it lies inside the
   * backup's own destination (an earlier artifact). Informational — not an
   * error, the file is our own output — so a caller can log it once.
   */
  onInputExcluded?: (absolutePath: string, reason: 'inside-destination') => void;
  /**
   * 0.10.4 §C: the local hash of the built archive (`hash`), copy (`copy`)
   * and read-back (`verify`) of a finished archive, then the re-check of the
   * archive under its FINAL name (`confirm`, security review B-1); bytesDone
   * 0 = phase start (`hash` reports chunks only). Throwing aborts.
   */
  onTransfer?: (phase: TransferPhase, bytesDone: number, bytesTotal: number) => void;
  /**
   * Final-review I-6: copy attempt `attempt` of `maxAttempts` failed with
   * `err` and the archive is copied AGAIN from the intact local one. Never
   * swallowed: a `BACKUP_VERIFY_MISMATCH` that recovers on a later attempt is
   * evidence that the path to the destination corrupts data — and copy or
   * mirror jobs to it have no read-back.
   */
  onTransferRetry?: (attempt: number, maxAttempts: number, err: unknown) => void;
  /**
   * A staging folder of THIS run (the destination `.tmp`, the private work
   * folder) could not be removed — it holds something SyncVault did not write
   * (`BACKUP_STAGING_LEFTOVER`) or the delete failed. Nothing is deleted
   * recursively, so it stays; reported instead of swallowed.
   */
  onStagingLeftover?: (absolutePath: string, err: unknown) => void;
}

/** Phases of moving a finished archive to the destination (§C, B-1). */
export type TransferPhase = 'copy' | 'verify' | 'confirm';

/**
 * Named `BackupArtifactResult`, not `BackupResult`: the latter is already
 * exported from `core/src/index.ts` by the *config* backup service.
 */
export interface BackupArtifactResult {
  path: string;
  kind: BackupKind;
  /**
   * 0.10.4 §C: SHA-256 (hex) of the archive as read back FROM THE
   * DESTINATION, under its final name (B-1). Set only for a packed backup
   * built through `stagingRoot`.
   */
  sha256?: string;
  /**
   * Final-review I-6: copies that came back from the destination with OTHER
   * bytes before one matched. Absent when the first copy matched. The archive
   * is verified either way; a value here means the path to the destination
   * corrupted data, and the caller treats the run as a warning.
   */
  recoveredMismatches?: number;
  namePrefix: string;
  size: number;
  /**
   * Files that actually reached the artifact (0.10.4 §A.3) — the inputs
   * minus every tolerated per-file failure. The run's "files copied".
   */
  files: number;
  /**
   * Source bytes that went into the artifact: the pre-flight sizes of the
   * inputs minus those of files reported skipped while writing. The bytes a
   * run average is measured in, not the (compressed) artifact size.
   */
  sourceBytes: number;
}

/** One source root and the input files that live under it. */
export interface BackupSourceGroup {
  /** Absolute source root, or `''` for the unassigned bucket. */
  root: string;
  files: string[];
  /**
   * 0.10.4 §B.3: the bytes of `files`, from the pre-flight `stat`, set by
   * `createBackup`, used to weight the 7-Zip percent across groups.
   */
  bytes?: number;
}

/** What the pre-flight let through, with the size `stat` saw for each file. */
interface ReadableInputs {
  files: string[];
  /** Keyed by the resolved path, exactly as in `files`. */
  sizes: Map<string, number>;
}

const UNASSIGNED_GROUP = '_unzugeordnet';

/**
 * Prefix of the hardlink staging trees `planGroupForSevenZip` builds INSIDE
 * THE USER'S SOURCE ROOT (so the links stay on one filesystem).
 *
 * L9: they are removed in a `finally`, which a `taskkill`, a crash or a power
 * cut does not run — and `sweepOrphanTempArtifacts` only ever looks at the
 * DESTINATION. An orphan therefore sits inside a folder the user backs up,
 * and the next run happily archives it: the backup then contains a second,
 * hardlinked copy of part of itself, growing every night.
 *
 * S7: the anchor used to be `dirname(sourceRoot)` — one level ABOVE the
 * allowlisted root. Creating a temp directory there was tolerable; the
 * recursive DELETE the L9 sweep added was not, because CLAUDE.md's audit A-1
 * rule puts every filesystem operation on a derived path inside the
 * `FilePathPolicy` boundary, and a `fs.rm(…, { recursive: true })` on a path
 * derived from `dirname(<allowed root>)` is outside it by construction. The
 * anchor is now the validated root itself, so creation and sweeping both
 * happen at a path the policy already approved, and the sweep looks exactly
 * where the creation puts things.
 */
const STAGING_PREFIX = '.sv-stage-';

/**
 * Name of the owner marker written at the top of every staging tree we build.
 *
 * S6: the prefix alone is a NAME, and this module resolved two destructive
 * decisions by name — which inputs to silently omit from a backup, and which
 * directories to recursively delete. A user's own hidden folder called
 * `.sv-stage-fotos` was therefore both left out of their backup and, once a
 * day old, deleted. The module header forbids exactly that ("a backup that
 * quietly omits a selected file is the silent misbehaviour we do not ship"),
 * and the destination-side sweep already had the right idea.
 *
 * The marker is written FIRST, before a single hardlink, so a tree that has
 * content but no marker was never ours.
 */
export const STAGING_MARKER_NAME = '.syncvault-staging.json';

/**
 * What a marker says the directory is for.
 *
 *   - `backup-staging`   — a hardlink tree inside a SOURCE root (S6/S7);
 *   - `artifact-staging` — a `<target>.tmp` directory in the DESTINATION that
 *     an archive is built in, or a failed run folder parked there (CORE-12).
 *
 * Two purposes, not one, so neither sweep can ever claim the other's trees.
 */
type MarkerPurpose = 'backup-staging' | 'artifact-staging';

/** What the marker file contains. Read back and checked, not just stat-ed. */
interface StagingMarker {
  tool: 'SyncVault';
  purpose: MarkerPurpose;
  version: 1;
  pid: number;
  createdAt: string;
}

/** Write the owner marker into a freshly created staging tree. */
async function writeOwnerMarker(dir: string, purpose: MarkerPurpose): Promise<void> {
  const marker: StagingMarker = {
    tool: 'SyncVault',
    purpose,
    version: 1,
    pid: process.pid,
    createdAt: new Date().toISOString(),
  };
  await fsp.writeFile(path.join(dir, STAGING_MARKER_NAME), JSON.stringify(marker), 'utf8');
}

/**
 * The marker in `dir` when this tool wrote it for `purpose`, else null.
 *
 * The CONTENT is checked, not just the filename: "prove it is ours" is the
 * whole point, and a stray file of that name proves nothing.
 */
async function readOwnerMarker(
  dir: string,
  purpose: MarkerPurpose,
): Promise<{ pid: number | null; createdAtMs: number | null } | null> {
  try {
    const raw = await fsp.readFile(path.join(dir, STAGING_MARKER_NAME), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record: Record<string, unknown> = { ...parsed };
    if (record['tool'] !== 'SyncVault' || record['purpose'] !== purpose) return null;
    const pid = record['pid'];
    const createdAt = record['createdAt'];
    const createdAtMs = typeof createdAt === 'string' ? Date.parse(createdAt) : NaN;
    return {
      pid: typeof pid === 'number' && Number.isInteger(pid) ? pid : null,
      createdAtMs: Number.isNaN(createdAtMs) ? null : createdAtMs,
    };
  } catch {
    return null;
  }
}

/** True only when `dir` carries a source-side staging marker this tool wrote. */
export async function isOwnStagingDir(dir: string): Promise<boolean> {
  return (await readOwnerMarker(dir, 'backup-staging')) !== null;
}

/**
 * True when `file` sits inside one of OUR staging trees.
 *
 * S6, input half. This used to answer "does any segment start with
 * `.sv-stage-`", which omitted a user's own hidden directory of that name
 * from their backup — silently, because the skip is deliberately not
 * reported. Now every candidate ancestor has to produce the marker.
 *
 * @param cache Optional memo, one entry per candidate directory. A backup
 *              asks this once per input file, and a source tree has far fewer
 *              directories than files.
 */
export async function isInsideOwnStagingTree(
  file: string,
  cache?: Map<string, boolean>,
): Promise<boolean> {
  let dir = path.dirname(path.resolve(file));
  for (;;) {
    if (path.basename(dir).startsWith(STAGING_PREFIX)) {
      const cached = cache?.get(dir);
      const own = cached ?? (await isOwnStagingDir(dir));
      cache?.set(dir, own);
      if (own) return true;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * True when `normalisedPath` has ANY path segment starting with our staging
 * prefix. Forward-slash segments only — callers pass chokidar's already
 * `/`-normalised path (see `chokidar`'s `ignored` option).
 *
 * WATCHER-B1: since S7 moved staging INSIDE the source root, a workflow's own
 * `source` step and its `backup` step's staging tree are the SAME directory.
 * `addWorkflowToScheduler` (service) and `JobScheduler.setupFileWatcher`
 * (legacy jobs) both `chokidar.watch()` that directory with no `ignored` at
 * all, so every hardlink `add`, the marker-file `add`, the hardlink-bump
 * `change`, and the cleanup `unlink`s all fired the SAME trigger the backup
 * was writing under — and the 30 s debounce is re-armed by the run's own
 * output, so the loop never terminates. This predicate is what both call
 * sites pass as `ignored` to stop chokidar from descending into (or emitting
 * events for) a staging tree in the first place.
 *
 * Deliberately NAME-only, not marker-verified like `isOwnStagingDir`:
 * chokidar's `ignored` matcher is synchronous and gets consulted during the
 * initial directory scan, often before `writeOwnerMarker` has landed for a
 * tree that is still being created — a marker read here would race and could
 * under-ignore, reintroducing the very loop this exists to close. The cost of
 * matching by name alone is bounded and one-sided: it can only make this
 * workflow's file-watcher trigger MISS a change inside a directory that
 * happens to be named like our staging trees (already called out in S6 as an
 * unlikely name for a user's own folder to have); it can never cause data to
 * be silently dropped from a backup, because the content-side check
 * (`isInsideOwnStagingTree`) IS marker-verified and is unaffected by this.
 */
export function isStagingWatchPath(normalisedPath: string): boolean {
  return normalisedPath.split('/').some((segment) => segment.startsWith(STAGING_PREFIX));
}

/**
 * Remove staging trees left behind by a killed earlier run.
 *
 * Best effort, and deliberately AGE-BOUNDED: a staging tree lives for exactly
 * as long as one 7-Zip invocation, so anything older than a day belongs to a
 * run that is not coming back. Without the age bound this could delete a
 * CONCURRENT run's staging tree — two different workflows may share a source
 * root, and `SyncEngineService` only serialises runs of the same workflow.
 *
 * S6, delete half. A recursive delete decided by filename is not something a
 * backup tool gets to do inside a folder the user asked it to protect, so a
 * directory only goes if it carries our marker.
 *
 * THE TENSION, and how it is resolved. "Delete only what is marked" leaves
 * real orphans behind forever if any of ours can exist unmarked. Exactly one
 * can: a crash in the microseconds between `mkdtemp` and the marker write.
 * Such a tree is necessarily EMPTY — the marker goes in before the first
 * hardlink — so an unmarked, stale, EMPTY `.sv-stage-*` directory is removed
 * with `rmdir`, which cannot take content with it. An unmarked one that HAS
 * content is left alone and is not ours: no released version of SyncVault has
 * ever written an unmarked staging tree, so there is no legacy orphan shape
 * to collect, and the only thing that fits the description is a user's own
 * directory.
 *
 * Failures are swallowed: a leftover directory costs disk, and failing a
 * backup over one would be the wrong trade.
 */
export async function sweepOrphanStagingDirs(
  anchors: readonly string[],
  now: number,
  maxAgeMs = 24 * 60 * 60 * 1000,
): Promise<void> {
  for (const anchor of new Set(anchors.map((a) => path.resolve(a)))) {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fsp.readdir(anchor, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(STAGING_PREFIX)) continue;
      const full = path.join(anchor, entry.name);
      try {
        // `lstat`, not `stat`: a symlink named `.sv-stage-x` pointing at a
        // real directory must not be followed into a recursive delete.
        const stat = await fsp.lstat(full);
        if (!stat.isDirectory()) continue;
        if (now - stat.mtimeMs < maxAgeMs) continue;
        if (await isOwnStagingDir(full)) {
          await fsp.rm(full, { recursive: true, force: true });
        } else {
          // Unmarked: at most the empty shell of a run killed before the
          // marker landed. `rmdir` refuses a non-empty directory, so this
          // cannot reach anything the user put there.
          await fsp.rmdir(full).catch(() => undefined);
        }
      } catch {
        // Best effort — see above.
      }
    }
  }
}

export class BackupAbortedError extends SyncVaultError {
  constructor() {
    super('Backup aborted before completion', 'BACKUP_ABORTED');
    this.name = 'BackupAbortedError';
  }
}

/**
 * Thrown when there is nothing to back up.
 *
 * Deliberately loud rather than silently writing an empty artifact: an empty
 * archive would occupy one of the retention slots and could push a real
 * backup out of the kept set. A job whose filters matched nothing is a
 * situation the user must see, not one the tool should paper over.
 */
export class BackupEmptyError extends SyncVaultError {
  constructor(destDir: string) {
    super('Backup produced no files — nothing was written', 'BACKUP_NO_FILES', { destDir });
    this.name = 'BackupEmptyError';
  }
}

/**
 * Thrown when the artifact's own name was taken between the moment the name
 * counter chose it and the moment the finished archive was moved into place —
 * minutes apart, for a large backup.
 */
export class BackupTargetExistsError extends SyncVaultError {
  constructor(target: string) {
    super(`Backup target already exists: "${target}"`, 'BACKUP_TARGET_EXISTS', { target });
    this.name = 'BackupTargetExistsError';
  }
}

/**
 * Thrown when a file that passed the pre-flight could not be written into the
 * artifact.
 *
 * WHY THIS IS NOT TOLERATED — the rule invariant 1 rests on. `collectReadableInputs`
 * has already absorbed spec §9's source-read tolerance: every input reaching a
 * write loop was stat-able and readable moments ago. A failure from here on is
 * therefore either a DESTINATION fault (`ENOSPC`, `EACCES` on the target, an
 * unplugged drive, a dropped share) or a source that vanished mid-run. Neither
 * is a "skipped file"; both mean the artifact is short of what the user asked
 * for.
 *
 * DECISION, stated because the alternative is tempting: we do NOT classify by
 * errno and tolerate the "source-side" ones. `copyFile` reports one errno for
 * a two-sided operation — `EACCES`, `ENOENT`, `EBUSY` and `EPERM` all occur on
 * either side — so an allowlist would be a guess, and the wrong branch of that
 * guess silently records a partial backup as complete and lets retention prune
 * a complete one to make room for it.
 *
 * Review 2026-11-12 #66: the unpacked format decides by READING THE SOURCE
 * AGAIN instead (`judgeRunFolderCopyFailure`). A source that can no longer be
 * read to its end is reported as skipped (`BackupSourceSkippedError`), like
 * the packed formats; a source that reads fine leaves the destination as the
 * suspect, and this error is thrown — a loud error, the partial artifact
 * removed, and no ledger row.
 */
export class BackupWriteFailedError extends SyncVaultError {
  constructor(absolutePath: string, cause: unknown) {
    super(
      `Could not write "${absolutePath}" into the backup: ${String(cause)}. ` +
        'Nothing was recorded — check free space and write permissions on the ' +
        'destination, then run the backup again.',
      'BACKUP_WRITE_FAILED',
      { absolutePath, cause: String(cause) },
    );
    this.name = 'BackupWriteFailedError';
  }
}

/**
 * Thrown when a failed backup's incomplete or unverified artifact could not be
 * removed.
 *
 * A packed archive published under its real name and then found wrong
 * (`unpublish`) looks like last night's backup and has no ledger row, so the
 * tool will never list it, count it or clean it up. A run folder's leftover
 * is named `<target>.tmp` since review 2026-11-12 #8, but the sweep never
 * deletes a tree there (B-2). Either way the user is the only one who can
 * remove it, which is why this names the path and says plainly that it is not
 * a backup.
 */
export class BackupPartialLeftBehindError extends SyncVaultError {
  constructor(target: string, cause: unknown, removeError: unknown) {
    super(
      `The backup failed and its incomplete or unverified artifact "${target}" could not be removed ` +
        `(${String(removeError)}). It is NOT a usable backup and is not recorded anywhere — ` +
        `delete it by hand. The failure that started this: ${String(cause)}`,
      'BACKUP_PARTIAL_LEFT_BEHIND',
      { target, cause: String(cause), removeError: String(removeError) },
    );
    this.name = 'BackupPartialLeftBehindError';
  }
}

/**
 * CORE-6: a file the archiver left out — reported through `onFileError`.
 *
 * 7-Zip exits 1 ("warning") when it could not open some inputs — locked by
 * another process, permission lost, deleted after the pre-flight — and still
 * archives everything else. That is the per-file tolerance Sicherung §9 asks
 * for, so it is reported per file instead of failing the run. When 7-Zip's
 * output names no file we can match, the GROUP is reported with 7-Zip's own
 * text: less precise, never silent.
 */
export class BackupSourceSkippedError extends SyncVaultError {
  constructor(absolutePath: string, detail: string) {
    super(
      `"${absolutePath}" could not be read by the archiver and is NOT in this backup: ${detail}`,
      'BACKUP_SOURCE_SKIPPED',
      { absolutePath, detail },
    );
    this.name = 'BackupSourceSkippedError';
  }
}

/**
 * `realpath` when it resolves, else the plain resolved path. An input that
 * cannot be canonicalised is about to fail the readability check below and be
 * reported there; it must not be lost here first.
 */
async function canonicalOrResolved(p: string): Promise<string> {
  try {
    return await fsp.realpath(p);
  } catch {
    return path.resolve(p);
  }
}

/** Thrown when an input path exists but is not a regular file. */
export class BackupSourceNotAFileError extends SyncVaultError {
  constructor(absolutePath: string) {
    super(`Not a regular file: "${absolutePath}"`, 'BACKUP_SOURCE_NOT_A_FILE', { absolutePath });
    this.name = 'BackupSourceNotAFileError';
  }
}

function extensionFor(o: BackupOptions): string {
  if (!o.packed) return '';
  if (o.format === '7z') return '.7z';
  if (o.format === 'zip') return '.zip';
  return '.tar.gz';
}

/**
 * `startsWith` on paths, case-insensitively on Windows. Source roots come
 * from the job config and file paths from the scanner; on Windows the two can
 * differ in case for the very same folder, and a case-sensitive compare would
 * silently park every file in the unassigned bucket.
 */
function isUnder(file: string, root: string): boolean {
  const f = process.platform === 'win32' ? file.toLowerCase() : file;
  const r = process.platform === 'win32' ? root.toLowerCase() : root;
  return f === r || f.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

/**
 * Map each input file to the longest source root that contains it.
 * Group keys are the root basenames; a duplicate basename gets `_2`, `_3`, …
 * so two folders both called `data` stay distinguishable.
 *
 * A file under no root is parked under `_unzugeordnet` with an empty root, so
 * the writers fall back to its basename. Never dropped: a backup that quietly
 * omits a file the user selected is the silent misbehaviour we do not ship.
 */
export function groupFilesByRoot(
  inputPaths: string[],
  sourceRoots: string[],
): Map<string, BackupSourceGroup> {
  const groups = new Map<string, BackupSourceGroup>();

  // Stable group name per root, assigned in the caller's root order.
  // `path.resolve` also strips a trailing separator, which would otherwise
  // make both the basename and the containment check fail.
  const nameOfRoot = new Map<string, string>();
  const resolvedRoots: string[] = [];
  const used = new Set<string>();
  // Reserve the fallback key BEFORE any root can claim it. A real source root
  // whose basename happens to be `_unzugeordnet` would otherwise own that
  // entry with a non-empty root, and an unmatched file would join it instead
  // of the `root: ''` bucket — making `relativeEntry` produce `../../file`
  // and the writers put it outside the artifact. It gets `_unzugeordnet_2`.
  used.add(UNASSIGNED_GROUP);
  for (const rawRoot of sourceRoots) {
    const root = path.resolve(rawRoot);
    if (nameOfRoot.has(root)) continue; // the same root listed twice
    // M2: the group name is a path component inside the artifact too. A
    // source root whose basename carries a separator or a control character
    // would put the whole group somewhere else on extraction. Sanitised
    // BEFORE the duplicate-name loop below, so folding two spellings together
    // is resolved by the existing `_2` counter instead of silently merging
    // two source roots into one folder.
    const base = sanitiseComponent(rootGroupBase(root));
    let name = base;
    let n = 2;
    while (used.has(name)) {
      name = `${base}_${n}`;
      n += 1;
    }
    used.add(name);
    nameOfRoot.set(root, name);
    resolvedRoots.push(root);
    groups.set(name, { root, files: [] });
  }

  // Longest root first, so a nested root wins over its parent.
  const byLength = [...resolvedRoots].sort((a, b) => b.length - a.length);

  for (const file of inputPaths) {
    const resolvedFile = path.resolve(file);
    const root = byLength.find((r) => isUnder(resolvedFile, r));
    const name = root === undefined ? UNASSIGNED_GROUP : nameOfRoot.get(root);
    const bucket = name === undefined ? undefined : groups.get(name);
    if (bucket === undefined) {
      const unassigned = groups.get(UNASSIGNED_GROUP) ?? { root: '', files: [] };
      unassigned.files.push(file);
      groups.set(UNASSIGNED_GROUP, unassigned);
      continue;
    }
    bucket.files.push(file);
  }

  // Drop roots that contributed nothing, keep a non-empty unassigned bucket.
  for (const [name, bucket] of [...groups]) {
    if (bucket.files.length === 0) groups.delete(name);
  }
  return groups;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new BackupAbortedError();
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Path of `file` inside its group folder. Falls back to the basename.
 *
 * Exported for its own tests. The escape guard is defence in depth: the
 * grouping above only ever puts a file in a group whose root contains it, so
 * the `..` branch should be unreachable — but this exact escape has already
 * appeared twice in this module, and an entry name that leaves its group
 * folder means writing outside the artifact (or, for a deeper root, above the
 * destination directory entirely). A wrong FOLDER for one file is a bug; a
 * file written outside the backup is a different class of problem.
 */
export function relativeEntry(group: BackupSourceGroup, file: string): string {
  if (group.root === '') return path.basename(file);
  const relative = path.relative(group.root, path.resolve(file));
  if (relative === '' || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') {
    return path.basename(file);
  }
  return relative;
}

/**
 * Entry names for every group, announced where they had to be rewritten.
 *
 * The rename reasons are reported through `ctx.onEntryRenamed` BEFORE a byte
 * is written, so a run that later fails still tells the user what the naming
 * would have been.
 */
function planGroupEntries(
  groups: Map<string, BackupSourceGroup>,
  ctx: BackupIoContext,
): Map<string, PlannedEntry[]> {
  const plans = new Map<string, PlannedEntry[]>();
  for (const [name, group] of groups) {
    const planned = planEntryNames(group.files, (file) => relativeEntry(group, file));
    for (const entry of planned) {
      if (entry.reason !== null) {
        ctx.onEntryRenamed?.(entry.file, path.posix.join(name, entry.entryName), entry.reason);
      }
    }
    plans.set(name, planned);
  }
  return plans;
}

async function sizeOf(target: string, kind: BackupKind): Promise<number> {
  if (kind === 'archive') return (await fsp.stat(target)).size;
  let total = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else total += (await fsp.stat(full)).size;
    }
  };
  await walk(target);
  return total;
}

/** What the pre-flight found out about one input (#21). */
type PreflightProbe =
  | { kind: 'skip' }
  | { kind: 'excluded' }
  | { kind: 'error'; err: unknown }
  | { kind: 'ok'; absolute: string; size: number };

/** Pre-flight probes in flight at once (review 2026-11-12 #21). */
const PREFLIGHT_PROBE_CONCURRENCY = 16;

/**
 * `fn` over `items`, at most `width` at a time, dispatched in order; the
 * results in input order. A cancel stops the dispatch and is thrown once the
 * probes in flight have settled; so is the first rejection of `fn`.
 */
async function mapInOrderBounded<T, R>(
  items: readonly T[],
  width: number,
  fn: (item: T) => Promise<R>,
  signal: AbortSignal | undefined,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  let failure: { err: unknown } | undefined;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (failure !== undefined) return;
      if (signal?.aborted === true) {
        failure = { err: new BackupAbortedError() };
        return;
      }
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = await fn(items[index] as T);
      } catch (err) {
        failure ??= { err };
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(width, items.length)) }, () => worker()),
  );
  if (failure !== undefined) throw failure.err;
  return results;
}

/**
 * Drop inputs that cannot be read, reporting each one through `onFileError`.
 *
 * Sicherung §9 and CLAUDE.md both require that a single unreadable source
 * file is logged and the backup continues. `appendGroupToArchive` has no
 * per-file tolerance — one bad path fails the entire group — so the filtering
 * has to happen before the group list is built.
 *
 * CAVEAT, stated honestly: this NARROWS the window, it does not close it. A
 * file can still vanish, get locked or lose its permissions between this
 * check and the archiver or copier reading it. On the unpacked path the
 * copier reads the source again to tell which side failed (#66): a source
 * gone or locked by then is a reported skip, anything else fails the run
 * (`BackupWriteFailedError`). On the 7-Zip staging path it fails the run. The
 * archivers CAN say it is the input: 7-Zip's exit 1 names the skipped files
 * and the zip/tar writers open each input themselves, so on the packed paths
 * the late failure is reported per file through the same `onFileError`
 * (CORE-6).
 *
 * Directories are reported as errors rather than passed through: 7-Zip would
 * add a directory RECURSIVELY, silently re-including files the source step's
 * filters had excluded.
 */
async function collectReadableInputs(
  inputPaths: string[],
  ctx: BackupIoContext,
  canonicalDestDir: string,
  /** Canonical source roots that lie INSIDE the destination. */
  sourcesInsideDest: readonly string[] = [],
): Promise<ReadableInputs> {
  const usable: string[] = [];
  // B.3: the size `stat` already saw, kept so the 7-Zip percent can be
  // weighted by bytes without walking the sources a second time.
  const sizes = new Map<string, number>();
  // S6: one marker read per candidate staging directory, not per file.
  const stagingVerdicts = new Map<string, boolean>();
  // Review 2026-11-12 #35: one `realpath` per FOLDER, not per file. The
  // canonical form must stay `fsp.realpath`'s (UNC for a mapped drive), the
  // form `canonicalDestDir` has — the executor's drive-form paths would
  // silently stop the exclusion below on a NAS. Only a leaf that is itself a
  // link (the `lstat` says so) is dereferenced on its own.
  const canonicalDirs = new Map<string, Promise<string>>();
  const canonicalDir = (dir: string): Promise<string> => {
    let known = canonicalDirs.get(dir);
    if (known === undefined) {
      known = canonicalOrResolved(dir);
      canonicalDirs.set(dir, known);
    }
    return known;
  };
  // Review 2026-11-12 #21: the probes run PREFLIGHT_PROBE_CONCURRENCY at a
  // time — one after another, a 200 000-file source on a NAS spent minutes
  // here at queue depth 1 before anything was packed. Each probe only
  // DESCRIBES its input; the reports and the decisions are made afterwards,
  // in input order, so the first fatal error and the order of `files` (which
  // grouping and entry names depend on) are what they were serially.
  const probe = async (file: string): Promise<PreflightProbe> => {
    // L9: never back up our own leftovers. A killed run leaves a
    // `.sv-stage-*` hardlink tree inside the user's SOURCE, and if a parent
    // of that source is also configured, the next run archives it — a second
    // copy of part of the backup, inside the backup, every night. Silently
    // skipped rather than reported: it is not the user's file and there is
    // nothing for them to act on.
    //
    // S6: "ours" is proved by the owner marker, never by the name alone. A
    // user's own hidden folder that happens to start with `.sv-stage-` is
    // their data and belongs in the backup — silently omitting it is the
    // failure mode this module's header forbids.
    throwIfAborted(ctx.signal);
    if (await isInsideOwnStagingTree(file, stagingVerdicts)) return { kind: 'skip' };
    // CORE-20: never back up the destination into itself. With the backup
    // folder inside a source folder, every run packed all previous archives
    // into the new one — each backup about the size of all earlier ones put
    // together, until the disk was full. Compared CANONICALLY, so a symlink
    // or junction spelling of the destination is caught too. Not reported as
    // a file error: these are our own artifacts, there is nothing to fix per
    // file — `findNestedBackupPaths` is what tells the user at save time.
    //
    // Only for what is under the destination and NOT under a source that is
    // itself inside it: with source ~/Documents/Projekt and destination
    // ~/Documents, that source is user data, not our output — excluding it
    // made a single-source Sicherung "succeed" with nothing (regression
    // review 2026-10-03).
    const absolute = path.resolve(file);
    // The ONE metadata call per input: `lstat`, so a leaf link is recognised;
    // `stat` (which follows it) only for such a link. A failure is reported
    // below — after the destination check, which must still exclude a
    // vanished file of our own.
    let leaf: Stats | null = null;
    let leafError: unknown = null;
    try {
      leaf = await fsp.lstat(file);
    } catch (err) {
      leafError = err;
    }
    const canonicalFile =
      leaf?.isSymbolicLink() === true
        ? await canonicalOrResolved(file)
        : path.join(await canonicalDir(path.dirname(absolute)), path.basename(absolute));
    if (
      isUnder(canonicalFile, canonicalDestDir) &&
      !sourcesInsideDest.some((root) => isUnder(canonicalFile, root))
    ) {
      return { kind: 'excluded' };
    }
    // A Stop reaches the probes in flight too, not only the dispatch.
    throwIfAborted(ctx.signal);
    try {
      if (leaf === null) throw leafError;
      const stat = leaf.isSymbolicLink() ? await fsp.stat(file) : leaf;
      if (!stat.isFile()) throw new BackupSourceNotAFileError(file);
      // CORE-6: OPEN it, do not just ask. `access(R_OK)` checks permission
      // bits and says yes to a file another process holds open without read
      // sharing (Outlook's .pst, an open database on Windows); the archiver
      // then failed on it — for 7-Zip, the whole group. Opening is the only
      // honest answer to "can this be read right now".
      const handle = await fsp.open(file, 'r');
      await handle.close();
      return { kind: 'ok', absolute, size: stat.size };
    } catch (err) {
      return { kind: 'error', err };
    }
  };

  const probes = await mapInOrderBounded(
    inputPaths,
    PREFLIGHT_PROBE_CONCURRENCY,
    probe,
    ctx.signal,
  );
  for (const [i, result] of probes.entries()) {
    const file = inputPaths[i] ?? '';
    if (result.kind === 'skip') continue;
    if (result.kind === 'excluded') {
      ctx.onInputExcluded?.(file, 'inside-destination');
      continue;
    }
    if (result.kind === 'error') {
      // Report the path the caller gave us, not the resolved one — that is
      // what the user recognises in the log.
      if (!ctx.onFileError(file, result.err)) throw result.err;
      continue;
    }
    // Normalise once so the whole module downstream can assume absolute
    // paths. The grouping and entry-name helpers resolve defensively too, so
    // this is belt-and-braces rather than the single line holding containment
    // up — but it keeps that assumption stated in one obvious place instead
    // of depending on `path.relative` silently resolving both its arguments.
    usable.push(result.absolute);
    sizes.set(result.absolute, result.size);
  }
  return { files: usable, sizes };
}

export async function createBackup(
  inputPaths: string[],
  options: BackupOptions,
  ctx: BackupIoContext,
): Promise<BackupArtifactResult> {
  throwIfAborted(ctx.signal);

  // `resolveArtifactName` documents an absolute result but derives it from
  // `destDir` — a relative `destDir` would silently yield a relative artifact
  // path that later resolves against whatever cwd the caller happens to have
  // (the service, the Electron main process and a test runner all differ).
  // Resolve once, here, and use only the resolved value downstream.
  const destDir = path.resolve(options.destDir);
  await fsp.mkdir(destDir, { recursive: true });

  const canonicalDestDir = await fsp.realpath(destDir);
  const sourcesInsideDest: string[] = [];
  for (const root of options.sourceRoots ?? []) {
    const canonical = await canonicalOrResolved(root);
    if (isUnder(canonical, canonicalDestDir) && canonical !== canonicalDestDir) {
      sourcesInsideDest.push(canonical);
    }
  }
  const { files, sizes } = await collectReadableInputs(
    inputPaths,
    ctx,
    canonicalDestDir,
    sourcesInsideDest,
  );
  if (files.length === 0) throw new BackupEmptyError(destDir);

  const expanded = expandNameTemplate(options.nameTemplate, options.now);
  const namePrefix = nameTemplatePrefix(options.nameTemplate);
  const extension = extensionFor(options);

  const target = await resolveArtifactName({
    destDir,
    expandedName: expanded,
    extension,
    existsOnDisk: fileExists,
    existsInLedger: ctx.existsInLedger,
  });

  const groups = groupFilesByRoot(files, options.sourceRoots);
  // B.3: each group's bytes, from the pre-flight sizes (see BackupSourceGroup).
  for (const group of groups.values()) {
    group.bytes = group.files.reduce((sum, file) => sum + (sizes.get(file) ?? 0), 0);
  }

  // L9: collect the orphans a killed earlier run left inside the sources.
  // `sweepOrphanTempArtifacts` covers the destination; nothing covered this
  // side.
  //
  // S7: the anchors are the ones this run's staging trees would use — the
  // validated source roots, plus the unassigned bucket's own anchor — so the
  // sweep can never look (and therefore never `rm -r`) somewhere staging is
  // not created. It runs after grouping for that reason; the inputs are
  // already protected from a leftover tree by `collectReadableInputs`.
  await sweepOrphanStagingDirs(
    [...options.sourceRoots, ...[...groups.values()].map(stagingAnchorFor)],
    options.now.getTime(),
  );

  // M2/L7: the entry names are decided ONCE, here, and every writer uses the
  // same answer. Deciding them per writer is how the ZIP path ended up
  // shipping a zip-slip name the 7-Zip path could not have produced, and how
  // two files could share one name in a zip but not in a run folder.
  const plans = planGroupEntries(groups, ctx);
  const kind: BackupKind = options.packed ? 'archive' : 'directory';
  /** Filled by `writePackedArtifact` once the destination copy is verified. */
  const verified: PackedVerification = {};

  // Reporting only: the writers see the caller's hooks unchanged, plus the
  // pre-flight size on `onFile` (not for 7z, which reports through the
  // percent), and every file skipped while writing is remembered so the
  // source bytes that really went in can be told apart from the inputs.
  const skippedWhileWriting = new Set<string>();
  const sevenZip = options.packed && options.format === '7z';
  const onFile = ctx.onFile;
  const writerCtx: BackupIoContext = {
    ...ctx,
    onFileError: (file, err) => {
      skippedWhileWriting.add(file);
      return ctx.onFileError(file, err);
    },
    ...(onFile === undefined
      ? {}
      : {
          onFile: (file: string, index: number, total: number) =>
            sevenZip ? onFile(file, index, total) : onFile(file, index, total, sizes.get(file)),
        }),
  };

  // Field feedback 2026-12 (WP6): an unpacked run folder is a full copy on
  // the destination. Reserve its bytes there BEFORE the run folder exists, so
  // a full NAS fails the run up front (BACKUP_DEST_NO_SPACE) instead of
  // mid-copy. Retention runs only after a successful backup and is never
  // counted as space it might free. (Packed: the work-folder reservation in
  // `writePackedArtifact`.)
  const releaseDestSpace = options.packed
    ? (): void => undefined
    : await reserveDestinationSpace(
        destDir,
        files.reduce((sum, file) => sum + (sizes.get(file) ?? 0), 0),
      );
  let written: number;
  try {
    written = options.packed
      ? await writePackedArtifact(
          target,
          groups,
          plans,
          options,
          writerCtx,
          files.length,
          verified,
          sizes,
        )
      : await writeRunFolder(target, groups, plans, writerCtx, files.length);
  } finally {
    releaseDestSpace();
  }

  let sourceBytes = 0;
  for (const file of files) sourceBytes += sizes.get(file) ?? 0;
  for (const file of skippedWhileWriting) sourceBytes -= sizes.get(file) ?? 0;

  return {
    path: target,
    kind,
    namePrefix,
    size: await sizeOf(target, kind),
    files: written,
    sourceBytes: Math.max(0, sourceBytes),
    ...(verified.sha256 === undefined ? {} : { sha256: verified.sha256 }),
    ...(verified.recoveredMismatches === undefined || verified.recoveredMismatches === 0
      ? {}
      : { recoveredMismatches: verified.recoveredMismatches }),
  };
}

/** What `writePackedArtifact` proved about the archive on the destination. */
interface PackedVerification {
  sha256?: string;
  recoveredMismatches?: number;
}

/**
 * Archive path: build inside `<target>.tmp/`, then move the finished archive
 * to `target`. Never leave a partial archive at the artifact's real name.
 *
 * The staging directory (rather than a `<target>.tmp` FILE) is what makes the
 * three formats share one code path: `packEntries` appends its own extension
 * to the output name and cannot be told to write a `.tmp`-suffixed file, so
 * it gets a private directory to write its natural name into. `.tmp` is still
 * the suffix `sweepOrphanTempArtifacts` looks for.
 *
 * ABORT GRANULARITY: per group for the loop, and INTO the child for 7-Zip.
 * The signal is checked between groups AND handed to every `7za` invocation,
 * so a Stop pressed during a multi-GB group kills that child rather than
 * waiting the invocation out (`SEVENZIP_KILLED`). The zip / tar.gz path is a
 * single `packEntries` call that gets the signal and stops at its next entry
 * (review 2026-11-12 #63; `BACKUP_ABORTED`). Either way nothing incomplete
 * escapes: the half-written archive lives in the staging directory and is
 * discarded with it.
 *
 * 0.10.4 §C — WITH `options.stagingRoot`: the archive is BUILT in a private
 * local folder (`createPrivateStagingDir`), and the `.tmp` directory at the
 * destination only ever receives the finished archive, in one piece, through
 * `transferVerified` (copy while hashing → `datasync` → read back from the
 * destination → compare). The free-space reservation (7-Zip's
 * per-append rewrite and concurrent builds included) runs before ANY write —
 * the destination `.tmp` included. A mismatch or a failed copy fails the run
 * like every other error here: the `finally` removes both the destination
 * `.tmp` and the private folder, nothing takes the artifact's name, nothing
 * is recorded.
 *
 * Security review (S-1, S-2, B-1, B-2):
 *   - the private folder lives in SyncVault's OWN locked folder below the
 *     work folder, prepared (and owner-checked) BEFORE the sweep runs, and
 *     the sweep only looks there;
 *   - after the archive took its final name it is hashed AGAIN there, and a
 *     difference removes it and fails the run (`BACKUP_VERIFY_MISMATCH`) —
 *     the ledger records the hash of the file that is really at `target`;
 *   - nothing is deleted recursively: both staging folders lose only the
 *     files this run wrote, by name, then a non-recursive `rmdir`. Anything
 *     else keeps the folder and is reported (`onStagingLeftover`).
 */
async function writePackedArtifact(
  target: string,
  groups: Map<string, BackupSourceGroup>,
  plans: Map<string, PlannedEntry[]>,
  options: BackupOptions,
  ctx: BackupIoContext,
  total: number,
  verified: PackedVerification = {},
  /** The pre-flight sizes (#35): the zip writer need not stat each input again. */
  knownSizes?: ReadonlyMap<string, number>,
): Promise<number> {
  // §C.2 steps 2 and 9: prepare SyncVault's own locked folder in the work
  // folder (S-1/S-2: verified BEFORE anything in it is swept), collect our
  // own leftovers there (they occupy the space being checked), then RESERVE
  // the room this build needs before anything is written anywhere — 7-Zip's
  // per-append rewrite and other builds in the folder included.
  let releaseSpace = (): void => undefined;
  let privateDir: PrivateStagingDir | null = null;
  // #68: where a staged 7-Zip group is copied when hardlinks fail.
  let copyFallback: SevenZipCopyFallback | undefined;
  const artifactName = path.basename(target);
  // #133: decided before the reservation — the room 7-Zip's rewrite needs
  // depends on how many invocations there are, not on how many groups.
  const batches = sevenZipBatches(groups, plans);
  if (options.stagingRoot !== undefined) {
    const work = await prepareStagingWorkRoot(options.stagingRoot);
    await sweepOrphanPrivateStagingDirs(work);
    releaseSpace = await reserveStagingSpace(
      work.dir,
      stagingBytesNeeded(groups, options.format, batches),
    );
    try {
      privateDir = await createPrivateStagingDir(work, work.deps, { artifactName });
    } catch (err) {
      releaseSpace();
      throw err;
    }
    copyFallback = {
      dir: privateDir.dir,
      reserve: (bytes) => reserveStagingSpace(work.dir, bytes),
    };
  }
  const tmpDir = stagingPathFor(target);
  // L6: NOT `rm -rf` followed by a recursive mkdir. `resolveArtifactName`
  // proved `<name><ext>` free but said nothing about `<name><ext>.tmp`, so a
  // user folder that happened to carry that exact name was destroyed by every
  // run. It now proves BOTH free, which means a non-recursive `mkdir` is the
  // right call here: EEXIST can only mean something appeared in between, and
  // the answer to that is to refuse, exactly as the run-folder branch does.
  try {
    await fsp.mkdir(tmpDir);
  } catch (err) {
    if (privateDir !== null) {
      const dir = privateDir.dir;
      await privateDir.cleanup().catch((e: unknown) => ctx.onStagingLeftover?.(dir, e));
    }
    releaseSpace();
    if (err instanceof Error && 'code' in err && err.code === 'EEXIST') {
      throw new BackupTargetExistsError(tmpDir);
    }
    throw err;
  }
  // CORE-12: registered as live BEFORE anything can see it, so a concurrent
  // job's `sweepOrphanTempArtifacts` in the same destination leaves it alone.
  liveArtifactStaging.add(tmpDir);
  // §C: where the archive is BUILT — the private local folder when a work
  // folder is configured, else (legacy) the destination's own `.tmp`.
  const buildDir = privateDir?.dir ?? tmpDir;
  const staged = path.join(buildDir, path.basename(target));
  // Where the finished archive waits INSIDE THE DESTINATION for
  // `moveIntoPlace`. The same path as `staged` without a work folder.
  const destStaged = path.join(tmpDir, path.basename(target));
  // How many files actually reached the archive. Tolerated per-file errors can
  // empty a backup out completely, and an empty artifact must never be handed
  // back: it would occupy exactly the retention slot `BackupEmptyError` exists
  // to protect. Counting the input list is not enough — every one of those
  // files can still fail after the pre-flight.
  let packed = 0;

  try {
    // CORE-12: the owner marker is what lets a later sweep prove this
    // directory is ours. Inside the `try`, so a failed write still removes
    // the directory in the `finally`.
    await writeOwnerMarker(tmpDir, 'artifact-staging');
    if (options.format === '7z') {
      const binary = findSevenZip();
      if (!binary) throw new SevenZipNotFoundError();
      let index = 0;
      // B.3: each group's share of the whole, by the bytes the pre-flight
      // measured, by file count when every file is empty, so the bar still
      // moves. See `overallSevenZipPercent` for why the share is CUMULATIVE.
      const allGroups = [...groups.values()];
      const byteTotal = allGroups.reduce((sum, g) => sum + (g.bytes ?? 0), 0);
      const weightOf = (g: BackupSourceGroup): number =>
        byteTotal > 0 ? (g.bytes ?? 0) : g.files.length;
      const totalWeight = allGroups.reduce((sum, g) => sum + weightOf(g), 0);
      let weightThroughGroup = 0;
      let lastPercent = -1;
      let lastCurrent: string | undefined;
      const onPercent = options.onPercent;
      for (const batch of batches) {
        throwIfAborted(ctx.signal);
        const members: Array<[string, BackupSourceGroup]> = [];
        for (const name of batch) {
          const group = groups.get(name);
          if (group !== undefined) members.push([name, group]);
        }
        // Files are still announced per group, BEFORE the spawn: an abort
        // raised from `onFile` must land before 7-Zip starts. What moves while
        // 7-Zip runs is the percent from its own frames, below.
        for (const [, group] of members) {
          for (const file of group.files) ctx.onFile?.(file, index++, total);
        }
        // #133: sibling fast-path groups share one cwd, so their relative
        // paths go into ONE invocation; the entry names (`<group>/<rel>`)
        // are the same as with one invocation each.
        const groupPlans: SevenZipGroupPlan[] = [];
        let plan: SevenZipGroupPlan;
        try {
          for (const [name, group] of members) {
            groupPlans.push(
              await planGroupForSevenZip(
                name,
                group,
                plans.get(name) ?? [],
                ctx.signal,
                copyFallback,
              ),
            );
          }
          plan = mergeSevenZipPlans(groupPlans);
        } catch (err) {
          await removeSevenZipStaging(groupPlans);
          throw err;
        }
        packed += plan.relativePaths.length;
        for (const [, group] of members) weightThroughGroup += weightOf(group);
        const cumulative = weightThroughGroup;
        try {
          const outcome = await appendGroupToArchive(
            binary,
            staged,
            { cwd: plan.cwd, relativePaths: plan.relativePaths },
            {
              // Cancellation reaches INTO the child process, not just the loop
              // around it: without this a Stop pressed during a multi-GB group
              // waited out the whole invocation.
              ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
              // S-3: the list of every source path stays in the private folder.
              ...(privateDir === null ? {} : { listDir: privateDir.dir }),
              ...(onPercent === undefined
                ? {}
                : {
                    onProgress: (p: SevenZipProgress) => {
                      const overall = Math.max(
                        lastPercent,
                        overallSevenZipPercent(p.percent, cumulative, totalWeight),
                      );
                      const current = p.current ?? lastCurrent;
                      if (overall === lastPercent && current === lastCurrent) return;
                      lastPercent = overall;
                      lastCurrent = current;
                      onPercent(overall, current, byteTotal);
                    },
                  }),
            },
          );
          packed -= reportSevenZipSkips(
            outcome,
            plan,
            members.map(([, group]) => (group.root !== '' ? group.root : plan.cwd)),
            ctx,
          );
        } finally {
          // The staging tree holds hardlinks, but leaving it behind would
          // litter the user's source volume after every run.
          await removeSevenZipStaging(groupPlans);
        }
      }
      // Every group is in the archive: the bar ends at its end even when
      // 7-Zip's last frame said 99 %.
      onPercent?.(100, lastCurrent, byteTotal);
    } else {
      // zip / tar.gz: ONE packEntries call for all groups. Calling it once per
      // group would have each call overwrite the previous archive.
      const entries: Array<{ absolutePath: string; entryName: string }> = [];
      for (const [name] of groups) {
        throwIfAborted(ctx.signal);
        // `plans` is the single source of entry names (M2/L7). Re-deriving
        // them from `relativeEntry` here is what let a POSIX filename holding
        // backslashes reach the ZIP/TAR headers verbatim.
        for (const entry of plans.get(name) ?? []) {
          entries.push({
            absolutePath: entry.file,
            entryName: path.posix.join(name, entry.entryName),
          });
        }
      }
      packed = entries.length;
      throwIfAborted(ctx.signal);
      const extension = extensionFor(options);
      // The zip / tar writers DROP an entry they cannot stat or open instead
      // of failing. Without this hook that drop is silent, and a zip
      // Sicherung could be recorded as a success while being a file short.
      // The 7-Zip path reports its skips through `reportSevenZipSkips` — same
      // input, same channel, whichever format the user picked.
      const refusals: unknown[] = [];
      let written: string;
      try {
        written = await packEntries(entries, {
          format: options.format,
          outputName: path.basename(target).slice(0, -extension.length),
          destDir: buildDir,
          ...(knownSizes === undefined ? {} : { knownSizes }),
          onSkip: (file, err) => {
            packed -= 1;
            if (!ctx.onFileError(file, err)) refusals.push(err);
          },
          // Review 2026-11-12 #63: each file is announced as the writer
          // reaches it (not all up front, which read "N of N" from the first
          // second), and Stop reaches every entry instead of waiting for the
          // whole archive.
          ...(ctx.onFile === undefined
            ? {}
            : {
                onEntry: (file: string, index: number): void => ctx.onFile?.(file, index, total),
              }),
          ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
        });
      } catch (err) {
        // One code for a cancelled Sicherung, whichever writer saw the Stop.
        if (err instanceof WorkflowAbortedError) throw new BackupAbortedError();
        throw err;
      }
      // `onSkip` cannot abort the writer mid-archive, so a refusal is honoured
      // here — before the rename, so the staging directory takes the partial
      // archive with it and nothing incomplete reaches the caller.
      if (refusals.length > 0) throw refusals[0];
      // `packEntries` picks the extension itself; if it ever picks a different
      // one, move it onto the name we promised rather than failing the rename.
      if (written !== staged) await fsp.rename(written, staged);
    }
    if (packed === 0) throw new BackupEmptyError(path.dirname(target));
    if (privateDir === null) {
      await moveIntoPlace(destStaged, target);
    } else {
      const transfer = await transferVerified(privateDir, staged, destStaged, ctx);
      verified.recoveredMismatches = transfer.recoveredMismatches;
      // A Stop between the read-back and the publish must not publish (and
      // record) an archive under a run that is already marked cancelled.
      throwIfAborted(ctx.signal);
      await moveIntoPlace(destStaged, target);
      verified.sha256 = await confirmPublished(target, transfer.sha256, transfer.bytes, ctx);
    }
    // How many files reached the archive — the run's "files copied" (§A.3).
    return packed;
  } finally {
    // The ONLY place a failed packed artifact is deleted (see the header):
    // on failure this discards whatever 7-Zip managed to write, on success it
    // removes the now-empty staging directory. BY NAME (B-2): the archive,
    // 7-Zip's `<archive>.tmp` and our marker, then a non-recursive `rmdir` —
    // never `rm -r` on a predictable path in a destination other accounts may
    // write. A cleanup error must not mask the real error — nor turn a
    // finished backup into a reported failure — so it is reported, and the
    // next run's `sweepOrphanTempArtifacts` tries again.
    await removeOwnFilesAndDir(tmpDir, artifactStagingNames(artifactName)).catch((e: unknown) =>
      ctx.onStagingLeftover?.(tmpDir, e),
    );
    liveArtifactStaging.delete(tmpDir);
    // §C: the private folder goes with every outcome, by name too. A failed
    // removal costs local disk only; the next run's sweep collects it.
    if (privateDir !== null) {
      const dir = privateDir.dir;
      await privateDir.cleanup().catch((e: unknown) => ctx.onStagingLeftover?.(dir, e));
    }
    releaseSpace();
  }
}

/**
 * The names an archive's destination `.tmp` folder can hold — every one of
 * them written by this module: the owner marker, the archive, and the
 * `<archive>.tmp` 7-Zip rewrites into on every append (legacy build in the
 * destination).
 */
function artifactStagingNames(artifactName: string): string[] {
  return [STAGING_MARKER_NAME, artifactName, `${artifactName}.tmp`];
}

/**
 * §C.2 step 2: what the work folder must hold — the pre-flight sizes (B.3).
 * A 7z built by several invocations needs more: every append makes 7-Zip
 * rewrite the archive into a temp file beside it, so at the last append the
 * old archive and the new one exist side by side. `batches` are the
 * invocations (`sevenZipBatches`); without them, one per group.
 */
export function stagingBytesNeeded(
  groups: Map<string, BackupSourceGroup>,
  format: BackupOptions['format'],
  batches: ReadonlyArray<readonly string[]> = [...groups.keys()].map((name) => [name]),
): number {
  const sizes = batches.map((batch) =>
    batch.reduce((sum, name) => sum + (groups.get(name)?.bytes ?? 0), 0),
  );
  const total = sizes.reduce((sum, b) => sum + b, 0);
  if (format !== '7z' || sizes.length < 2) return total;
  return total + (total - (sizes.at(-1) ?? 0));
}

/** Whether `planGroupForSevenZip` takes its fast path (no staging tree). */
function isSevenZipFastPath(
  name: string,
  group: BackupSourceGroup,
  planned: readonly PlannedEntry[],
): boolean {
  return (
    !planned.some((entry) => entry.reason !== null) &&
    group.root !== '' &&
    path.basename(group.root) === name
  );
}

/**
 * Review 2026-11-12 #133: the group names of each 7-Zip invocation, in run
 * order. Groups on the fast path whose working directory (`dirname(root)`)
 * is the same — sibling source folders — share ONE invocation; every other
 * group (a staged one, a different parent) keeps its own. Each extra
 * invocation makes 7-Zip rewrite the whole archive built so far, so this
 * saves that I/O and the room it needed in the work folder. A pure function
 * of the plan, so the space reservation can use it before anything is
 * written.
 */
export function sevenZipBatches(
  groups: Map<string, BackupSourceGroup>,
  plans: Map<string, PlannedEntry[]>,
): string[][] {
  const batches: string[][] = [];
  const byCwd = new Map<string, string[]>();
  for (const [name, group] of groups) {
    if (!isSevenZipFastPath(name, group, plans.get(name) ?? [])) {
      batches.push([name]);
      continue;
    }
    const cwd = path.dirname(group.root);
    const key = process.platform === 'win32' ? cwd.toLowerCase() : cwd;
    const batch = byCwd.get(key);
    if (batch === undefined) {
      const fresh = [name];
      byCwd.set(key, fresh);
      batches.push(fresh);
    } else {
      batch.push(name);
    }
  }
  return batches;
}

/** Copies of one finished archive before the step gives up (§C.2 step 5). */
const TRANSFER_ATTEMPTS = 3;
const TRANSFER_RETRY_DELAY_MS = 1_000;

/**
 * §C.2 steps 4–6: copy the locally built archive into the destination's
 * `.tmp` in ONE piece, hashing what is sent, read it back FROM THE
 * DESTINATION and compare. A failed or mismatching copy is repeated from the intact LOCAL
 * archive; only after the last attempt the run fails.
 *
 * S-2: the archive is opened ONCE. Every copy reads that one handle and
 * hashes what it sends, so the bytes hashed are the bytes sent; the folder
 * identity is checked after the open. The first attempt's digest is the
 * reference for every retry (#34: there is no separate local hash pass).
 *
 * I-6: every failed attempt that is retried goes out through
 * `ctx.onTransferRetry` — never swallowed — and the mismatches among them are
 * counted for the caller (`recoveredMismatches`).
 */
async function transferVerified(
  privateDir: PrivateStagingDir,
  built: string,
  destStaged: string,
  ctx: BackupIoContext,
): Promise<{ sha256: string; bytes: number; recoveredMismatches: number }> {
  throwIfAborted(ctx.signal);
  const source = await fsp.open(built, 'r');
  try {
    await privateDir.assertIntact();
    const st = await source.stat();
    if (!st.isFile()) throw new StagingNotPrivateError(built, 'the archive is not a plain file');
    const total = st.size;
    const tick =
      (phase: TransferPhase) =>
      (done: number): void => {
        throwIfAborted(ctx.signal);
        ctx.onTransfer?.(phase, done, total);
      };
    // Review 2026-11-12 #34: no separate hash pass over the local archive.
    // `copyVerified` hashes exactly the bytes it sends (S-2) and proves the
    // destination read back the same, so the first digest it sees IS the
    // archive's. It becomes the reference every later attempt must match —
    // a local archive that changed between attempts is still a mismatch.
    let reference: string | undefined;
    let mismatches = 0;
    for (let attempt = 1; ; attempt++) {
      tick('copy')(0);
      try {
        const { sha256 } = await copyVerified(source, destStaged, {
          onCopy: tick('copy'),
          onVerify: tick('verify'),
        });
        reference ??= sha256;
        if (sha256 !== reference) {
          throw new BackupVerifyMismatchError(destStaged, reference, sha256);
        }
        return { sha256, bytes: total, recoveredMismatches: mismatches };
      } catch (err) {
        if (err instanceof BackupAbortedError) throw err;
        // A read-back mismatch still says what was SENT: that is the local
        // archive's digest, and later attempts are held to it.
        if (err instanceof BackupVerifyMismatchError) reference ??= err.expected;
        // The local archive is intact: copy it AGAIN instead of letting the
        // step's retry rebuild it from the sources (hours for a large backup).
        // By name, a file this run wrote; a failed unlink surfaces as the
        // next attempt's EEXIST.
        await fsp.unlink(destStaged).catch(() => undefined);
        if (attempt >= TRANSFER_ATTEMPTS) {
          throw err instanceof BackupVerifyMismatchError
            ? err
            : new BackupTransferFailedError(destStaged, err);
        }
        if (err instanceof BackupVerifyMismatchError) mismatches++;
        ctx.onTransferRetry?.(attempt, TRANSFER_ATTEMPTS, err);
        await new Promise((resolve) => setTimeout(resolve, TRANSFER_RETRY_DELAY_MS));
        throwIfAborted(ctx.signal);
      }
    }
  } finally {
    await source.close();
  }
}

/**
 * Security review B-1: hash the archive AGAIN under its final name.
 *
 * The read-back proved the bytes in `<target>.tmp/`, a folder with a
 * predictable name in a destination other accounts may write to; between
 * that read-back and the link / rename they could be swapped. Only the hash
 * of the file AT `target` may go into the ledger. Any difference — and any
 * failure or Stop during this check — removes the published archive again
 * (`unpublish`) and fails the run: nothing is recorded, retention does not
 * run, older backups stay as they were. One extra read of the archive.
 */
async function confirmPublished(
  target: string,
  expected: string,
  total: number,
  ctx: BackupIoContext,
): Promise<string> {
  let actual: string;
  try {
    ctx.onTransfer?.('confirm', 0, total);
    actual = await hashFile(target, (done) => {
      throwIfAborted(ctx.signal);
      ctx.onTransfer?.('confirm', done, total);
    });
  } catch (err) {
    await unpublish(target, err);
    throw err;
  }
  if (actual !== expected) {
    const mismatch = new BackupVerifyMismatchError(target, expected, actual);
    await unpublish(target, mismatch);
    throw mismatch;
  }
  return actual;
}

/**
 * Take a just-published archive off its name again. By name — it is a file
 * this run created there a moment ago. If even that fails, a file that is NOT
 * a verified backup carries the artifact's name, so the run fails louder
 * still, naming the path (`BACKUP_PARTIAL_LEFT_BEHIND`).
 */
async function unpublish(target: string, cause: unknown): Promise<void> {
  try {
    await fsp.unlink(target);
  } catch (removeError) {
    if (removeError instanceof Error && 'code' in removeError && removeError.code === 'ENOENT') {
      return;
    }
    throw new BackupPartialLeftBehindError(target, cause, removeError);
  }
}

/**
 * Where a group's hardlink staging tree is built.
 *
 * S7. For a named group this is the source ROOT — a path the caller already
 * put through `resolveSafePath`, so both the `mkdtemp` and the sweep's
 * recursive delete happen inside the allowlist. It used to be
 * `dirname(root)`, one level above the policy boundary.
 *
 * The unassigned bucket has no root of its own; its files came from anywhere
 * the selection reached, and every one of them was validated individually, so
 * the directory holding the first of them is inside the allowlist too.
 *
 * `createBackup` sweeps exactly these anchors, so "where orphans are looked
 * for" and "where they are created" cannot drift apart.
 */
function stagingAnchorFor(group: BackupSourceGroup): string {
  return group.root !== '' ? group.root : path.dirname(group.files[0] ?? '.');
}

interface SevenZipGroupPlan {
  cwd: string;
  relativePaths: string[];
  /** The source file behind each `relativePaths` entry, index for index. */
  files: string[];
  /** Temporary hardlink tree to delete afterwards, or null when unused. */
  stagingDir: string | null;
  /** #68: frees the work-folder room a copied staging tree reserved. */
  releaseSpace?: () => void;
}

/**
 * Review 2026-11-12 #68: the base of a group's name. A filesystem root has
 * no basename, and `sanitiseComponent('')` made it `_` — a drive-root backup
 * unpacked into a folder named `_`. `D:\` is now `D`, POSIX `/` is `root`.
 */
function rootGroupBase(root: string): string {
  const base = path.basename(root);
  if (base !== '') return base;
  const drive = path.parse(root).root.replace(/[:\\/]/g, '');
  return drive === '' ? 'root' : drive;
}

/**
 * Where a 7-Zip group's staging tree goes when hardlinks are not available
 * (review 2026-11-12 #68): the run's private work folder, with the room
 * reserved first. Unset (no work folder): the legacy in-place copy.
 */
interface SevenZipCopyFallback {
  dir: string;
  reserve: (bytes: number) => Promise<() => void>;
}

/**
 * Work out the working directory and relative paths for one 7-Zip call.
 *
 * The common case needs no staging: with `cwd = dirname(root)` the entry
 * names already read `<basename>/<rel>`. Staging is only needed when the
 * folder name on disk is NOT the group name — a duplicate basename that was
 * renamed to `data_2`, or the `_unzugeordnet` bucket whose files come from
 * everywhere. 7-Zip has no rename switch, so the group is hardlinked into
 * `<stage>/<groupName>/…` and archived from there.
 */
async function planGroupForSevenZip(
  name: string,
  group: BackupSourceGroup,
  planned: PlannedEntry[],
  signal?: AbortSignal,
  copyFallback?: SevenZipCopyFallback,
): Promise<SevenZipGroupPlan> {
  // M2/L4/L7. The fast path hands 7-Zip REAL filesystem paths relative to
  // `cwd`, so the name in the archive is the name on disk and there is
  // nothing to rewrite it with. Whenever the safe entry name differs from
  // what is on disk — a POSIX filename holding backslashes or a newline, two
  // files colliding on one name — the group therefore goes through the
  // staging tree, which is the mechanism this module already had for exactly
  // this problem ("the folder name on disk is NOT the group name").
  //
  // That also closes the 7-Zip list file's own newline hazard: the list is
  // newline-delimited, and only the STAGED relative paths ever go into it.
  if (isSevenZipFastPath(name, group, planned)) {
    return {
      cwd: path.dirname(group.root),
      relativePaths: planned.map((entry) => path.join(name, entry.relative)),
      files: planned.map((entry) => entry.file),
      stagingDir: null,
    };
  }

  // Review 2026-11-12 #68: the tree is built next to the files (a hardlink
  // only works on their volume). Where hardlinks are not available (a NAS
  // share, exFAT/FAT) every file used to be COPIED there — inside the user's
  // source — with no Stop, no space check, and the half-built tree left
  // behind on a failure. Now a Stop is honoured per file, a failure removes
  // the tree, and with a private work folder the copies go there instead,
  // after its room is reserved.
  let stagingDir = await makeStagingDir(stagingAnchorFor(group));
  let releaseSpace: (() => void) | undefined;
  // Built from what ACTUALLY landed, never from the input list. A path that is
  // in `relativePaths` but missing from the staging tree makes 7-Zip fail the
  // whole group, which would make the per-file tolerance below illusory.
  const stagedRelatives: string[] = [];
  const stagedFiles: string[] = [];
  try {
    let linking = true;
    for (let i = 0; i < planned.length; i++) {
      throwIfAborted(signal);
      const entry = planned[i] as PlannedEntry;
      const file = entry.file;
      // The SAFE name, not the on-disk one: this is the name 7-Zip will record.
      const rel = entry.entryName.split('/').join(path.sep);
      const destination = path.join(stagingDir, name, rel);
      await fsp.mkdir(path.dirname(destination), { recursive: true });
      if (linking) {
        try {
          await fsp.link(file, destination);
          stagedRelatives.push(path.join(name, rel));
          stagedFiles.push(file);
          continue;
        } catch {
          // EXDEV / EPERM / EMLINK: no hardlink available here. Copying is not
          // a per-file *error* — the file still reaches the archive — so it is
          // not reported; only a failing copy is.
          linking = false;
          if (copyFallback !== undefined) {
            // Start over in the private work folder: nothing is copied into
            // the user's source. The links made so far go with the old tree.
            releaseSpace = await copyFallback.reserve(group.bytes ?? 0);
            await fsp.rm(stagingDir, { recursive: true, force: true });
            stagingDir = await makeStagingDir(copyFallback.dir);
            stagedRelatives.length = 0;
            stagedFiles.length = 0;
            i = -1;
            continue;
          }
        }
      }
      // COPYFILE_EXCL is load-bearing: two selected files can map to the same
      // name inside a group (the `_unzugeordnet` bucket maps every file to its
      // bare basename), and a plain copy would overwrite one with the other,
      // leaving one file in the archive where the user selected two, silently.
      try {
        await fsp.copyFile(file, destination, fsConstants.COPYFILE_EXCL);
      } catch (copyErr) {
        // NOT tolerated (see BackupWriteFailedError). Dropping the file here
        // and carrying on would hand 7-Zip a shorter list than the user
        // selected and still produce an archive the ledger calls complete.
        // A staging failure is a full-disk / permission / collision fault,
        // not a per-file source problem — `collectReadableInputs` already
        // filtered those out.
        throw new BackupWriteFailedError(file, copyErr);
      }
      stagedRelatives.push(path.join(name, rel));
      stagedFiles.push(file);
    }
  } catch (err) {
    // This run made the tree a moment ago; nobody else writes into it.
    await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    releaseSpace?.();
    throw err;
  }
  return {
    cwd: stagingDir,
    relativePaths: stagedRelatives,
    files: stagedFiles,
    stagingDir,
    ...(releaseSpace === undefined ? {} : { releaseSpace }),
  };
}

/**
 * One invocation's plan from the plans of its groups (#133). A batch of
 * several groups holds only fast-path plans of one cwd; `files` stays
 * aligned index for index with `relativePaths`, which is what maps a skip
 * back to its source file.
 */
function mergeSevenZipPlans(plans: SevenZipGroupPlan[]): SevenZipGroupPlan {
  const [first, ...rest] = plans;
  if (first === undefined) return { cwd: '', relativePaths: [], files: [], stagingDir: null };
  if (rest.length === 0) return first;
  for (const plan of rest) {
    if (plan.cwd !== first.cwd || plan.stagingDir !== null || first.stagingDir !== null) {
      throw new SyncVaultError(
        'Internal error: only sibling folders without a staging tree share a 7-Zip invocation.',
        'BACKUP_SEVENZIP_BATCH',
      );
    }
  }
  return {
    cwd: first.cwd,
    relativePaths: plans.flatMap((plan) => plan.relativePaths),
    files: plans.flatMap((plan) => plan.files),
    stagingDir: null,
  };
}

/** Remove the hardlink staging trees of `plans` (recursive: this run made them). */
async function removeSevenZipStaging(plans: readonly SevenZipGroupPlan[]): Promise<void> {
  for (const plan of plans) {
    try {
      if (plan.stagingDir) await fsp.rm(plan.stagingDir, { recursive: true, force: true });
    } finally {
      plan.releaseSpace?.();
    }
  }
}

/**
 * Route what one 7-Zip invocation skipped (exit 1, CORE-6) to `onFileError`
 * and return how many files are NOT in the archive.
 *
 * `wheres` names the source folders of the invocation, reported as a whole
 * when 7-Zip's output names no file we can match.
 *
 * A refusal from `onFileError` throws, which `writePackedArtifact`'s
 * `finally` turns into "no artifact" — the same contract as the pre-flight.
 */
function reportSevenZipSkips(
  outcome: SevenZipAppendResult,
  plan: SevenZipGroupPlan,
  wheres: readonly string[],
  ctx: BackupIoContext,
): number {
  if (outcome.warning === null) return 0;
  const fileOf = new Map<string, string>();
  plan.relativePaths.forEach((rel, i) => {
    const file = plan.files[i];
    if (file !== undefined) fileOf.set(rel, file);
  });
  const detail = outcome.warning;
  if (outcome.skipped.length === 0) {
    // Exit 1 and no listed path we can recognise in 7-Zip's text. Which files
    // are missing is unknown, so each group of the invocation is reported as
    // a whole — the run is flagged, never recorded as clean.
    for (const where of wheres) {
      const err = new BackupSourceSkippedError(where, detail);
      if (!ctx.onFileError(where, err)) throw err;
    }
    return 0;
  }
  for (const rel of outcome.skipped) {
    const file = fileOf.get(rel) ?? path.join(plan.cwd, rel);
    const err = new BackupSourceSkippedError(file, detail);
    if (!ctx.onFileError(file, err)) throw err;
  }
  return outcome.skipped.length;
}

/**
 * Move the finished archive from the staging directory onto its real name
 * WITHOUT the silent replacement `rename` would do.
 *
 * `rename` overwrites an existing destination. The name was chosen before the
 * build, which for a large backup is minutes earlier, so a target appearing in
 * between is entirely possible — and invariant 2 says nothing is ever
 * overwritten. `link` refuses an existing destination, which is exactly the
 * guarantee the run-folder branch gets from its non-recursive `mkdir`.
 */
async function moveIntoPlace(staged: string, target: string): Promise<void> {
  // ENG-6: flush the finished archive to the device before it takes the
  // artifact's name. Otherwise a power loss right after the link / rename can
  // leave a zero-length or torn file under a name the ledger records as a
  // complete backup — which retention then counts as one of the kept ones.
  // 'r+': FlushFileBuffers on Windows needs a handle with write access.
  const handle = await fsp.open(staged, 'r+');
  try {
    await handle.datasync();
  } finally {
    await handle.close();
  }
  try {
    // L6 / #105: link, or reserve-then-rename where there are no hard links;
    // a taken name is an EEXIST and nothing is replaced.
    await claimNameExclusive(staged, target);
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'EEXIST') {
      throw new BackupTargetExistsError(target);
    }
    throw err;
  }
}

/**
 * Staging tree inside the source root, so hardlinks stay on the same
 * filesystem. A read-only source volume falls back to the OS temp dir, where
 * the links will degrade to copies.
 *
 * S6: the owner marker is written before the caller links a single file into
 * the tree, so "has content but no marker" is a state we never produce and
 * the sweep can treat an unmarked tree as somebody else's.
 */
async function makeStagingDir(anchor: string): Promise<string> {
  let dir: string;
  try {
    dir = await fsp.mkdtemp(path.join(anchor, STAGING_PREFIX));
  } catch {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), STAGING_PREFIX));
  }
  await writeOwnerMarker(dir, 'backup-staging');
  return dir;
}

/**
 * Folder path: build the whole tree under `<target>.tmp`, rename it to
 * `target` once every file is in, remove the `.tmp` if anything fails.
 *
 * Review 2026-11-12 #8: the tree used to be written under the artifact's REAL
 * name from the first file on. A run killed mid-way (reboot, power loss, the
 * service stopped after its deadline) never reached the cleanup and left a
 * dated folder holding a subset of the files: in Explorer it looked exactly
 * like a complete backup, it had no ledger row, and nothing ever swept it.
 * Now a leftover is named `.tmp` and carries the owner marker, so
 * `sweepOrphanTempArtifacts` reports it (`BACKUP_STAGING_LEFTOVER`) on every
 * run — B-2 still never deletes a tree in the destination.
 *
 * Every file is flushed before it takes its name (`copyFileTo` stages and
 * `datasync`s), so the rename publishes bytes that are on the device.
 *
 * ABORT GRANULARITY: here the signal really is honoured per file — the loop
 * checks it before every copy, so cancelling a 10 000-file run folder stops
 * within one file instead of running the plan to completion (STABILITY-H1).
 */
async function writeRunFolder(
  target: string,
  groups: Map<string, BackupSourceGroup>,
  plans: Map<string, PlannedEntry[]>,
  ctx: BackupIoContext,
  total: number,
): Promise<number> {
  const stagingDir = stagingPathFor(target);
  // Non-recursive on purpose: `resolveArtifactName` proved both `target` and
  // `<target>.tmp` free, so an EEXIST here means something appeared in
  // between and we must NOT write into it. It also stays outside the try —
  // the cleanup below must never be able to delete a folder this run did not
  // create.
  try {
    await fsp.mkdir(stagingDir);
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'EEXIST') {
      throw new BackupTargetExistsError(stagingDir);
    }
    throw err;
  }
  // CORE-12: live BEFORE anything can see it, so a concurrent job's sweep in
  // the same destination leaves it alone.
  liveArtifactStaging.add(stagingDir);
  try {
    // The marker is what lets a later sweep prove a leftover is ours.
    await writeOwnerMarker(stagingDir, 'artifact-staging');
    // One copy per file, not per group: a group-sized call aborts on its
    // first bad file and would take the rest of the group with it. The run
    // folder is brand new, so an existing name can only be a genuine bug —
    // which is exactly when it should fire loudly.
    //
    // L8: the destination comes from the SAME plan the archive writers use.
    // `copyFiles`' own `path.relative(sourceRoot, src)` carried no escape
    // guard and no de-duplication, so the unpacked format was the one place
    // where neither M2's containment nor L7's collision handling applied.
    const work: Array<{ file: string; dest: string }> = [];
    for (const [name] of groups) {
      for (const entry of plans.get(name) ?? []) {
        work.push({
          file: entry.file,
          dest: path.join(stagingDir, name, ...entry.entryName.split('/')),
        });
      }
    }
    // Review 2026-11-12 #20: RUN_FOLDER_COPY_CONCURRENCY copies in flight, in
    // plan order — one at a time, a NAS made the per-file round trips the
    // whole cost. The first stop reason (a write failure, a refused skip, a
    // Stop) ends the dispatch; every copy in flight settles before it is
    // thrown, so the cleanup below never races a copy into `.tmp`.
    let next = 0;
    let copied = 0;
    let stop: { reason: unknown } | undefined;
    const worker = async (): Promise<void> => {
      for (;;) {
        if (stop !== undefined) return;
        if (ctx.signal?.aborted === true) {
          stop = { reason: new BackupAbortedError() };
          return;
        }
        const index = next++;
        const item = work[index];
        if (item === undefined) return;
        // A listener that throws (an abort raised from it, a failing progress
        // emit) is a stop reason like any other — never a rejected worker
        // that lets Promise.all clean up while the other copies still write.
        try {
          ctx.onFile?.(item.file, index, total);
        } catch (err) {
          stop ??= { reason: err };
          return;
        }
        try {
          await copyFileTo(item.file, item.dest);
          copied += 1;
        } catch (err) {
          const verdict = await judgeRunFolderCopyFailure(item.file, err, ctx);
          if (verdict !== null) stop ??= { reason: verdict };
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.max(1, Math.min(RUN_FOLDER_COPY_CONCURRENCY, work.length)) }, () =>
        worker(),
      ),
    );
    if (stop !== undefined) throw stop.reason;
    // Defensive backstop only, now that no write error is swallowed: the
    // pre-flight already refuses an empty input list, so reaching zero here
    // means the grouping produced no files at all. Refuse it for the same
    // reason — an empty artifact would occupy a retention slot.
    if (copied === 0) throw new BackupEmptyError(path.dirname(target));
    throwIfAborted(ctx.signal);
    await publishRunFolder(stagingDir, target);
    return copied;
  } catch (err) {
    await discardFailedRunFolder(stagingDir, err);
    throw err;
  } finally {
    liveArtifactStaging.delete(stagingDir);
  }
}

/** Copies of an unpacked Sicherung in flight at once (#20; as `copyFiles`). */
const RUN_FOLDER_COPY_CONCURRENCY = 4;

/**
 * Review 2026-11-12 #66: which side a failed run-folder copy failed on —
 * decided by reading the SOURCE again, never by errno (`copyFile` reports one
 * errno for a two-sided operation; see {@link BackupWriteFailedError}).
 *
 * - The source can no longer be read to the end (it vanished after the
 *   pre-flight, a byte-range lock, permission lost): the file is reported as
 *   skipped through `onFileError`, like the packed formats do, and the run
 *   folder keeps the other files. `null` = carry on; a refusal is returned
 *   as the stop reason.
 * - The source reads fine: the destination is the suspect (`ENOSPC`, a
 *   dropped share) and the run fails with `BackupWriteFailedError`, nothing
 *   recorded — invariant 1 is unchanged.
 */
async function judgeRunFolderCopyFailure(
  file: string,
  err: unknown,
  ctx: BackupIoContext,
): Promise<unknown> {
  if (err instanceof WorkflowAbortedError) return new BackupAbortedError();
  const source = await sourceStillReadable(file, ctx.signal);
  if (source === 'aborted') return new BackupAbortedError();
  if (source === 'readable') return new BackupWriteFailedError(file, err);
  const skipped = new BackupSourceSkippedError(
    file,
    `it could not be read when it was copied (${err instanceof Error ? err.message : 'read error'})`,
  );
  return ctx.onFileError(file, skipped) ? null : skipped;
}

/**
 * Whether `file` can be opened and read to its end as a regular file. The
 * read honours a Stop between chunks — a multi-GB source over a dropped
 * share must not hold the run past the user's Stop.
 *
 * Security review 2026-11-13 #6: judged through the OPENED handle, never by
 * `lstat`. The pre-flight follows links, so a source may be a link to a
 * readable file; `lstat` called it "not a file", and a destination failure
 * (ENOSPC, a dropped share) became a source skip and a short, published run
 * folder. Only an open, stat or read failure means "unreadable".
 */
async function sourceStillReadable(
  file: string,
  signal?: AbortSignal,
): Promise<'readable' | 'unreadable' | 'aborted'> {
  let handle: FileHandle | undefined;
  try {
    handle = await fsp.open(file, 'r');
    if (!(await handle.stat()).isFile()) return 'unreadable';
    const buffer = Buffer.alloc(64 * 1024);
    for (;;) {
      if (signal?.aborted === true) return 'aborted';
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) return 'readable';
    }
  } catch {
    return 'unreadable';
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Give the finished `<target>.tmp` its real name.
 *
 * `rename` of a directory replaces an EMPTY directory at the destination on
 * POSIX (Windows refuses), so the name is checked right before; a folder that
 * appeared there is refused (`BACKUP_TARGET_EXISTS`), never written into.
 * The remaining window can at most replace an empty folder created in the
 * same instant — no data in it to lose.
 *
 * The owner marker belongs to staging, not to the backup, but it is removed
 * only AFTER the rename: a kill in between must leave a MARKED `.tmp` the
 * sweep reports, not an unmarked one it silently skips. A kill after the
 * rename leaves a stray marker in an unledgered folder, which is no worse.
 *
 * Windows refuses to move a directory while any file below it is held open
 * without delete sharing — an AV scan on close, the indexer, a sync client,
 * an SMB client. Such a lock is brief, so EPERM / EACCES / EBUSY is retried
 * for {@link PUBLISH_RENAME_BUDGET_MS} while the real name is still free,
 * instead of throwing away a tree that may have taken hours to copy.
 */
async function publishRunFolder(stagingDir: string, target: string): Promise<void> {
  let taken = true;
  try {
    await fsp.lstat(target);
  } catch (err) {
    if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) throw err;
    taken = false;
  }
  if (taken) throw new BackupTargetExistsError(target);
  const deadline = Date.now() + PUBLISH_RENAME_BUDGET_MS;
  let delay = PUBLISH_RENAME_FIRST_DELAY_MS;
  for (;;) {
    try {
      await fsp.rename(stagingDir, target);
      break;
    } catch (err) {
      const code = err instanceof Error && 'code' in err ? err.code : undefined;
      if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EPERM') {
        // Only a taken name is "exists" — anything else is the real error.
        if (await fileExists(target)) throw new BackupTargetExistsError(target);
      }
      const transient = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
      if (!transient || Date.now() + delay > deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, PUBLISH_RENAME_MAX_DELAY_MS);
    }
  }
  await fsp.unlink(path.join(target, STAGING_MARKER_NAME));
}

/** How long the publishing rename keeps retrying a transient lock. */
const PUBLISH_RENAME_BUDGET_MS = 20_000;
const PUBLISH_RENAME_FIRST_DELAY_MS = 100;
const PUBLISH_RENAME_MAX_DELAY_MS = 2_000;

/**
 * Remove this run's failed `<target>.tmp`. Recursive, because this run
 * created it a moment ago (non-recursive `mkdir`) and nobody else writes
 * into it — the folder under the real name is never touched from here.
 *
 * When even that fails, the folder stays under its `.tmp` name with the
 * owner marker (re-written if the failure came after the publish step took
 * it), so it can never pass for a backup and the next runs' sweep reports
 * it. The run fails naming the path (`BACKUP_PARTIAL_LEFT_BEHIND`): B-2
 * never deletes a tree in the destination, so the user has to.
 */
async function discardFailedRunFolder(stagingDir: string, cause: unknown): Promise<void> {
  try {
    await fsp.rm(stagingDir, { recursive: true, force: true });
  } catch (removeError) {
    await writeOwnerMarker(stagingDir, 'artifact-staging').catch(() => undefined);
    throw new BackupPartialLeftBehindError(stagingDir, cause, removeError);
  }
}

/**
 * `<target>.tmp` staging directories of the backups running in THIS process.
 *
 * Every run of the service shares one pid, so a marker's pid cannot tell a
 * concurrent run from a crashed one; this set can. A directory in it is never
 * swept, whatever its marker or age says.
 */
const liveArtifactStaging = new Set<string>();

/** Whether a process with this pid exists (EPERM: it exists, not ours). */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err instanceof Error && 'code' in err && err.code === 'EPERM';
  }
}

/** What one `sweepOrphanTempArtifacts` call did. */
export interface TempSweepReport {
  removed: string[];
  failed: Array<{ path: string; error: unknown }>;
}

export interface TempSweepOptions {
  /**
   * Called once for every orphan that could not be removed (a locked file
   * inside it, a dropped share). The sweep never throws over one: an orphan
   * left behind costs disk, a failed backup costs a backup.
   */
  onWarning?: (absolutePath: string, error: unknown) => void;
  /** Injected so specs are deterministic. */
  now?: number;
  /**
   * How long another LIVE process's staging directory is protected. Past
   * this age it is assumed to belong to a reused pid, not to a running
   * backup — no archive this tool builds takes a day to start.
   */
  maxAgeMs?: number;
}

/**
 * Remove orphaned `.tmp` staging directories left by a crashed earlier run.
 *
 * CORE-12. This used to `rm -rf` every `<prefix>*.tmp` entry in the
 * destination: a stranger's folder or file that happened to share the
 * prefix, and the in-flight staging directory of a concurrent backup with
 * the same prefix (two jobs pointed at one folder). And one locked `.tmp`
 * made the uncaught `rm` error fail every later backup of that job.
 *
 * A directory is now removed only when ALL of these hold:
 *   - its name starts with this job's prefix and ends in `.tmp` (an empty
 *     prefix sweeps nothing — a template starting with a date token would
 *     otherwise match everything);
 *   - it is a real directory (`lstat`, never a symlink, never a file);
 *   - it carries our `artifact-staging` owner marker (S6's rule, applied to
 *     the destination side);
 *   - it does not belong to a backup running right now: not in this
 *     process's live set, and not marked by another live process within
 *     `maxAgeMs`.
 * An UNMARKED directory is only `rmdir`-ed, which cannot take content with
 * it: the empty shell of a run killed between `mkdir` and the marker write.
 *
 * Security review B-2: a MARKED one is removed by name only — the marker,
 * the archive its name implies (`<archive>.tmp` → `<archive>`) and 7-Zip's
 * `<archive>.tmp` — then a non-recursive `rmdir`. Never `rm -r`: this runs as
 * LocalSystem or the service SID against shared destinations, the name is
 * predictable and the marker forgeable. Anything else inside — a stranger's
 * file, a failed run folder parked as `<target>.tmp` — keeps the folder and
 * is reported (`BACKUP_STAGING_LEFTOVER`) every run until removed by hand.
 *
 * Failures are reported per entry through `onWarning` and in the returned
 * report; the sweep itself never throws.
 */
export async function sweepOrphanTempArtifacts(
  destDir: string,
  namePrefix: string,
  options: TempSweepOptions = {},
): Promise<TempSweepReport> {
  const report: TempSweepReport = { removed: [], failed: [] };
  if (namePrefix === '') return report;

  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? 24 * 60 * 60 * 1000;
  const resolved = path.resolve(destDir);
  let entries: Dirent[];
  try {
    entries = await fsp.readdir(resolved, { withFileTypes: true });
  } catch {
    return report; // destination does not exist yet — nothing to sweep
  }
  for (const entry of entries) {
    if (!entry.name.startsWith(namePrefix) || !entry.name.endsWith('.tmp')) continue;
    const full = path.join(resolved, entry.name);
    if (liveArtifactStaging.has(full)) continue;
    try {
      const stat = await fsp.lstat(full);
      if (!stat.isDirectory()) continue;
      const marker = await readOwnerMarker(full, 'artifact-staging');
      if (marker === null) {
        // Unmarked: at most the empty shell of a run killed before the
        // marker landed. `rmdir` refuses a non-empty directory.
        await fsp.rmdir(full).then(
          () => report.removed.push(full),
          () => undefined,
        );
        continue;
      }
      const fresh = marker.createdAtMs !== null && now - marker.createdAtMs < maxAgeMs;
      const otherLiveProcess =
        marker.pid !== null && marker.pid !== process.pid && isProcessAlive(marker.pid);
      if (fresh && otherLiveProcess) continue;
      const artifactName = entry.name.slice(0, -'.tmp'.length);
      await removeOwnFilesAndDir(full, artifactStagingNames(artifactName));
      report.removed.push(full);
    } catch (error) {
      report.failed.push({ path: full, error });
      options.onWarning?.(full, error);
    }
  }
  return report;
}
