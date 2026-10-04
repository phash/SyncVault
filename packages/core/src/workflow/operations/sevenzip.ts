// ---------------------------------------------------------------------------
// SyncVault — 7-Zip driver
// ---------------------------------------------------------------------------
// The only place in the codebase that spawns the 7-Zip binary.
//
// Entry names inside the archive are controlled through the WORKING DIRECTORY,
// not through a rename switch — 7-Zip has none. One `7za a` invocation per
// source group, with `cwd = dirname(sourceRoot)` and list-file entries
// relative to that, produces `a/sub/file.txt` inside the archive. A second
// invocation appends to the same archive.
//
// Paths go through a list file (`@list.txt`, UTF-8, `-scsUTF-8`) rather than
// the command line: tens of thousands of paths would blow past the Windows
// 32 767-character command-line limit.
//
// The binary is always spawned via `execFile` with an argument ARRAY — never
// through a shell. A source path containing `&` or `"` must never become a
// second command.
// ---------------------------------------------------------------------------

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { SyncVaultError } from '../../models/errors.js';

const execFileAsync = promisify(execFile);

/** One 7-Zip invocation: a working directory plus paths relative to it. */
export interface SevenZipGroup {
  cwd: string;
  relativePaths: string[];
}

/**
 * Hard ceiling on ONE `7za a` invocation, i.e. one source group.
 *
 * Six hours, not six minutes. The child process had NO timeout at all, so a
 * wedged network share or a hung 7-Zip blocked the step — and the whole run —
 * forever, with no way out short of restarting the service. But a ceiling that
 * is too low is worse than none for a backup tool: it would kill a legitimate
 * multi-hour archive of a large source and report a failure the user cannot
 * act on. Six hours is far beyond any archive this tool is designed for and
 * still bounded, and the `.tmp` + rename in `createBackup` means a killed run
 * leaves no partial artifact behind.
 *
 * The responsive path is the AbortSignal, not this: a user pressing Stop or a
 * shutdown kills the child immediately.
 */
export const SEVENZIP_TIMEOUT_MS = 6 * 60 * 60 * 1000;

/**
 * Ceiling on the output ONE 7-Zip invocation may produce, per stream.
 *
 * L5. This was 8 MB, on a child whose output is never read. 7-Zip writes a
 * `WARNING:` line per unreadable path to stderr and repeats the whole list in
 * a summary on stdout — measured at ~163 bytes per entry on each stream — so
 * roughly 50 000 unreadable files crosses 8 MB. Past the ceiling Node kills
 * the child and rejects with "stdout maxBuffer length exceeded"; because that
 * error carries `killed: true`, the backup then failed as SEVENZIP_KILLED,
 * i.e. reported as a cancellation, for a reason nothing in the product
 * explains.
 *
 * Why not `stdio: 'ignore'`: `execFile` does not forward a `stdio` option —
 * it sets up its own pipes so it can collect output for the callback
 * (verified empirically on this Node). Discarding stdout would mean dropping
 * `execFile` for a hand-rolled `spawn`, which would also mean re-implementing
 * the timeout / abort / `killed` classification that the failure path below
 * depends on and that the audit signed off on.
 *
 * Why not `-bso0`: it does not remove the output, it MOVES the summary from
 * stdout to stderr (verified against 7-Zip 26.02), so the same volume arrives
 * on the stream we actually read for the error message.
 *
 * 64 MB covers ~400 000 unreadable paths and is only ever reached on a run
 * that is already failing.
 */
export const SEVENZIP_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/** Per-invocation controls. Both optional; both default to "as before". */
export interface SevenZipRunOptions {
  /** Kills the child as soon as it aborts. Same contract as BackupIoContext. */
  signal?: AbortSignal;
  /** Override for {@link SEVENZIP_TIMEOUT_MS}. 0 disables the ceiling. */
  timeoutMs?: number;
}

/**
 * What one `7za a` invocation left out.
 *
 * CORE-6: 7-Zip exits 1 — "Warning (non-fatal error)" — when it could not
 * open some of the listed files (locked by another process, permission
 * denied, gone) and archived everything else. That used to be thrown as
 * SEVENZIP_FAILED, so one locked `.pst` failed the entire Sicherung. It is
 * now handed back here and the caller reports each skipped file through its
 * per-file error channel — loud, but not fatal.
 */
export interface SevenZipAppendResult {
  /**
   * The list entries 7-Zip named as skipped, exactly as they were passed in
   * `relativePaths`. Empty on a clean run — and also on an exit 1 whose output
   * named none of them, which is why `warning` exists.
   */
  skipped: string[];
  /** 7-Zip's own warning output on exit 1, `null` on a clean run. */
  warning: string | null;
}

/** 7-Zip's exit code for "finished, but with non-fatal warnings". */
const SEVENZIP_EXIT_WARNING = 1;

/**
 * The list entries that 7-Zip's output names as skipped.
 *
 * 7-Zip reports an unreadable path in two shapes: on a line of its own after
 * a `WARNING:` line (stderr), and as `<path> : <reason>` in the summary
 * (stdout). Matching only against entries we actually listed — never parsing
 * free text into a path — means a message line can never invent a skipped
 * file, and a listed name that merely appears inside some other line is not
 * reported. Both separators are folded so a Windows 7-Zip printing `a\b`
 * matches a list entry written as `a/b`, and vice versa.
 */
export function parseSevenZipSkipped(output: string, relativePaths: readonly string[]): string[] {
  const fold = (p: string): string => p.replace(/\\/g, '/');
  const byFolded = new Map<string, string>();
  for (const rel of relativePaths) byFolded.set(fold(rel), rel);
  const hits = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = fold(rawLine.trim());
    if (line === '') continue;
    const exact = byFolded.get(line);
    if (exact !== undefined) {
      hits.add(exact);
      continue;
    }
    const sep = line.indexOf(' : ');
    if (sep > 0) {
      const named = byFolded.get(line.slice(0, sep));
      if (named !== undefined) hits.add(named);
    }
  }
  // List order, not output order: deterministic for the caller and the log.
  return relativePaths.filter((rel) => hits.has(rel));
}

/** The `stdout` / `stderr` an `execFile` rejection carries, as one string. */
function childOutput(err: unknown): string {
  if (typeof err !== 'object' || err === null) return '';
  const parts: string[] = [];
  for (const key of ['stderr', 'stdout'] as const) {
    const value: unknown = key in err ? Reflect.get(err, key) : undefined;
    if (typeof value === 'string') parts.push(value);
    else if (Buffer.isBuffer(value)) parts.push(value.toString('utf8'));
  }
  return parts.join('\n');
}

/**
 * Thrown when no 7-Zip binary could be located.
 *
 * There is deliberately NO fallback to ZIP. A backup tool that quietly
 * changes archive format hands the user a file they did not ask for and
 * cannot find later. Loud failure with an actionable message instead.
 */
export class SevenZipNotFoundError extends SyncVaultError {
  constructor() {
    super(
      '7-Zip binary not found. Install 7-Zip or choose the ZIP format for this job.',
      'SEVENZIP_NOT_FOUND',
    );
    this.name = 'SevenZipNotFoundError';
  }
}

const BINARY_NAMES = process.platform === 'win32' ? ['7za.exe', '7z.exe'] : ['7zz', '7z', '7za'];

const WINDOWS_INSTALL_PATHS = [
  'C:\\Program Files\\7-Zip\\7z.exe',
  'C:\\Program Files (x86)\\7-Zip\\7z.exe',
];

function isExecutableFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Directories that may hold the binary shipped INSIDE the signed installer.
 *
 * Three candidates, because the same code runs in two very different
 * processes and only one of them is Electron:
 *
 *   1. `SYNCVAULT_RESOURCES_DIR` — the explicit answer. Anything that starts
 *      SyncVault outside Electron (the Windows Service registered by
 *      `syncvault service install`, a systemd unit, a container) can point
 *      straight at the shipped copy. This is the mechanism to reach for; the
 *      other two are what makes the common cases work without configuration.
 *   2. `process.resourcesPath` — set by Electron, and ONLY by Electron.
 *      `service-main.js` runs under plain `node`, where it is `undefined`.
 *      That is the whole reason this function exists: resolution used to stop
 *      here, so in Windows Service mode the pinned, digest-verified, signed
 *      binary was unreachable and the search fell through to `PATH`.
 *   3. `<dirname(process.execPath)>/resources` — the same directory
 *      `resourcesPath` names in a packaged app, derived from the running
 *      executable instead of from Electron's globals.
 *
 * `process.resourcesPath` is not on the Node typings, so it is read through a
 * narrowed intersection rather than `any`.
 */
function bundledDirCandidates(env: NodeJS.ProcessEnv): string[] {
  const dirs: string[] = [];
  const explicit = env['SYNCVAULT_RESOURCES_DIR'];
  if (explicit) dirs.push(explicit);
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resources) dirs.push(resources);
  if (process.execPath) dirs.push(path.join(path.dirname(process.execPath), 'resources'));
  return dirs;
}

/**
 * The 7-Zip binary inside ONE directory, or null when it holds none.
 *
 * Exported because `syncvault service install` has to answer a question this
 * module otherwise answers only for itself: WHICH directory to hand the
 * registered service as `SYNCVAULT_RESOURCES_DIR` (M1/S5). The installer
 * probes its candidates with the same binary names the service will look for,
 * so the two cannot disagree about what "the resources directory" is.
 */
export function findSevenZipInDir(dir: string): string | null {
  for (const name of BINARY_NAMES) {
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/** The 7-Zip binary shipped inside the installer, or null when absent. */
export function findBundledSevenZip(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const dir of bundledDirCandidates(env)) {
    const found = findSevenZipInDir(dir);
    if (found) return found;
  }
  return null;
}

/**
 * Locate the 7-Zip binary. Returns null when nothing is found.
 *
 * Order: bundled resource -> `SYNCVAULT_SEVENZIP_PATH` -> (POSIX only) `PATH`
 * -> the standard Windows install locations.
 *
 * WINDOWS DOES NOT SEARCH `PATH`, deliberately, and that line is a security
 * boundary rather than a tidiness preference. SyncVault can run as a Windows
 * Service, and `svc.install()` registers it as **LocalSystem**. A `PATH` scan
 * in that process resolves against the MACHINE `PATH`, so any directory on it
 * that a non-administrator can write to — not the default, but an ordinary
 * outcome of a third-party SDK install — becomes a place to drop a `7za.exe`
 * and get code execution as SYSTEM on the next 7z backup. It also quietly
 * discards the entire supply-chain effort behind the bundled copy (pinned
 * digest, three-way cross-verification, shipped inside the signed installer)
 * in favour of whatever happened to be first on `PATH`.
 *
 * So on Windows a missing bundled binary is a `SevenZipNotFoundError`, not a
 * reason to go looking. What remains are two absolute paths under
 * `Program Files` (writable only by administrators) and an explicit machine
 * environment variable — neither reachable by the attacker above.
 *
 * POSIX keeps the `PATH` scan: no binary is bundled for Linux/macOS at all
 * (see `electron-builder.yml` — `extraResources` is scoped to `win:`), there
 * is no LocalSystem-equivalent service deployment, and `p7zip-full` on `PATH`
 * is the documented way to get 7z support there.
 *
 * Callers that want the real machine's binary must call this with NO argument
 * — `findSevenZip({})` hands it an empty environment, hence an empty PATH,
 * and reports "not installed" on every host.
 */
export function findSevenZip(env: NodeJS.ProcessEnv = process.env): string | null {
  // 1. Bundled inside the installer (production, both runtimes).
  const bundled = findBundledSevenZip(env);
  if (bundled) return bundled;

  // 2. Explicit override (also how the specs point at a test binary).
  const override = env['SYNCVAULT_SEVENZIP_PATH'];
  if (override && isExecutableFile(override)) return override;

  if (process.platform === 'win32') {
    // 3. Standard Windows install locations. NO `PATH` scan — see above.
    for (const candidate of WINDOWS_INSTALL_PATHS) {
      if (isExecutableFile(candidate)) return candidate;
    }
    return null;
  }

  // 3. PATH (Linux / macOS / dev machines).
  const pathVar = env['PATH'] ?? '';
  for (const dir of pathVar.split(path.delimiter).filter(Boolean)) {
    for (const name of BINARY_NAMES) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  return null;
}

/**
 * Add one group of files to `archivePath`, creating it if absent.
 *
 * Resolves on exit 0 AND on exit 1 (warning: some inputs skipped — see
 * {@link SevenZipAppendResult}); rejects on everything else.
 *
 * @param binary  Path from `findSevenZip()`. Empty string throws.
 */
export async function appendGroupToArchive(
  binary: string,
  archivePath: string,
  group: SevenZipGroup,
  options: SevenZipRunOptions = {},
): Promise<SevenZipAppendResult> {
  if (!binary || !isExecutableFile(binary)) {
    throw new SevenZipNotFoundError();
  }
  if (group.relativePaths.length === 0) return { skipped: [], warning: null };

  // M2 / L4. The list file is NEWLINE-DELIMITED, so a path holding a `\n` or
  // `\r` is not one entry but two — and POSIX filenames may contain both. The
  // second "entry" is then a path 7-Zip cannot find, which fails the WHOLE
  // group with exit 1 (one oddly-named file denies the entire backup), and an
  // absolute fragment on a line WOULD be archived, pulling in a sibling of
  // the source root. Switch injection is closed (7-Zip does not re-parse list
  // entries as switches — verified against 26.02), so this is about the file
  // set, not about the command line.
  //
  // Callers reach this module through `createBackup`, which stages such files
  // under a sanitised name so the list only ever holds safe paths (see
  // `planGroupForSevenZip`). This is the backstop for that, and for any other
  // caller: the format cannot express these paths, so they are refused rather
  // than written and hoped for.
  for (const relative of group.relativePaths) {
    if (/[\r\n]/.test(relative)) {
      throw new SyncVaultError(
        'Refusing to build a 7-Zip list file for a path containing a line break — ' +
          'the list format is newline-delimited and cannot express it.',
        'SEVENZIP_UNSAFE_PATH',
        { archivePath },
      );
    }
    if (path.isAbsolute(relative)) {
      throw new SyncVaultError(
        'Refusing to build a 7-Zip list file holding an absolute path — ' +
          'entry names come from the working directory, so an absolute entry ' +
          'would archive something outside the source group.',
        'SEVENZIP_UNSAFE_PATH',
        { archivePath },
      );
    }
    // The same hole from the other side. `../sibling` is relative, so the
    // check above lets it through, and it reaches outside the group's cwd
    // exactly as an absolute path would — pulling a file the user never
    // selected into the backup and restoring it somewhere they never chose.
    //
    // Split on BOTH separators, not `path.sep`: a list built on Linux from a
    // Windows-shaped string (or the reverse, in a test) must not be judged by
    // the host's separator. A `..` inside a name (`weird..name.txt`) is an
    // ordinary filename and stays allowed — refusing it would silently drop
    // real files out of a backup.
    if (relative.split(/[\\/]/).some((segment) => segment === '..')) {
      throw new SyncVaultError(
        'Refusing to build a 7-Zip list file holding a path that climbs above ' +
          'the group directory — entry names come from the working directory, ' +
          'so such an entry would archive something outside the source group.',
        'SEVENZIP_UNSAFE_PATH',
        { archivePath },
      );
    }
  }

  const listFile = path.join(await fsp.mkdtemp(path.join(os.tmpdir(), 'sv-7zlist-')), 'list.txt');
  try {
    await fsp.writeFile(listFile, group.relativePaths.join('\n'), 'utf8');
    await execFileAsync(
      binary,
      [
        'a', // add (creates or appends)
        '-t7z',
        '-mx=5', // normal compression — the speed/ratio knee
        '-scsUTF-8', // the list file is UTF-8
        '-bd', // no progress indicator, we are not a TTY
        '-y', // never prompt
        archivePath,
        `@${listFile}`,
      ],
      {
        cwd: group.cwd,
        maxBuffer: SEVENZIP_MAX_BUFFER_BYTES,
        // `timeout: 0` is Node's own "no ceiling", so an explicit 0 disables it.
        timeout: options.timeoutMs ?? SEVENZIP_TIMEOUT_MS,
        // SIGTERM is what `timeout` sends by default and what 7-Zip handles
        // cleanly; a killed invocation leaves at most a partial archive under
        // `<target>.tmp`, which `createBackup` removes.
        killSignal: 'SIGTERM',
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );
    return { skipped: [], warning: null };
  } catch (err) {
    // Deliberately NO cleanup of `archivePath` here, and none may be added.
    // A mixed group — one readable file plus one unreadable path — exits 1,
    // yet 7-Zip has already written a real, listable archive holding the file
    // it could read (that exit is now returned as skips, below). Even on a
    // fatal exit an EARLIER group's data may already be in the archive.
    // Deleting on a non-zero exit would throw that away, turning one bad input
    // into the loss of every other file (CLAUDE.md: per-file errors must not
    // abort the whole job; Sicherung §9: log the file, continue the backup).
    //
    // Artifact lifetime is owned one layer up: `createBackup` packs to
    // `<target>.tmp` and renames into place only on success, removing the
    // `.tmp` in its catch. One owner, and it is not this module. The loud
    // throw below is this module's entire contribution to the failure path.
    const detail = err instanceof Error ? err.message : String(err);
    // Three shapes reach here for "we stopped it", and the raw message
    // ("Command failed") says nothing a user could act on in any of them:
    //   • `killed: true`   — the timeout, or an abort after the spawn
    //   • `AbortError`     — an abort BEFORE the spawn (the child never ran)
    //   • signal.aborted   — belt and braces for either
    const killed =
      (typeof err === 'object' && err !== null && 'killed' in err && err.killed === true) ||
      (err instanceof Error && err.name === 'AbortError') ||
      options.signal?.aborted === true;
    if (killed) {
      throw new SyncVaultError(
        `7-Zip was stopped before it finished (cancelled, or past the ${Math.round((options.timeoutMs ?? SEVENZIP_TIMEOUT_MS) / 60000)} minute limit): ${detail}`,
        'SEVENZIP_KILLED',
        { archivePath },
      );
    }
    // CORE-6: exit 1 is 7-Zip's WARNING — it skipped what it could not open
    // and archived the rest. Hand the skips back for per-file reporting.
    // Exit 2 and up (fatal error, bad command line, out of memory, user
    // break) stay hard failures below: those are not about one input.
    const exitCode: unknown =
      typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
    if (exitCode === SEVENZIP_EXIT_WARNING) {
      const output = childOutput(err);
      return {
        skipped: parseSevenZipSkipped(output, group.relativePaths),
        warning: output.trim() === '' ? detail : output.trim(),
      };
    }
    throw new SyncVaultError(`7-Zip failed: ${detail}`, 'SEVENZIP_FAILED', { archivePath });
  } finally {
    await fsp.rm(path.dirname(listFile), { recursive: true, force: true });
  }
}
