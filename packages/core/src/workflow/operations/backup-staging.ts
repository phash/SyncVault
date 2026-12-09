// ---------------------------------------------------------------------------
// SyncVault — work folder for packed backups (0.10.4 §C)
// ---------------------------------------------------------------------------
// A packed Sicherung used to be built by 7-Zip directly inside
// `<dest>/<name>.tmp/` — over a network drive that is thousands of small
// writes, repeated per source group. It is now built LOCALLY in a private
// per-run folder below the configured work folder, hashed, copied to the
// destination in ONE piece, read back FROM THE DESTINATION and compared. An
// archive counts as written only when the bytes on the destination hash to
// what was built (CLAUDE.md § Very stable: a backup that reports success
// without the file being right is worse than a loud error).
//
// This module holds the primitives; `backup.ts` owns the order they run in
// and the artifact lifetime.
//
// `hashFile` is new rather than reused: the two SHA-256 helpers that exist
// (`sha256File` in `move.ts`, `computeFileHash` in the scanner) are private.
// ---------------------------------------------------------------------------

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { SyncVaultError } from '../../models/errors.js';
import { system32Binary, windowsPowerShell } from '../../platform/windows-binaries.js';
import { availableBytes } from '../../models/free-space.js';

const execFileAsync = promisify(execFile);

/** Read size for hashing and copying — bounded memory for multi-GB archives. */
const CHUNK_BYTES = 1024 * 1024;

/**
 * The destination holds other bytes than the archive that was built.
 * Thrown BEFORE the archive takes its name: nothing is recorded, retention
 * does not run, older backups stay as they were.
 */
export class BackupVerifyMismatchError extends SyncVaultError {
  constructor(
    destPath: string,
    /** The digest of the bytes that were SENT (or of the reference copy). */
    readonly expected: string,
    readonly actual: string,
  ) {
    super(
      `The backup copied to "${destPath}" does not match the archive that was built ` +
        `(SHA-256 ${expected} expected, ${actual} found). Nothing was recorded and older ` +
        'backups were not touched — check the destination drive or network share, then run ' +
        'the backup again.',
      'BACKUP_VERIFY_MISMATCH',
      { destPath, expected, actual },
    );
    this.name = 'BackupVerifyMismatchError';
  }
}

/** The archive was built locally but could not be copied after several attempts. */
export class BackupTransferFailedError extends SyncVaultError {
  constructor(destPath: string, cause: unknown) {
    super(
      `The backup was built locally but could not be copied to "${destPath}" (${cause instanceof Error ? cause.message : String(cause)}). Nothing was recorded and older backups were not touched.`,
      'BACKUP_TRANSFER_FAILED',
      { destPath },
    );
    this.name = 'BackupTransferFailedError';
  }
}

/** The work folder cannot hold the archive. Raised before anything is written. */
export class StagingSpaceError extends SyncVaultError {
  constructor(dir: string, requiredBytes: number, availableBytes: number) {
    super(
      `Not enough free space in the work folder for archives "${dir}": the backup needs up to ` +
        `${requiredBytes} bytes there and ${availableBytes} are free. Nothing was written. ` +
        'Free up space or choose another work folder under Settings › Folders & access.',
      'BACKUP_STAGING_NO_SPACE',
      { dir, requiredBytes, availableBytes },
    );
    this.name = 'StagingSpaceError';
  }
}

/**
 * Field feedback 2026-12 (WP6): the DESTINATION volume cannot hold an
 * unpacked Sicherung (dated run folder). Raised before the run folder is
 * created, so nothing was written, nothing is recorded and retention does not
 * run. Retention frees space only AFTER a successful backup — it is never
 * counted in advance.
 */
export class DestinationSpaceError extends SyncVaultError {
  constructor(dir: string, requiredBytes: number, availableBytes: number) {
    super(
      `Not enough free space on the backup destination "${dir}": the backup needs ` +
        `${requiredBytes} bytes there and ${availableBytes} are free. Nothing was written. ` +
        'Free up space there (older backups too) or keep fewer backups.',
      'BACKUP_DEST_NO_SPACE',
      { dir, requiredBytes, availableBytes },
    );
    this.name = 'DestinationSpaceError';
  }
}

/**
 * SHA-256 (hex) of everything behind an OPEN handle, read from offset 0 with
 * explicit positions — so the same handle can be hashed and then copied
 * (`copyVerified`) without a second open by path. `onChunk` may throw to abort.
 */
export async function hashOpenFile(
  handle: FileHandle,
  onChunk?: (bytesDone: number) => void,
): Promise<string> {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let done = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, CHUNK_BYTES, done);
    if (bytesRead === 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    done += bytesRead;
    onChunk?.(done);
  }
  return hash.digest('hex');
}

/** SHA-256 (hex) of `file`, streamed. `onChunk` may throw to abort. */
export async function hashFile(
  file: string,
  onChunk?: (bytesDone: number) => void,
): Promise<string> {
  const handle = await fsp.open(file, 'r');
  try {
    return await hashOpenFile(handle, onChunk);
  } finally {
    await handle.close();
  }
}

/**
 * Copy `src` to `destPath` in one piece and prove the destination holds it.
 *
 * 1. Hash every chunk as it is written (`sent`).
 * 2. `datasync` before close — FlushFileBuffers on Windows, so the bytes have
 *    left this machine's cache for the share before they are read back.
 * 3. Re-open `destPath`, read it completely, hash it (`readBack`).
 * `sent !== readBack` → `BackupVerifyMismatchError`.
 *
 * `'wx'`: the destination is a fresh name inside this run's own `.tmp`
 * directory; anything already there was not written by us and is refused.
 *
 * Hooks report progress (`onVerify(0)` = read-back starts); a throwing hook
 * aborts the transfer.
 *
 * `src` may be an OPEN handle (security review S-2): the caller hashes the
 * built archive and copies it through that one handle, so the bytes it hashed
 * are the bytes that were sent — a second open by path could meet another
 * file. A handle is read from offset 0 and left open for the caller.
 *
 * Honest limit: an SMB client may answer the read-back from its own cache.
 * The flush in step 2 is what makes the comparison meaningful anyway — it
 * catches a short write, a torn write and a share that dropped mid-copy.
 */
export async function copyVerified(
  src: string | FileHandle,
  destPath: string,
  hooks: {
    onCopy?: (bytesDone: number) => void;
    onVerify?: (bytesDone: number) => void;
  } = {},
): Promise<{ sha256: string }> {
  const sent = createHash('sha256');
  let copied = 0;
  const input = typeof src === 'string' ? await fsp.open(src, 'r') : src;
  try {
    const output = await fsp.open(destPath, 'wx');
    try {
      const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
      for (;;) {
        const { bytesRead } = await input.read(buffer, 0, CHUNK_BYTES, copied);
        if (bytesRead === 0) break;
        sent.update(buffer.subarray(0, bytesRead));
        let offset = 0;
        while (offset < bytesRead) {
          const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset);
          offset += bytesWritten;
        }
        copied += bytesRead;
        hooks.onCopy?.(copied);
      }
      await output.datasync();
    } finally {
      await output.close();
    }
  } finally {
    if (typeof src === 'string') await input.close();
  }
  const sha256 = sent.digest('hex');
  hooks.onVerify?.(0);
  const readBack = await hashFile(destPath, hooks.onVerify);
  if (readBack !== sha256) throw new BackupVerifyMismatchError(destPath, sha256, readBack);
  return { sha256 };
}

/** Bytes promised to builds in progress in THIS process, per canonical work folder. */
const reservedBytes = new Map<string, number>();

/**
 * §C.2 step 2: reserve `requiredBytes` in `root` or throw
 * BACKUP_STAGING_NO_SPACE before anything is written. Concurrent Sicherungen in
 * one process see each other's reservation. Returns the release function.
 *
 * `root` must exist: it is SyncVault's own folder from
 * {@link prepareStagingWorkRoot}, which creates every level with an owner
 * check. This function creates nothing (CLAUDE.md: owner checked after every
 * `mkdir`).
 */
export async function reserveStagingSpace(
  root: string,
  requiredBytes: number,
): Promise<() => void> {
  const key = await fsp.realpath(root);
  const info = await fsp.statfs(key);
  return reserveIn(key, availableBytes(info), requiredBytes, (available) => {
    throw new StagingSpaceError(root, requiredBytes, available);
  });
}

/**
 * Field feedback 2026-12 (WP6): the same reservation for an UNPACKED
 * Sicherung's destination folder, before its run folder is created — throws
 * BACKUP_DEST_NO_SPACE. Shares the per-folder ledger with the work folder, so
 * concurrent backups into one folder see each other.
 *
 * A volume that cannot report its free space (`statfs` fails — some network
 * file systems) is not refused: the copy then fails loudly on `ENOSPC`
 * (`BackupWriteFailedError`) and publishes nothing, which is still safe.
 * Returns the release function.
 */
export async function reserveDestinationSpace(
  dir: string,
  requiredBytes: number,
): Promise<() => void> {
  const key = await fsp.realpath(dir);
  let free: number;
  try {
    const info = await fsp.statfs(key);
    free = availableBytes(info);
  } catch {
    return () => undefined;
  }
  return reserveIn(key, free, requiredBytes, (available) => {
    throw new DestinationSpaceError(dir, requiredBytes, available);
  });
}

function reserveIn(
  key: string,
  free: number,
  requiredBytes: number,
  refuse: (availableBytes: number) => never,
): () => void {
  const reserved = reservedBytes.get(key) ?? 0;
  const available = free - reserved;
  if (available < requiredBytes) refuse(Math.max(0, available));
  reservedBytes.set(key, reserved + requiredBytes);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (reservedBytes.get(key) ?? requiredBytes) - requiredBytes;
    if (left > 0) reservedBytes.set(key, left);
    else reservedBytes.delete(key);
  };
}

// ── Private per-run folder (§C.2 steps 1 and 9) ───────────────────────────

/** Name prefix of the per-run folders below SyncVault's own work folder. */
export const PRIVATE_STAGING_PREFIX = 'SyncVault-';

/**
 * Owner marker inside every private folder. Same file name as the markers
 * `backup.ts` writes, a different `purpose`, so neither sweep can claim the
 * other's trees.
 */
export const PRIVATE_STAGING_MARKER = '.syncvault-staging.json';

/**
 * Security review S-3: the 7-Zip list file (every source path of a group) is
 * written INSIDE the per-run private folder under this name — never into the
 * OS temp folder other accounts can read — and removed by name.
 */
export const SEVENZIP_LIST_FILE_NAME = '.syncvault-7z-list.txt';

/**
 * Carries the folder into the CONSTANT probe script — a path is never
 * spliced into PowerShell source (CLAUDE.md, PowerShell rule).
 */
export const STAGING_DIR_ENV = 'SV_STAGING_DIR';

/** Well-known SIDs: names are localised (`Administratoren`), SIDs are not. */
const SID_SYSTEM = 'S-1-5-18';
const SID_ADMINISTRATORS = 'S-1-5-32-544';
const SID_PATTERN = /^S-1-\d+(-\d+)+$/;

/** How old an UNMARKED empty run folder must be before the sweep `rmdir`s it. */
const PRIVATE_STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The archive names `backup.ts` builds — the only ones a marker may name. */
const ARCHIVE_NAME = /^[^\\/\0]+\.(?:7z|zip|tar\.gz)$/;

/**
 * The folder SyncVault creates and locks below the configured work folder
 * (security review S-1 / S-2): `SyncVault` on Windows, `syncvault-<uid>`
 * elsewhere, so two accounts sharing `/tmp` never meet in one folder.
 *
 * Why a folder of our own: the owner's default work folder is `C:\temp`, which
 * inherits `Authenticated Users:M` from `C:\` — every local user may create,
 * rename and delete entries in it. Modify on `C:\temp` grants neither DELETE
 * on our locked child nor FILE_DELETE_CHILD on `C:\temp`, so once
 * `C:\temp\SyncVault` carries only this account, SYSTEM and Administrators,
 * nobody else can rename or swap anything below it.
 */
export function stagingWorkDirName(
  platform: NodeJS.Platform = process.platform,
  uid: number | undefined = process.getuid?.(),
): string {
  return platform === 'win32' || uid === undefined ? 'SyncVault' : `syncvault-${uid}`;
}

/**
 * The private folder (or the work folder above it) cannot be restricted to
 * this account, SYSTEM and Administrators. Practice data must not sit
 * readable by other users of the machine, so the backup fails instead.
 */
export class StagingNotPrivateError extends SyncVaultError {
  constructor(dir: string, reason: string) {
    super(
      `The work folder for archives could not be made private: "${dir}" (${reason}). ` +
        'Nothing was written. Choose a work folder that only you and administrators can ' +
        'change under Settings › Folders & access.',
      'BACKUP_STAGING_NOT_PRIVATE',
      { dir, reason },
    );
    this.name = 'StagingNotPrivateError';
  }
}

/**
 * A staging folder still holds something other than the files SyncVault
 * names (a stranger's file, a failed run folder parked as `<target>.tmp`), so
 * it was left in place — nothing is ever deleted recursively or by listing a
 * folder. Costs disk, never data; reported so the user can remove it by hand.
 */
export class StagingLeftoverError extends SyncVaultError {
  constructor(dir: string, foreign: readonly string[]) {
    const shown = foreign.slice(0, 3).join(', ');
    const more = foreign.length > 3 ? ` and ${foreign.length - 3} more` : '';
    super(
      `"${dir}" holds ${foreign.length} item(s) SyncVault does not delete by itself ` +
        `(${shown}${more}): staging folders lose only the files SyncVault names, never a ` +
        'whole tree, so it was left in place. It is not a backup — delete it by hand once no ' +
        'backup is running.',
      'BACKUP_STAGING_LEFTOVER',
      { dir, foreign: foreign.slice(0, 20) },
    );
    this.name = 'StagingLeftoverError';
  }
}

function errnoCode(err: unknown): string | undefined {
  return err instanceof Error && 'code' in err && typeof err.code === 'string'
    ? err.code
    : undefined;
}

/**
 * Remove `dir` by deleting ONLY the files SyncVault put there — `names`, each
 * by its exact name — and then the empty folder with a NON-recursive `rmdir`
 * (security review S-1 / B-2).
 *
 * The folder is listed only to decide whether to touch it at all: if it holds
 * anything not in `names`, nothing is deleted and `BACKUP_STAGING_LEFTOVER`
 * is thrown. Never a recursive delete, never "everything a listing returned":
 * a folder swapped for a link between a check and the delete can then cost at
 * most a file bearing one of OUR names, never a stranger's tree. A folder that
 * is already gone is not an error.
 */
export async function removeOwnFilesAndDir(dir: string, names: readonly string[]): Promise<void> {
  let entries: string[];
  try {
    entries = await fsp.readdir(dir);
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return;
    throw err;
  }
  const own = new Set(names);
  const foreign = entries.filter((name) => !own.has(name));
  if (foreign.length > 0) throw new StagingLeftoverError(dir, foreign);
  for (const name of own) {
    try {
      await fsp.unlink(path.join(dir, name));
    } catch (err) {
      if (errnoCode(err) !== 'ENOENT') throw err;
    }
  }
  await fsp.rmdir(dir);
}

/** The names a per-run private folder can hold — every one of them written by SyncVault. */
function privateFolderNames(artifactName: string | null): string[] {
  const names = [PRIVATE_STAGING_MARKER, SEVENZIP_LIST_FILE_NAME];
  // 7-Zip rewrites an archive on every append into `<archive>.tmp` beside it.
  if (artifactName !== null) names.push(artifactName, `${artifactName}.tmp`);
  return names;
}

/** What the Windows probe reports about one folder. */
export interface StagingAclProbe {
  /** SID of the account this process runs as (a user, LocalSystem or a service SID). */
  user: string;
  owner: string;
  /** Every ACE, inherited ones included. `type` is `Allow` or `Deny`. */
  aces: Array<{ sid: string; type: string }>;
}

/** PowerShell that prints `USER`, `OWNER` and one `ACE <sid> <type>` line per ACE of `$env:SV_STAGING_DIR`. */
export function stagingAclProbeScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "'USER ' + [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    `$a = Get-Acl -LiteralPath $env:${STAGING_DIR_ENV}`,
    "'OWNER ' + $a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value",
    'foreach ($r in $a.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) { ' +
      "'ACE ' + $r.IdentityReference.Value + ' ' + $r.AccessControlType }",
  ].join('; ');
}

/** Parse {@link stagingAclProbeScript}'s stdout; null unless user and owner are SIDs. */
export function parseStagingAclProbe(out: string): StagingAclProbe | null {
  let user: string | undefined;
  let owner: string | undefined;
  const aces: StagingAclProbe['aces'] = [];
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('USER ')) user = line.slice(5);
    else if (line.startsWith('OWNER ')) owner = line.slice(6);
    else if (line.startsWith('ACE ')) {
      const [sid = '', type = ''] = line.slice(4).split(' ');
      aces.push({ sid, type });
    }
  }
  if (user === undefined || owner === undefined) return null;
  if (!SID_PATTERN.test(user) || !SID_PATTERN.test(owner)) return null;
  return { user, owner, aces };
}

/**
 * icacls commands that make `dir` private to `userSid`, SYSTEM and
 * Administrators — CLAUDE.md's icacls rules, each one load-bearing:
 *
 *   - GRANT FIRST, strip inheritance SECOND, in two commands: the folder is
 *     never without an ACE for this account, not even for a moment (an empty
 *     DACL is what killed 0.10.0).
 *   - Never `/T`: the folder is brand new (or SyncVault's own) and a `/T`
 *     walk with an `(OI)(CI)` grant fails on files after the strip already
 *     happened.
 *   - `/L` everywhere: a link swapped in gets the ACE on the link itself,
 *     never on its target.
 *   - SIDs (`*S-1-…`), never names — `Administratoren` on a German Windows.
 *
 * The running account gets Modify (not FullControl) — like the service SID on
 * its data directory (F9). As the folder's owner it keeps the right to
 * re-permission it anyway.
 */
export function privateStagingAclCommands(
  dir: string,
  userSid: string,
  env: NodeJS.ProcessEnv = process.env,
): Array<{ file: string; args: string[] }> {
  if (!SID_PATTERN.test(userSid)) {
    throw new StagingNotPrivateError(dir, `"${userSid}" is not a SID`);
  }
  const icacls = system32Binary('icacls.exe', env);
  const grants = [`*${SID_SYSTEM}:(OI)(CI)F`, `*${SID_ADMINISTRATORS}:(OI)(CI)F`];
  if (userSid !== SID_SYSTEM && userSid !== SID_ADMINISTRATORS) {
    grants.unshift(`*${userSid}:(OI)(CI)M`);
  }
  return [
    { file: icacls, args: [dir, '/grant', ...grants, '/L', '/Q'] },
    { file: icacls, args: [dir, '/inheritance:r', '/L', '/Q'] },
  ];
}

/** What the staging functions need from the machine. Injected by specs. */
export interface StagingDirDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** Run one command by absolute path; reject on a non-zero exit. */
  run: (file: string, args: readonly string[]) => Promise<void>;
  /** Windows only: owner, current account and ACEs of `dir`. */
  probeAcl: (dir: string) => Promise<StagingAclProbe>;
  /**
   * POSIX only: read a local account database file (`/etc/group`,
   * `/etc/passwd`) — see {@link isPrivateGroup}. Throws when it cannot.
   */
  readFile: ReadTextFile;
}

/** `fs.readFileSync(file, 'utf8')`; throws when the file cannot be read. */
export type ReadTextFile = (file: string, encoding: 'utf8') => string;

const readTextFileSync: ReadTextFile = (file, encoding) => fs.readFileSync(file, encoding);

export function defaultStagingDirDeps(): StagingDirDeps {
  return {
    platform: process.platform,
    env: process.env,
    readFile: readTextFileSync,
    run: async (file, args) => {
      await execFileAsync(file, [...args], { windowsHide: true, timeout: 30_000 });
    },
    probeAcl: async (dir) => {
      // stdout only: Windows PowerShell writes `#< CLIXML` progress records to
      // stderr, and only prefixed lines are parsed.
      const { stdout } = await execFileAsync(
        windowsPowerShell(),
        ['-NoProfile', '-NonInteractive', '-Command', stagingAclProbeScript()],
        { windowsHide: true, timeout: 30_000, env: { ...process.env, [STAGING_DIR_ENV]: dir } },
      );
      const probe = parseStagingAclProbe(stdout);
      if (probe === null)
        throw new StagingNotPrivateError(dir, 'its permissions could not be read');
      return probe;
    },
  };
}

interface DirIdentity {
  dev: bigint;
  ino: bigint;
}

/**
 * `lstat` identity of a real directory; a link or a file is refused. BigInt:
 * NTFS file ids are 64 bit, and as doubles two different folders can collapse
 * to one value.
 */
async function plainDirectoryIdentity(dir: string): Promise<DirIdentity> {
  const st = await fsp.lstat(dir, { bigint: true });
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new StagingNotPrivateError(dir, 'it is not a plain directory');
  }
  return { dev: st.dev, ino: st.ino };
}

async function assertSameDirectory(dir: string, expected: DirIdentity): Promise<void> {
  const now = await plainDirectoryIdentity(dir);
  if (now.dev !== expected.dev || now.ino !== expected.ino) {
    throw new StagingNotPrivateError(dir, 'it was replaced while the backup was using it');
  }
}

function trustedOwners(probe: StagingAclProbe): ReadonlySet<string> {
  return new Set([probe.user, SID_SYSTEM, SID_ADMINISTRATORS]);
}

function onlyAllowedAces(probe: StagingAclProbe, allowed: ReadonlySet<string>): boolean {
  return probe.aces.every((ace) => ace.type !== 'Allow' || allowed.has(ace.sid));
}

/**
 * `dir` is a plain directory owned by this account (POSIX), or by this
 * account, SYSTEM or Administrators (Windows) — the check that follows EVERY
 * `mkdir` (CLAUDE.md: owner checked after every `mkdir`).
 */
async function assertOwnedPlainDirectory(dir: string, deps: StagingDirDeps): Promise<void> {
  const st = await fsp.lstat(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new StagingNotPrivateError(dir, 'it is not a plain directory');
  }
  if (deps.platform === 'win32') {
    const probe = await deps.probeAcl(dir);
    if (!trustedOwners(probe).has(probe.owner)) {
      throw new StagingNotPrivateError(dir, `it belongs to another account (${probe.owner})`);
    }
    return;
  }
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new StagingNotPrivateError(dir, `it belongs to uid ${st.uid}`);
  }
}

/**
 * Create the missing levels of `target` ONE AT A TIME, checking the owner of
 * each right after its `mkdir` — never `mkdir({ recursive: true })`, which
 * creates a chain nobody looked at. Every level is created `0700` (POSIX;
 * ignored on Windows): a bare `mkdir` follows the umask, and under the
 * user-private-groups umask `0002` (Ubuntu, Fedora) the work folder came out
 * `0775` and every Sicherung failed {@link assertTrustedRoot}.
 */
async function mkdirChecked(target: string, deps: StagingDirDeps): Promise<void> {
  const missing: string[] = [];
  let level = path.resolve(target);
  for (;;) {
    try {
      await fsp.lstat(level);
      break;
    } catch (err) {
      if (errnoCode(err) !== 'ENOENT') throw err;
    }
    missing.unshift(level);
    const parent = path.dirname(level);
    if (parent === level) break;
    level = parent;
  }
  for (const dir of missing) {
    try {
      await fsp.mkdir(dir, { mode: 0o700 });
    } catch (err) {
      // Created concurrently: checked below exactly like our own.
      if (errnoCode(err) !== 'EEXIST') throw err;
    }
    await assertOwnedPlainDirectory(dir, deps);
  }
}

/**
 * POSIX: may nobody but the owner rename entries in a work folder with this
 * `mode` and `gid`? A sticky folder (`/tmp`) is safe whoever may write into
 * it. Without the sticky bit a world-writable folder is refused, and so is a
 * group-writable one (S-2) — unless the group is `ownGid`, this account's own
 * primary group, AND `groupIsPrivate`: nobody else is in it (see
 * {@link isPrivateGroup}). Under user-private groups (Ubuntu, Fedora; umask
 * `0002`) every folder the user makes is `0775` with such a group.
 *
 * A SHARED primary group (SUSE `users` 100, macOS `staff` 20) is refused: its
 * other members could rename entries in the folder. `groupIsPrivate` is
 * ignored for any other group.
 */
export function isTrustedPosixRootMode(
  mode: number,
  gid: number,
  ownGid: number | undefined,
  groupIsPrivate: boolean,
): boolean {
  if ((mode & 0o1000) !== 0) return true;
  if ((mode & 0o002) !== 0) return false;
  if ((mode & 0o020) !== 0) return ownGid !== undefined && gid === ownGid && groupIsPrivate;
  return true;
}

/** Non-empty, non-comment lines of an account database file, split at `:`. */
function accountRecords(text: string): string[][] {
  return text
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.trim() !== '' && !line.startsWith('#'))
    .map((line) => line.split(':'));
}

/** A decimal id field, or `null` when the field is anything else. */
function idField(field: string | undefined): number | null {
  return field !== undefined && /^\d+$/.test(field) ? Number(field) : null;
}

/**
 * POSIX: does group `gid` hold this account (`uid`) and nobody else, by the
 * LOCAL account files? Private means: `/etc/group` lists the group and no
 * supplementary member for it (on any line with that gid — a member list
 * naming only this account counts as a member, too), and no OTHER
 * `/etc/passwd` entry has it as its primary group.
 *
 * Fails closed — `false` — whenever that cannot be told from these two files:
 * either is unreadable, this account or the group is not in them (LDAP / NSS
 * accounts), a line is malformed, or an NIS compat include (`+` / `-`) pulls
 * in entries from elsewhere.
 */
export function isPrivateGroup(
  gid: number,
  uid: number,
  readFile: ReadTextFile = readTextFileSync,
): boolean {
  let groups: string[][];
  let users: string[][];
  try {
    groups = accountRecords(readFile('/etc/group', 'utf8'));
    users = accountRecords(readFile('/etc/passwd', 'utf8'));
  } catch {
    return false;
  }
  const compat = (record: string[]): boolean => /^[+-]/.test(record[0] ?? '');
  if (groups.some(compat) || users.some(compat)) return false;

  let groupListed = false;
  for (const record of groups) {
    // name:password:gid:members
    const recordGid = idField(record[2]);
    if (record.length !== 4 || recordGid === null) return false;
    if (recordGid !== gid) continue;
    groupListed = true;
    if ((record[3] ?? '').trim() !== '') return false;
  }
  if (!groupListed) return false;

  let accountListed = false;
  for (const record of users) {
    // name:password:uid:gid:gecos:home:shell
    const recordUid = idField(record[2]);
    const recordGid = idField(record[3]);
    if (record.length < 7 || recordUid === null || recordGid === null) return false;
    if (recordUid === uid) {
      accountListed = true;
      continue;
    }
    if (recordGid === gid) return false;
  }
  return accountListed;
}

/**
 * The configured work folder must belong to this account, SYSTEM /
 * Administrators (Windows) or root (POSIX): its owner could otherwise
 * re-permission it and rename SyncVault's folder away. POSIX additionally
 * refuses a folder others may write into without the sticky bit, for the same
 * reason — see {@link isTrustedPosixRootMode}; `/tmp` (root-owned, sticky)
 * passes.
 *
 * On Windows its DACL is deliberately NOT judged: the owner's default
 * `C:\temp` inherits `Authenticated Users:M`, and SyncVault's own locked
 * folder below it is what makes that harmless (see {@link stagingWorkDirName}).
 *
 * Residual risk, stated: Modify on `C:\temp` includes DELETE on `C:\temp`
 * ITSELF, so another user may rename the whole work folder away and put a
 * look-alike in its place. Every identity check (`assertIntact`) catches that
 * before the archive leaves the folder, but 7-Zip writes by path while it
 * runs. The R1 VM gate checks `icacls` on a field-like `C:\temp`.
 */
async function assertTrustedRoot(root: string, deps: StagingDirDeps): Promise<void> {
  if (deps.platform === 'win32') {
    const probe = await deps.probeAcl(root);
    if (!trustedOwners(probe).has(probe.owner)) {
      throw new StagingNotPrivateError(
        root,
        `the work folder belongs to another account (${probe.owner})`,
      );
    }
    return;
  }
  const st = await fsp.lstat(root);
  const uid = process.getuid?.();
  const foreignOwner = uid !== undefined && st.uid !== uid && st.uid !== 0;
  if (foreignOwner) {
    throw new StagingNotPrivateError(root, `the work folder belongs to uid ${st.uid}`);
  }
  const ownGid = process.getgid?.();
  // Read the account files only when the answer matters: a group-writable
  // folder of the own primary group, neither sticky nor world-writable.
  const groupIsPrivate =
    (st.mode & 0o020) !== 0 &&
    (st.mode & 0o1002) === 0 &&
    ownGid !== undefined &&
    st.gid === ownGid &&
    uid !== undefined &&
    isPrivateGroup(st.gid, uid, deps.readFile);
  if (!isTrustedPosixRootMode(st.mode, st.gid, ownGid, groupIsPrivate)) {
    if ((st.mode & 0o002) !== 0) {
      throw new StagingNotPrivateError(
        root,
        'other accounts may rename entries in the work folder (world-writable, no sticky bit)',
      );
    }
    const which =
      ownGid !== undefined && st.gid === ownGid
        ? `this account's primary group ${st.gid}, which /etc/group and /etc/passwd do not show as private to it`
        : `group ${st.gid}, not this account's own group`;
    throw new StagingNotPrivateError(
      root,
      `other accounts may rename entries in the work folder (writable by ${which}, no sticky bit); ` +
        `remove group write: chmod g-w "${root}"`,
    );
  }
}

/** POSIX: `dir` is ours and becomes 0700 — refused if another account owns it. */
async function restrictPosixMode(dir: string): Promise<void> {
  const uid = process.getuid?.();
  const before = await fsp.lstat(dir);
  if (uid !== undefined && before.uid !== uid) {
    throw new StagingNotPrivateError(dir, `owner uid ${before.uid}`);
  }
  await fsp.chmod(dir, 0o700);
  const st = await fsp.lstat(dir);
  if ((st.mode & 0o077) !== 0 || (uid !== undefined && st.uid !== uid)) {
    throw new StagingNotPrivateError(
      dir,
      `mode ${(st.mode & 0o777).toString(8)}, owner uid ${st.uid}`,
    );
  }
}

/**
 * Windows: owner checked first, and again after the ACL change; nothing is
 * re-permissioned when the folder is private already — the service's default
 * below its locked-down data directory inherits exactly SYSTEM,
 * Administrators and the service SID, and every run folder inherits
 * SyncVault's locked folder.
 */
async function restrictWindowsAcl(dir: string, deps: StagingDirDeps): Promise<void> {
  const before = await deps.probeAcl(dir);
  const allowed = trustedOwners(before);
  if (!allowed.has(before.owner)) {
    throw new StagingNotPrivateError(dir, `it is owned by ${before.owner}`);
  }
  if (onlyAllowedAces(before, allowed)) return;
  for (const command of privateStagingAclCommands(dir, before.user, deps.env)) {
    try {
      await deps.run(command.file, command.args);
    } catch (err) {
      throw new StagingNotPrivateError(
        dir,
        `icacls failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const after = await deps.probeAcl(dir);
  if (after.user !== before.user || !allowed.has(after.owner) || !onlyAllowedAces(after, allowed)) {
    throw new StagingNotPrivateError(dir, 'other accounts still have access after restricting it');
  }
}

/** Read-only twin of the lockdown: is `dir` (already) private to this account? */
async function assertAlreadyPrivate(dir: string, deps: StagingDirDeps): Promise<void> {
  if (deps.platform === 'win32') {
    const probe = await deps.probeAcl(dir);
    const allowed = trustedOwners(probe);
    if (!allowed.has(probe.owner) || !onlyAllowedAces(probe, allowed)) {
      throw new StagingNotPrivateError(dir, 'it is not private to this account');
    }
    return;
  }
  const st = await fsp.lstat(dir);
  const uid = process.getuid?.();
  if ((uid !== undefined && st.uid !== uid) || (st.mode & 0o077) !== 0) {
    throw new StagingNotPrivateError(dir, 'it is not private to this account');
  }
}

/**
 * SyncVault's own locked folder below the configured work folder — the only
 * place per-run folders are created in and the only place the orphan sweep
 * looks (security review S-1 / S-2).
 */
export interface StagingWorkRoot {
  /** Canonical path of the configured work folder. */
  root: string;
  /** Canonical path of `<root>/SyncVault` (Windows) or `<root>/syncvault-<uid>`. */
  dir: string;
  deps: StagingDirDeps;
  /** Throws BACKUP_STAGING_NOT_PRIVATE when either folder is no longer the one verified. */
  assertIntact: () => Promise<void>;
}

function workRoot(
  root: string,
  rootIdentity: DirIdentity,
  dir: string,
  identity: DirIdentity,
  deps: StagingDirDeps,
): StagingWorkRoot {
  return {
    root,
    dir,
    deps,
    assertIntact: async (): Promise<void> => {
      await assertSameDirectory(root, rootIdentity);
      await assertSameDirectory(dir, identity);
    },
  };
}

/**
 * Create (owner-checked, level by level) and verify the configured work
 * folder, then create or reuse SyncVault's own folder inside it and lock it:
 * Windows — this account, SYSTEM and Administrators, inheritance removed;
 * POSIX — 0700. A pre-existing folder of that name that is a link or belongs
 * to another account is REFUSED, never re-permissioned.
 */
export async function prepareStagingWorkRoot(
  configured: string,
  deps: StagingDirDeps = defaultStagingDirDeps(),
): Promise<StagingWorkRoot> {
  await mkdirChecked(configured, deps);
  const root = await fsp.realpath(configured);
  await assertTrustedRoot(root, deps);
  const rootIdentity = await plainDirectoryIdentity(root);

  const dir = path.join(root, stagingWorkDirName(deps.platform));
  try {
    await fsp.mkdir(dir, { mode: 0o700 });
  } catch (err) {
    if (errnoCode(err) !== 'EEXIST') throw err;
  }
  const identity = await plainDirectoryIdentity(dir);
  if (deps.platform === 'win32') await restrictWindowsAcl(dir, deps);
  else await restrictPosixMode(dir);
  // The lockdown worked on the PATH: it must still be the folder identified.
  await assertSameDirectory(dir, identity);
  return workRoot(root, rootIdentity, dir, identity, deps);
}

/**
 * The work root as it already exists — created nothing, changed nothing.
 * Null when the configured folder or SyncVault's folder in it does not exist;
 * throws when either fails the checks {@link prepareStagingWorkRoot} applies.
 */
async function existingStagingWorkRoot(
  configured: string,
  deps: StagingDirDeps,
): Promise<StagingWorkRoot | null> {
  let root: string;
  try {
    root = await fsp.realpath(configured);
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return null;
    throw err;
  }
  await assertTrustedRoot(root, deps);
  const rootIdentity = await plainDirectoryIdentity(root);
  const dir = path.join(root, stagingWorkDirName(deps.platform));
  let identity: DirIdentity;
  try {
    identity = await plainDirectoryIdentity(dir);
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return null;
    throw err;
  }
  await assertAlreadyPrivate(dir, deps);
  return workRoot(root, rootIdentity, dir, identity, deps);
}

/** One run's private folder. */
export interface PrivateStagingDir {
  /** Canonical absolute path of `<SyncVault's work folder>/SyncVault-<random>`. */
  dir: string;
  /**
   * Throws `BACKUP_STAGING_NOT_PRIVATE` when the work folder, SyncVault's
   * folder in it or the private folder is no longer the directory created at
   * the start (renamed away, replaced by a link).
   */
  assertIntact: () => Promise<void>;
  /**
   * Delete the files this run wrote, by name, then the empty folder. Throws
   * `BACKUP_STAGING_LEFTOVER` (and deletes nothing) when it holds anything else.
   */
  cleanup: () => Promise<void>;
}

/** Private folders of runs in THIS process — never swept, whatever their marker says. */
const livePrivateStaging = new Set<string>();

async function writePrivateMarker(dir: string, artifactName: string | null): Promise<void> {
  const marker = {
    tool: 'SyncVault',
    purpose: 'private-staging',
    version: 1,
    pid: process.pid,
    createdAt: new Date().toISOString(),
    ...(artifactName === null ? {} : { artifact: artifactName }),
  };
  await fsp.writeFile(path.join(dir, PRIVATE_STAGING_MARKER), JSON.stringify(marker), {
    encoding: 'utf8',
    flag: 'wx',
  });
}

/**
 * The marker when THIS tool wrote it for a private folder, else null. Content
 * is checked, not the name. A marker naming an artifact that is not a plain
 * archive name (`..\..\x.7z`, a path) is refused as a whole — it was not
 * written by SyncVault, and its names must never reach an `unlink`.
 */
async function readPrivateMarker(
  dir: string,
): Promise<{ pid: number | null; artifact: string | null } | null> {
  try {
    const raw = await fsp.readFile(path.join(dir, PRIVATE_STAGING_MARKER), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record: Record<string, unknown> = { ...parsed };
    if (record['tool'] !== 'SyncVault' || record['purpose'] !== 'private-staging') return null;
    const pid = record['pid'];
    const artifact = record['artifact'];
    if (artifact !== undefined && (typeof artifact !== 'string' || !ARCHIVE_NAME.test(artifact))) {
      return null;
    }
    return {
      pid: typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null,
      artifact: typeof artifact === 'string' ? artifact : null,
    };
  } catch {
    return null;
  }
}

/**
 * §C.2 step 1: `<work folder>/<SyncVault's folder>/SyncVault-<random>`,
 * private to this account (plus SYSTEM and Administrators on Windows), marked
 * as ours. `work` is a configured folder (prepared here) or a work root a
 * caller already prepared — `backup.ts` prepares once per run.
 *
 * `options.artifactName` is the archive this run builds; the marker records
 * it so that a later sweep can delete exactly that file by name. The private
 * folder itself may never be a link. Any failure removes the folder again
 * before the error propagates.
 */
export async function createPrivateStagingDir(
  work: StagingWorkRoot | string,
  deps: StagingDirDeps = defaultStagingDirDeps(),
  options: { artifactName?: string } = {},
): Promise<PrivateStagingDir> {
  const root = typeof work === 'string' ? await prepareStagingWorkRoot(work, deps) : work;
  const artifactName = options.artifactName ?? null;
  if (artifactName !== null && !ARCHIVE_NAME.test(artifactName)) {
    throw new StagingNotPrivateError(root.dir, `"${artifactName}" is not an archive name`);
  }
  const names = privateFolderNames(artifactName);

  const dir = await fsp.mkdtemp(path.join(root.dir, PRIVATE_STAGING_PREFIX));
  livePrivateStaging.add(dir);
  const discard = async (): Promise<void> => {
    livePrivateStaging.delete(dir);
    await removeOwnFilesAndDir(dir, names).catch(() => undefined);
  };
  const identity = await plainDirectoryIdentity(dir).catch(async (err: unknown) => {
    await discard();
    throw err;
  });
  try {
    if (root.deps.platform === 'win32') await restrictWindowsAcl(dir, root.deps);
    else await restrictPosixMode(dir);
    // LAST: the marker inherits the restricted permissions, and a folder
    // carrying it is one whose lockdown succeeded.
    await writePrivateMarker(dir, artifactName);
    await assertSameDirectory(dir, identity);
  } catch (err) {
    await discard();
    throw err;
  }
  return {
    dir,
    assertIntact: async () => {
      await root.assertIntact();
      await assertSameDirectory(dir, identity);
    },
    cleanup: async () => {
      try {
        await removeOwnFilesAndDir(dir, names);
      } finally {
        livePrivateStaging.delete(dir);
      }
    },
  };
}

/** Whether a process with this pid exists (EPERM: it exists, not ours). */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errnoCode(err) === 'EPERM';
  }
}

/** Whether `full` (already `lstat`-ed as `st`) belongs to this account — or SYSTEM / Administrators. */
async function ownedByThisAccount(
  full: string,
  st: { uid: number },
  deps: StagingDirDeps,
): Promise<boolean> {
  if (deps.platform === 'win32') {
    const probe = await deps.probeAcl(full);
    return trustedOwners(probe).has(probe.owner);
  }
  const uid = process.getuid?.();
  return uid === undefined || st.uid === uid;
}

/**
 * §C.2 step 9: remove private folders a killed earlier run left behind.
 *
 * Security review S-1 — the rules, every one load-bearing:
 *   - Only inside SyncVault's OWN locked folder, and only after it and the
 *     work folder above it passed the same checks a run applies. A work
 *     folder or own folder that fails them is not swept at all.
 *   - Only a real directory (`lstat`, never a link) named `SyncVault-*`,
 *     OWNED by this account (Windows: or SYSTEM / Administrators), carrying
 *     OUR `private-staging` marker with a pid.
 *   - Never one of a run in this process; never one whose process is ALIVE,
 *     however old (a >24 h backup to a NAS keeps its folder).
 *   - Deleted by name only — the marker, the list file, the archive the
 *     marker names and 7-Zip's `<archive>.tmp` — then a non-recursive
 *     `rmdir`. Anything else inside keeps the folder.
 *   - An UNMARKED one is only `rmdir`-ed once stale — `rmdir` cannot take
 *     content with it.
 *
 * Best effort: returns what was removed, never throws.
 */
export async function sweepOrphanPrivateStagingDirs(
  work: StagingWorkRoot | string,
  options: { now?: number; maxAgeMs?: number; deps?: StagingDirDeps } = {},
): Promise<string[]> {
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? PRIVATE_STAGING_MAX_AGE_MS;
  const removed: string[] = [];
  const root =
    typeof work === 'string'
      ? await existingStagingWorkRoot(work, options.deps ?? defaultStagingDirDeps()).catch(
          () => null,
        )
      : work;
  if (root === null) return removed;
  const entries = await fsp.readdir(root.dir, { withFileTypes: true }).catch(() => null);
  if (entries === null) return removed;
  for (const entry of entries) {
    if (!entry.name.startsWith(PRIVATE_STAGING_PREFIX)) continue;
    const full = path.join(root.dir, entry.name);
    if (livePrivateStaging.has(full)) continue;
    try {
      const st = await fsp.lstat(full);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (!(await ownedByThisAccount(full, st, root.deps))) continue;
      const marker = await readPrivateMarker(full);
      if (marker === null || marker.pid === null) {
        if (now - st.mtimeMs < maxAgeMs) continue;
        await fsp.rmdir(full);
        removed.push(full);
        continue;
      }
      if (marker.pid !== process.pid && isProcessAlive(marker.pid)) continue;
      await removeOwnFilesAndDir(full, privateFolderNames(marker.artifact));
      removed.push(full);
    } catch {
      // A leftover costs local disk; failing a backup over it would be the wrong trade.
    }
  }
  return removed;
}
