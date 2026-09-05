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

/** A file to place in the archive, and the name it should carry there. */
export interface ArchiveEntry {
  absolutePath: string;
  /** POSIX-style path inside the archive, e.g. `a/sub/file.txt`. */
  entryName: string;
}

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

/** Per-invocation controls. Both optional; both default to "as before". */
export interface SevenZipRunOptions {
  /** Kills the child as soon as it aborts. Same contract as BackupIoContext. */
  signal?: AbortSignal;
  /** Override for {@link SEVENZIP_TIMEOUT_MS}. 0 disables the ceiling. */
  timeoutMs?: number;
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
 * Locate the 7-Zip binary. Order: bundled resource → env override → PATH →
 * standard Windows install locations. Returns null when nothing is found.
 *
 * Callers that want the real machine's binary must call this with NO argument
 * — `findSevenZip({})` hands it an empty environment, hence an empty PATH,
 * and reports "not installed" on every host.
 */
export function findSevenZip(env: NodeJS.ProcessEnv = process.env): string | null {
  // 1. Bundled via electron-builder extraResources (production).
  // `resourcesPath` exists only under Electron, so it is not on the Node
  // typings — read it through a narrowed intersection rather than `any`.
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resources) {
    for (const name of BINARY_NAMES) {
      const candidate = path.join(resources, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  // 2. Explicit override (also how the specs point at a test binary).
  const override = env['SYNCVAULT_SEVENZIP_PATH'];
  if (override && isExecutableFile(override)) return override;

  // 3. PATH (Linux / dev machines).
  const pathVar = env['PATH'] ?? '';
  for (const dir of pathVar.split(path.delimiter).filter(Boolean)) {
    for (const name of BINARY_NAMES) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  // 4. Standard Windows install locations.
  if (process.platform === 'win32') {
    for (const candidate of WINDOWS_INSTALL_PATHS) {
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  return null;
}

/**
 * Add one group of files to `archivePath`, creating it if absent.
 *
 * @param binary  Path from `findSevenZip()`. Empty string throws.
 */
export async function appendGroupToArchive(
  binary: string,
  archivePath: string,
  group: SevenZipGroup,
  options: SevenZipRunOptions = {},
): Promise<void> {
  if (!binary || !isExecutableFile(binary)) {
    throw new SevenZipNotFoundError();
  }
  if (group.relativePaths.length === 0) return;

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
        maxBuffer: 8 * 1024 * 1024,
        // `timeout: 0` is Node's own "no ceiling", so an explicit 0 disables it.
        timeout: options.timeoutMs ?? SEVENZIP_TIMEOUT_MS,
        // SIGTERM is what `timeout` sends by default and what 7-Zip handles
        // cleanly; a killed invocation leaves at most a partial archive under
        // `<target>.tmp`, which `createBackup` removes.
        killSignal: 'SIGTERM',
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );
  } catch (err) {
    // Deliberately NO cleanup of `archivePath` here, and none may be added.
    // A mixed group — one readable file plus one unreadable path — exits 1,
    // the same code as a total failure, yet 7-Zip has already written a real,
    // listable archive holding the file it could read. Deleting on a non-zero
    // exit would throw that away, turning one unreadable file into the loss of
    // every other file in the group (CLAUDE.md: per-file errors must not abort
    // the whole job; Sicherung §9: log the file, continue the backup).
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
    throw new SyncVaultError(`7-Zip failed: ${detail}`, 'SEVENZIP_FAILED', { archivePath });
  } finally {
    await fsp.rm(path.dirname(listFile), { recursive: true, force: true });
  }
}
