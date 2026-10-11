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
// (`sha256File` in `move.ts`, `BackupVerifier.hashFile`) are module-private.
// ---------------------------------------------------------------------------

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { SyncVaultError } from '../../models/errors.js';
import { system32Binary, windowsPowerShell } from '../../platform/windows-binaries.js';

const execFileAsync = promisify(execFile);

/** Read size for hashing and copying — bounded memory for multi-GB archives. */
const CHUNK_BYTES = 1024 * 1024;

/**
 * The destination holds other bytes than the archive that was built.
 * Thrown BEFORE the archive takes its name: nothing is recorded, retention
 * does not run, older backups stay as they were.
 */
export class BackupVerifyMismatchError extends SyncVaultError {
  constructor(destPath: string, expected: string, actual: string) {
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

async function hashOpenFile(
  handle: FileHandle,
  onChunk?: (bytesDone: number) => void,
): Promise<string> {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let done = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, CHUNK_BYTES, null);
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
 * Honest limit: an SMB client may answer the read-back from its own cache.
 * The flush in step 2 is what makes the comparison meaningful anyway — it
 * catches a short write, a torn write and a share that dropped mid-copy.
 */
export async function copyVerified(
  src: string,
  destPath: string,
  hooks: {
    onCopy?: (bytesDone: number) => void;
    onVerify?: (bytesDone: number) => void;
  } = {},
): Promise<{ sha256: string }> {
  const sent = createHash('sha256');
  let copied = 0;
  const input = await fsp.open(src, 'r');
  try {
    const output = await fsp.open(destPath, 'wx');
    try {
      const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
      for (;;) {
        const { bytesRead } = await input.read(buffer, 0, CHUNK_BYTES, null);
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
    await input.close();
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
 * §C.2 step 2: reserve `requiredBytes` in `root` (created on demand) or throw
 * BACKUP_STAGING_NO_SPACE before anything is written. Concurrent Sicherungen in
 * one process see each other's reservation. Returns the release function.
 */
export async function reserveStagingSpace(
  root: string,
  requiredBytes: number,
): Promise<() => void> {
  await fsp.mkdir(root, { recursive: true });
  const key = await fsp.realpath(root);
  const info = await fsp.statfs(key);
  const reserved = reservedBytes.get(key) ?? 0;
  const available = info.bavail * info.bsize - reserved;
  if (available < requiredBytes) {
    throw new StagingSpaceError(root, requiredBytes, Math.max(0, available));
  }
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

/** Name prefix of the per-run folders below the work folder. */
export const PRIVATE_STAGING_PREFIX = 'SyncVault-';

/**
 * Owner marker inside every private folder. Same file name as the markers
 * `backup.ts` writes, a different `purpose`, so neither sweep can claim the
 * other's trees.
 */
export const PRIVATE_STAGING_MARKER = '.syncvault-staging.json';

/**
 * Carries the folder into the CONSTANT probe script — a path is never
 * spliced into PowerShell source (CLAUDE.md, PowerShell rule).
 */
export const STAGING_DIR_ENV = 'SV_STAGING_DIR';

/** Well-known SIDs: names are localised (`Administratoren`), SIDs are not. */
const SID_SYSTEM = 'S-1-5-18';
const SID_ADMINISTRATORS = 'S-1-5-32-544';
const SID_PATTERN = /^S-1-\d+(-\d+)+$/;

/** How long another LIVE process's private folder is protected from the sweep. */
const PRIVATE_STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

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
 *   - Never `/T`: the folder is brand new and empty, and a `/T` walk with an
 *     `(OI)(CI)` grant fails on files after the strip already happened.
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

/** What `createPrivateStagingDir` needs from the machine. Injected by specs. */
export interface StagingDirDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** Run one command by absolute path; reject on a non-zero exit. */
  run: (file: string, args: readonly string[]) => Promise<void>;
  /** Windows only: owner, current account and ACEs of `dir`. */
  probeAcl: (dir: string) => Promise<StagingAclProbe>;
}

export function defaultStagingDirDeps(): StagingDirDeps {
  return {
    platform: process.platform,
    env: process.env,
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

/** One run's private folder. */
export interface PrivateStagingDir {
  /** Canonical absolute path of `<work folder>/SyncVault-<random>`. */
  dir: string;
  /**
   * Throws `BACKUP_STAGING_NOT_PRIVATE` when the work folder or the private
   * folder is no longer the directory created at the start (renamed away,
   * replaced by a link). Called before anything leaves the folder.
   */
  assertIntact: () => Promise<void>;
  /** Remove the folder and everything in it. */
  cleanup: () => Promise<void>;
}

/** Private folders of runs in THIS process — never swept, whatever their marker says. */
const livePrivateStaging = new Set<string>();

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

/**
 * The work folder must belong to this account, SYSTEM / Administrators
 * (Windows) or root (POSIX). Its owner could otherwise rename the private
 * folder away and put a link in its place. POSIX additionally refuses a
 * world-writable folder without the sticky bit, for the same reason; `/tmp`
 * (root-owned, sticky) passes.
 *
 * Residual risk, stated: on Windows a work folder that INHERITS
 * `Authenticated Users:M` from `C:\` (the usual `C:\temp`) can be renamed by
 * any user. `assertIntact` catches a swap before the archive leaves the
 * folder, but 7-Zip writes by path while it runs.
 */
async function assertTrustedRoot(root: string, deps: StagingDirDeps): Promise<void> {
  if (deps.platform === 'win32') {
    const probe = await deps.probeAcl(root);
    const trusted = new Set([probe.user, SID_SYSTEM, SID_ADMINISTRATORS]);
    if (!trusted.has(probe.owner)) {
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
  const anyoneMayRename = (st.mode & 0o002) !== 0 && (st.mode & 0o1000) === 0;
  if (foreignOwner) {
    throw new StagingNotPrivateError(root, `the work folder belongs to uid ${st.uid}`);
  }
  if (anyoneMayRename) {
    throw new StagingNotPrivateError(
      root,
      'anyone may rename entries in the work folder (no sticky bit)',
    );
  }
}

/** POSIX: `mkdtemp` already creates 0700 — enforced and verified anyway. */
async function restrictPosixMode(dir: string): Promise<void> {
  await fsp.chmod(dir, 0o700);
  const st = await fsp.lstat(dir);
  const uid = process.getuid?.();
  if ((st.mode & 0o077) !== 0 || (uid !== undefined && st.uid !== uid)) {
    throw new StagingNotPrivateError(
      dir,
      `mode ${(st.mode & 0o777).toString(8)}, owner uid ${st.uid}`,
    );
  }
}

function onlyAllowedAces(probe: StagingAclProbe, allowed: ReadonlySet<string>): boolean {
  return probe.aces.every((ace) => ace.type !== 'Allow' || allowed.has(ace.sid));
}

/**
 * Windows: owner checked right after the mkdir and again after the ACL
 * change; nothing is re-permissioned when the folder is private already —
 * the service's default below its locked-down data directory inherits
 * exactly SYSTEM, Administrators and the service SID.
 */
async function restrictWindowsAcl(dir: string, deps: StagingDirDeps): Promise<void> {
  const before = await deps.probeAcl(dir);
  const allowed: ReadonlySet<string> = new Set([before.user, SID_SYSTEM, SID_ADMINISTRATORS]);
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

async function writePrivateMarker(dir: string): Promise<void> {
  const marker = {
    tool: 'SyncVault',
    purpose: 'private-staging',
    version: 1,
    pid: process.pid,
    createdAt: new Date().toISOString(),
  };
  await fsp.writeFile(path.join(dir, PRIVATE_STAGING_MARKER), JSON.stringify(marker), {
    encoding: 'utf8',
    flag: 'wx',
  });
}

/** The marker when THIS tool wrote it for a private folder, else null. Content is checked, not the name. */
async function readPrivateMarker(
  dir: string,
): Promise<{ pid: number | null; createdAtMs: number | null } | null> {
  try {
    const raw = await fsp.readFile(path.join(dir, PRIVATE_STAGING_MARKER), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record: Record<string, unknown> = { ...parsed };
    if (record['tool'] !== 'SyncVault' || record['purpose'] !== 'private-staging') return null;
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

/**
 * §C.2 step 1: `<root>/SyncVault-<random>`, private to this account (plus
 * SYSTEM and Administrators on Windows), marked as ours.
 *
 * `root` is created on demand and canonicalised once (`/tmp` is
 * `/private/tmp` on macOS). The private folder itself may never be a link.
 * Any failure removes the folder again before the error propagates.
 */
export async function createPrivateStagingDir(
  root: string,
  deps: StagingDirDeps = defaultStagingDirDeps(),
): Promise<PrivateStagingDir> {
  await fsp.mkdir(root, { recursive: true });
  const canonicalRoot = await fsp.realpath(root);
  await assertTrustedRoot(canonicalRoot, deps);
  const rootIdentity = await plainDirectoryIdentity(canonicalRoot);

  const dir = await fsp.mkdtemp(path.join(canonicalRoot, PRIVATE_STAGING_PREFIX));
  livePrivateStaging.add(dir);
  const discard = async (): Promise<void> => {
    livePrivateStaging.delete(dir);
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  };
  const identity = await plainDirectoryIdentity(dir).catch(async (err: unknown) => {
    await discard();
    throw err;
  });
  try {
    if (deps.platform === 'win32') await restrictWindowsAcl(dir, deps);
    else await restrictPosixMode(dir);
    // LAST: the marker inherits the restricted permissions, and a folder
    // carrying it is one whose lockdown succeeded.
    await writePrivateMarker(dir);
    await assertSameDirectory(dir, identity);
  } catch (err) {
    await discard();
    throw err;
  }
  return {
    dir,
    assertIntact: async () => {
      await assertSameDirectory(canonicalRoot, rootIdentity);
      await assertSameDirectory(dir, identity);
    },
    cleanup: async () => {
      try {
        await fsp.rm(dir, { recursive: true, force: true });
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
    return err instanceof Error && 'code' in err && err.code === 'EPERM';
  }
}

/**
 * §C.2 step 9: remove private folders a killed earlier run left behind.
 *
 * Same rules as `sweepOrphanTempArtifacts` on the destination side: only a
 * real directory (`lstat`, never a link) named `SyncVault-*` that carries OUR
 * `private-staging` marker is removed recursively; never one of a run in this
 * process, never a fresh one of another live process. An UNMARKED one is
 * only `rmdir`-ed once stale — `rmdir` cannot take content with it, so a
 * user's own `SyncVault-Rechnungen` folder survives. Best effort: returns
 * what was removed, never throws.
 */
export async function sweepOrphanPrivateStagingDirs(
  root: string,
  options: { now?: number; maxAgeMs?: number } = {},
): Promise<string[]> {
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? PRIVATE_STAGING_MAX_AGE_MS;
  const removed: string[] = [];
  const canonicalRoot = await fsp.realpath(root).catch(() => null);
  if (canonicalRoot === null) return removed;
  const entries = await fsp.readdir(canonicalRoot, { withFileTypes: true }).catch(() => null);
  if (entries === null) return removed;
  for (const entry of entries) {
    if (!entry.name.startsWith(PRIVATE_STAGING_PREFIX)) continue;
    const full = path.join(canonicalRoot, entry.name);
    if (livePrivateStaging.has(full)) continue;
    try {
      const st = await fsp.lstat(full);
      if (!st.isDirectory()) continue;
      const marker = await readPrivateMarker(full);
      if (marker === null) {
        if (now - st.mtimeMs < maxAgeMs) continue;
        await fsp.rmdir(full);
        removed.push(full);
        continue;
      }
      const fresh = marker.createdAtMs !== null && now - marker.createdAtMs < maxAgeMs;
      const otherLiveProcess =
        marker.pid !== null && marker.pid !== process.pid && isProcessAlive(marker.pid);
      if (fresh && otherLiveProcess) continue;
      await fsp.rm(full, { recursive: true, force: true });
      removed.push(full);
    } catch {
      // A leftover costs local disk; failing a backup over it would be the wrong trade.
    }
  }
  return removed;
}
