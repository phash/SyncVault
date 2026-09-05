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
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SyncVaultError } from '../../models/errors.js';
import {
  expandNameTemplate,
  nameTemplatePrefix,
  resolveArtifactName,
  stagingPathFor,
} from './backup-name.js';
import { appendGroupToArchive, findSevenZip, SevenZipNotFoundError } from './sevenzip.js';
import { packEntries } from './pack.js';
import { copyFileTo } from './copy.js';
import { planEntryNames, sanitiseComponent } from './entry-name.js';
import type { EntryRewriteReason, PlannedEntry } from './entry-name.js';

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
}

export interface BackupIoContext {
  /** Return true to continue after a per-file error, false to abort the run. */
  onFileError: (absolutePath: string, err: unknown) => boolean;
  /** Lets the name counter reserve paths that only exist in the ledger. */
  existsInLedger: (absolutePath: string) => boolean;
  onFile?: (absolutePath: string, index: number, total: number) => void;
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
}

/**
 * Named `BackupArtifactResult`, not `BackupResult`: the latter is already
 * exported from `core/src/index.ts` by the *config* backup service.
 */
export interface BackupArtifactResult {
  path: string;
  kind: BackupKind;
  namePrefix: string;
  size: number;
}

/** One source root and the input files that live under it. */
export interface BackupSourceGroup {
  /** Absolute source root, or `''` for the unassigned bucket. */
  root: string;
  files: string[];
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

/** What the marker file contains. Read back and checked, not just stat-ed. */
interface StagingMarker {
  tool: 'SyncVault';
  purpose: 'backup-staging';
  version: 1;
  pid: number;
  createdAt: string;
}

/** Write the owner marker into a freshly created staging tree. */
async function writeStagingMarker(dir: string): Promise<void> {
  const marker: StagingMarker = {
    tool: 'SyncVault',
    purpose: 'backup-staging',
    version: 1,
    pid: process.pid,
    createdAt: new Date().toISOString(),
  };
  await fsp.writeFile(path.join(dir, STAGING_MARKER_NAME), JSON.stringify(marker), 'utf8');
}

/**
 * True only when `dir` carries a marker this tool wrote.
 *
 * The CONTENT is checked, not just the filename: "prove it is ours" is the
 * whole point, and a stray file of that name proves nothing.
 */
export async function isOwnStagingDir(dir: string): Promise<boolean> {
  try {
    const raw = await fsp.readFile(path.join(dir, STAGING_MARKER_NAME), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return false;
    const record: Record<string, unknown> = { ...parsed };
    return record['tool'] === 'SyncVault' && record['purpose'] === 'backup-staging';
  } catch {
    return false;
  }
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
 * initial directory scan, often before `writeStagingMarker` has landed for a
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
 * a complete one to make room for it. Tolerating nothing has one failure
 * direction, and it is the safe one: a loud error, the partial artifact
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
 * Thrown when a failed backup's half-written folder could neither be removed
 * NOR renamed out of the way.
 *
 * A run folder carries the artifact's REAL name — nothing about it says
 * "partial" the way a `.tmp` does. Left there it is a folder that looks like
 * last night's backup, holds an arbitrary subset of the files, and has no
 * ledger row, so the tool will never list it, count it or clean it up. The
 * user is the only one who can, which is why this names the path and says
 * plainly that it is not a backup.
 */
export class BackupPartialLeftBehindError extends SyncVaultError {
  constructor(target: string, cause: unknown, removeError: unknown) {
    super(
      `The backup failed and its incomplete folder "${target}" could not be removed ` +
        `(${String(removeError)}). It is NOT a usable backup and is not recorded anywhere — ` +
        `delete it by hand. The failure that started this: ${String(cause)}`,
      'BACKUP_PARTIAL_LEFT_BEHIND',
      { target, cause: String(cause), removeError: String(removeError) },
    );
    this.name = 'BackupPartialLeftBehindError';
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
    const base = sanitiseComponent(path.basename(root)) || 'root';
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

/**
 * Drop inputs that cannot be read, reporting each one through `onFileError`.
 *
 * Sicherung §9 and CLAUDE.md both require that a single unreadable source
 * file is logged and the backup continues. `appendGroupToArchive` has no
 * per-file tolerance — one bad path fails the entire group — so the filtering
 * has to happen before the group list is built.
 *
 * CAVEAT, stated honestly: this NARROWS the window, it does not close it. A
 * file can still vanish or lose its permissions between this check and the
 * archiver or copier reading it. That residual case is NOT tolerated a second
 * time — it fails the run (`BackupWriteFailedError` on the unpacked and
 * staging paths, 7-Zip's own non-zero exit on the packed one), and the `.tmp`
 * / run-folder cleanup is what keeps it from leaving a partial artifact
 * behind. Tolerance lives here and only here.
 *
 * Directories are reported as errors rather than passed through: 7-Zip would
 * add a directory RECURSIVELY, silently re-including files the source step's
 * filters had excluded.
 */
async function collectReadableInputs(
  inputPaths: string[],
  ctx: BackupIoContext,
): Promise<string[]> {
  const usable: string[] = [];
  // S6: one marker read per candidate staging directory, not per file.
  const stagingVerdicts = new Map<string, boolean>();
  for (const file of inputPaths) {
    throwIfAborted(ctx.signal);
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
    if (await isInsideOwnStagingTree(file, stagingVerdicts)) continue;
    try {
      const stat = await fsp.stat(file);
      if (!stat.isFile()) throw new BackupSourceNotAFileError(file);
      await fsp.access(file, fsConstants.R_OK);
    } catch (err) {
      // Report the path the caller gave us, not the resolved one — that is
      // what the user recognises in the log.
      if (!ctx.onFileError(file, err)) throw err;
      continue;
    }
    // Normalise once so the whole module downstream can assume absolute
    // paths. The grouping and entry-name helpers resolve defensively too, so
    // this is belt-and-braces rather than the single line holding containment
    // up — but it keeps that assumption stated in one obvious place instead
    // of depending on `path.relative` silently resolving both its arguments.
    usable.push(path.resolve(file));
  }
  return usable;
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

  const files = await collectReadableInputs(inputPaths, ctx);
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

  if (options.packed) {
    await writePackedArtifact(target, groups, plans, options, ctx, files.length);
  } else {
    await writeRunFolder(target, groups, plans, ctx, files.length);
  }

  return { path: target, kind, namePrefix, size: await sizeOf(target, kind) };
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
 * single `packEntries` call that takes no signal, so cancelling it lands at
 * the boundary before or after that call. Either way nothing incomplete
 * escapes: the half-written archive lives in the staging directory and is
 * discarded with it.
 */
async function writePackedArtifact(
  target: string,
  groups: Map<string, BackupSourceGroup>,
  plans: Map<string, PlannedEntry[]>,
  options: BackupOptions,
  ctx: BackupIoContext,
  total: number,
): Promise<void> {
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
    if (err instanceof Error && 'code' in err && err.code === 'EEXIST') {
      throw new BackupTargetExistsError(tmpDir);
    }
    throw err;
  }
  const staged = path.join(tmpDir, path.basename(target));
  // How many files actually reached the archive. Tolerated per-file errors can
  // empty a backup out completely, and an empty artifact must never be handed
  // back: it would occupy exactly the retention slot `BackupEmptyError` exists
  // to protect. Counting the input list is not enough — every one of those
  // files can still fail after the pre-flight.
  let packed = 0;

  try {
    if (options.format === '7z') {
      const binary = findSevenZip();
      if (!binary) throw new SevenZipNotFoundError();
      let index = 0;
      for (const [name, group] of groups) {
        throwIfAborted(ctx.signal);
        // Progress for a packed backup is per group: 7-Zip reports nothing
        // back per file, so the whole group is announced before it is spawned.
        for (const file of group.files) ctx.onFile?.(file, index++, total);
        const plan = await planGroupForSevenZip(name, group, plans.get(name) ?? []);
        packed += plan.relativePaths.length;
        try {
          await appendGroupToArchive(
            binary,
            staged,
            { cwd: plan.cwd, relativePaths: plan.relativePaths },
            // Cancellation reaches INTO the child process, not just the loop
            // around it: without this a Stop pressed during a multi-GB group
            // waited out the whole invocation.
            { ...(ctx.signal === undefined ? {} : { signal: ctx.signal }) },
          );
        } finally {
          // The staging tree holds hardlinks, but leaving it behind would
          // litter the user's source volume after every run.
          if (plan.stagingDir) {
            await fsp.rm(plan.stagingDir, { recursive: true, force: true });
          }
        }
      }
    } else {
      // zip / tar.gz: ONE packEntries call for all groups. Calling it once per
      // group would have each call overwrite the previous archive.
      const entries: Array<{ absolutePath: string; entryName: string }> = [];
      let index = 0;
      for (const [name] of groups) {
        throwIfAborted(ctx.signal);
        // `plans` is the single source of entry names (M2/L7). Re-deriving
        // them from `relativeEntry` here is what let a POSIX filename holding
        // backslashes reach the ZIP/TAR headers verbatim.
        for (const entry of plans.get(name) ?? []) {
          ctx.onFile?.(entry.file, index++, total);
          entries.push({
            absolutePath: entry.file,
            entryName: path.posix.join(name, entry.entryName),
          });
        }
      }
      packed = entries.length;
      throwIfAborted(ctx.signal);
      const extension = extensionFor(options);
      // The zip / tar writers DROP an entry they cannot stat instead of
      // failing. Without this hook that drop is silent, and a zip Sicherung
      // could be recorded as a success while being a file short — the exact
      // outcome the 7-Zip path fails loudly to avoid. Same input, same
      // channel, whichever format the user picked.
      const refusals: unknown[] = [];
      const written = await packEntries(entries, {
        format: options.format,
        outputName: path.basename(target).slice(0, -extension.length),
        destDir: tmpDir,
        onSkip: (file, err) => {
          packed -= 1;
          if (!ctx.onFileError(file, err)) refusals.push(err);
        },
      });
      // `onSkip` cannot abort the writer mid-archive, so a refusal is honoured
      // here — before the rename, so the staging directory takes the partial
      // archive with it and nothing incomplete reaches the caller.
      if (refusals.length > 0) throw refusals[0];
      // `packEntries` picks the extension itself; if it ever picks a different
      // one, move it onto the name we promised rather than failing the rename.
      if (written !== staged) await fsp.rename(written, staged);
    }
    if (packed === 0) throw new BackupEmptyError(path.dirname(target));
    await moveIntoPlace(staged, target);
  } finally {
    // The ONLY place a failed packed artifact is deleted (see the header):
    // on failure this discards whatever 7-Zip managed to write, on success it
    // removes the now-empty staging directory. A cleanup error must not mask
    // the real error — nor turn a finished backup into a reported failure —
    // so it is left to `sweepOrphanTempArtifacts` on the next run.
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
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
  /** Temporary hardlink tree to delete afterwards, or null when unused. */
  stagingDir: string | null;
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
  const needsRewrite = planned.some((entry) => entry.reason !== null);

  if (!needsRewrite && group.root !== '' && path.basename(group.root) === name) {
    return {
      cwd: path.dirname(group.root),
      relativePaths: planned.map((entry) => path.join(name, entry.relative)),
      stagingDir: null,
    };
  }

  const stagingDir = await makeStagingDir(stagingAnchorFor(group));
  // Built from what ACTUALLY landed, never from the input list. A path that is
  // in `relativePaths` but missing from the staging tree makes 7-Zip fail the
  // whole group, which would make the per-file tolerance below illusory.
  const stagedRelatives: string[] = [];
  for (const entry of planned) {
    const file = entry.file;
    // The SAFE name, not the on-disk one: this is the name 7-Zip will record.
    const rel = entry.entryName.split('/').join(path.sep);
    const destination = path.join(stagingDir, name, rel);
    await fsp.mkdir(path.dirname(destination), { recursive: true });
    try {
      await fsp.link(file, destination);
    } catch {
      // EXDEV / EPERM / EMLINK: no hardlink available here. Copying is not a
      // per-file *error* — the file still reaches the archive — so it is not
      // reported; only a failing copy is.
      //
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
    }
    stagedRelatives.push(path.join(name, rel));
  }
  return { cwd: stagingDir, relativePaths: stagedRelatives, stagingDir };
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
  try {
    await fsp.link(staged, target);
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'EEXIST') {
      throw new BackupTargetExistsError(target);
    }
    // Not a collision: some destination filesystems (exFAT / FAT32 on an
    // external drive — an entirely ordinary backup target) have no hard links
    // at all. `rename` is the only way to finish a backup to such a drive,
    // and `rename` REPLACES its destination silently.
    //
    // L6: the old code checked `fileExists(target)` and then renamed, which
    // left a window in which anything appearing at the name was destroyed
    // without a word. Reserve the name EXCLUSIVELY first instead: `open(…,
    // 'wx')` fails with EEXIST if anything is already there, and the rename
    // that follows then replaces a zero-byte file THIS function created. The
    // window does not vanish — nothing renames atomically-if-absent on either
    // platform — but taking the name now requires deleting our reservation
    // rather than merely creating a file, and the ordinary collision is a
    // clean `BackupTargetExistsError` instead of silent data loss.
    let reservation;
    try {
      reservation = await fsp.open(target, 'wx');
    } catch (openErr) {
      if (openErr instanceof Error && 'code' in openErr && openErr.code === 'EEXIST') {
        throw new BackupTargetExistsError(target);
      }
      throw openErr;
    }
    // Closed before the rename: Windows refuses to replace a file that still
    // has an open handle.
    await reservation.close();
    await fsp.rename(staged, target);
    return;
  }
  // The artifact is in place; the staging copy is now redundant. A failure
  // here must not turn a finished backup into a reported one — the `finally`
  // in the caller removes the whole staging directory anyway.
  await fsp.unlink(staged).catch(() => undefined);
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
  await writeStagingMarker(dir);
  return dir;
}

/**
 * Folder path: build the whole tree, remove it entirely if anything fails.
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
): Promise<void> {
  // Non-recursive on purpose: `resolveArtifactName` already proved the name is
  // free, so an EEXIST here means something appeared in between and we must
  // NOT write into it. It also stays outside the try — the cleanup below must
  // never be able to delete a folder this run did not create.
  await fsp.mkdir(target);
  try {
    let index = 0;
    let copied = 0;
    for (const [name] of groups) {
      throwIfAborted(ctx.signal);
      for (const entry of plans.get(name) ?? []) {
        throwIfAborted(ctx.signal);
        const file = entry.file;
        ctx.onFile?.(file, index++, total);
        try {
          // One copy per file, not per group: a group-sized call aborts on its
          // first bad file and would take the rest of the group with it.
          // Per-file keeps the error tolerance the spec requires. The run
          // folder is brand new, so COPYFILE_EXCL can only fire on a genuine
          // bug — which is exactly when it should fire loudly.
          //
          // L8: the destination comes from the SAME plan the archive writers
          // use. `copyFiles`' own `path.relative(sourceRoot, src)` carried no
          // escape guard and no de-duplication, so the unpacked format was
          // the one place where neither M2's containment nor L7's collision
          // handling applied.
          await copyFileTo(file, path.join(target, name, ...entry.entryName.split('/')));
          copied += 1;
        } catch (err) {
          // NOT tolerated — this is the whole point of BackupWriteFailedError.
          // `copyFiles` throws on ANY failure, destination-side included, and
          // asking `ctx.onFileError` here got an unconditional "carry on":
          // ENOSPC, an unplugged drive or a dropped share all counted as
          // "skipped files", the run needed only `copied >= 1` to declare the
          // artifact good, and the on-success edge then let retention prune a
          // COMPLETE backup to make room for the partial one.
          throw new BackupWriteFailedError(file, err);
        }
      }
    }
    // Defensive backstop only, now that no write error is swallowed: the
    // pre-flight already refuses an empty input list, so reaching zero here
    // means the grouping produced no files at all. Refuse it for the same
    // reason — an empty artifact would occupy a retention slot.
    if (copied === 0) throw new BackupEmptyError(path.dirname(target));
  } catch (err) {
    // Unlike the packed path, a failing cleanup here is NOT swallowed. A
    // leftover run folder carries the artifact's real name — nothing about it
    // says "partial" the way a `.tmp` does — and it has no ledger row, so
    // nothing in the product will ever list it, count it or remove it.
    await discardFailedRunFolder(target, err);
    throw err;
  }
}

/**
 * Remove the half-written run folder at `target`, or at minimum stop it
 * carrying the artifact's real name.
 *
 * Three outcomes, in descending order of goodness:
 *   1. removed — the ordinary case;
 *   2. renamed to `<target>.tmp` — the name no longer reads as a finished
 *      backup, and `sweepOrphanTempArtifacts` collects it on the next run;
 *   3. neither worked — throws `BackupPartialLeftBehindError`, which names
 *      the path and says it is not a backup. Louder than the original error,
 *      deliberately: the run has failed either way, and the thing the user
 *      has to act on is the folder still sitting in their backup destination.
 */
async function discardFailedRunFolder(target: string, cause: unknown): Promise<void> {
  try {
    await fsp.rm(target, { recursive: true, force: true });
    return;
  } catch (removeError) {
    try {
      // `.tmp` is the suffix the sweep looks for, and the name still carries
      // the job's prefix, so the sweep's scoping still applies.
      await fsp.rename(target, `${target}.tmp`);
    } catch {
      throw new BackupPartialLeftBehindError(target, cause, removeError);
    }
    // Best effort: the rename already made it harmless.
    await fsp.rm(`${target}.tmp`, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Remove orphaned `.tmp` artifacts left by a crashed earlier run.
 *
 * SCOPE, stated as what it actually is. `namePrefix` NARROWS the sweep to
 * entries whose name begins with this job's own template prefix; it does not
 * make collisions impossible. Two DIFFERENT jobs pointed at one destination
 * folder whose name templates share a prefix (`sicherung_taeglich` and
 * `sicherung_woechentlich`, or the same template used twice) are in each
 * other's scope, so one job's sweep can remove the other's in-flight staging
 * directory while it is being written. The comment here used to claim that
 * could "never" happen, which a prefix cannot deliver.
 *
 * What DOES hold:
 *   - an empty prefix sweeps nothing at all (see below), so a template that
 *     starts with a date token can never match everything;
 *   - two runs of the SAME workflow cannot overlap, because
 *     `SyncEngineService.runWorkflow` registers the workflow id and refuses a
 *     second concurrent run;
 *   - only `<something>.tmp` is ever removed, never a finished artifact.
 *
 * Closing the remaining cross-job window needs an owner marker inside the
 * staging directory (a workflow id this module is not given), which is a
 * deliberate non-goal here rather than an oversight.
 */
export async function sweepOrphanTempArtifacts(destDir: string, namePrefix: string): Promise<void> {
  // An empty prefix matches EVERY entry — a name template that starts with a
  // date token produces one. Sweeping on that could delete another job's
  // in-flight staging directory in a shared destination folder, so it does
  // nothing instead: an orphan left behind costs disk, a wrong delete costs
  // a running backup.
  if (namePrefix === '') return;

  const resolved = path.resolve(destDir);
  let entries: string[];
  try {
    entries = await fsp.readdir(resolved);
  } catch {
    return; // destination does not exist yet — nothing to sweep
  }
  for (const entry of entries) {
    if (entry.startsWith(namePrefix) && entry.endsWith('.tmp')) {
      await fsp.rm(path.join(resolved, entry), { recursive: true, force: true });
    }
  }
}
