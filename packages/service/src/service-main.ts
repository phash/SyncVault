// ---------------------------------------------------------------------------
// SyncVault — Standalone service entry point (Windows Service / systemd)
// ---------------------------------------------------------------------------
// This entry point is used when SyncVault runs as a Windows Service
// (registered via `syncvault service install`) or as a POSIX daemon. It
// differs from the in-Electron embedded server in three ways:
//
//   1. It owns its own data directory (ProgramData on Windows, XDG on
//      POSIX) instead of reading `app.getPath('userData')` from Electron.
//   2. It handles SIGTERM + SIGINT gracefully so `net stop SyncVault`
//      drains the sync engine + Fastify cleanly (same pattern as the
//      STABILITY-H2 before-quit flow in Electron).
//   3. It uses a persistent disk-backed SQLite DB instead of `:memory:`
//      (which is fine for dev but obviously wrong for a running service).
//
// The Electron app and this service-main both call the same
// `createServer()` factory, so they share all route code, auth, rate
// limits, etc. The only difference is the lifecycle wrapper.
//
// Intended launch target for node-windows:
//   `node <path-to>/packages/service/dist/service-main.js`
// See `cli.ts` command `service install` for how this is registered.
// ---------------------------------------------------------------------------

// Review 2026-11-12 #19: before any other import — libuv sizes its pool once.
import './threadpool-size.js';
import path from 'node:path';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import {
  findBundledSevenZip,
  findSevenZip,
  restoreJournalPath,
  SyncVaultError,
} from '@syncvault/core';
import { createServer } from './server.js';
import { system32Binary, windowsPowerShell } from './windows-binaries.js';
import {
  ACL_TARGET_ENV,
  aclReadFailureCause,
  aclReportScript,
  grantsModify,
  grantsRepermission,
  isLockedDown,
  parseAclReport,
  protectedDirectoryAclScript,
  psSingleQuoted,
  SERVICE_ACCOUNT,
  serviceSid,
  SID_ADMINISTRATORS,
  SID_LOCAL_SYSTEM,
  type AclReport,
} from './windows-acl.js';
import {
  TREE_HARDENED_MARKER,
  treeMarkerTrusted,
  findDataDirAncestorRefusal,
  type GrantVetDeps,
} from './service-account.js';
import { getFileLogger, initFileLogger } from './logger.js';
import { consumePlannedStopMarker } from './planned-stop.js';
import { SERVICE_BASE_URL, SERVICE_HOST, SERVICE_PORT } from './constants.js';
import { resolveDataDir } from './paths.js';
import { SERVICE_VERSION } from './version.js';

// ── Paths ────────────────────────────────────────────────────────────────

// SVC-25: `resolveDataDir` lives in paths.ts, the single source the CLI uses
// too — two copies of the same platform switch had already been kept in sync
// by a comment asking for it. Re-exported below for existing importers.

// ── Data-directory trust (S4) ────────────────────────────────────────────

/**
 * Thrown when the service is asked to adopt a database it cannot prove is its
 * own.
 *
 * The message is the remediation: this reaches an operator through the winsw
 * error log or the console, with no UI in front of it.
 */
export class UntrustedDataDirError extends SyncVaultError {
  constructor(dir: string, owner: string) {
    super(
      // ASCII only, and the remedy carries the REAL path. This message is
      // written to the winsw log and to the SCM console, which read in the
      // machine's OEM codepage, not UTF-8: em dashes came back as `?"` on a
      // real Windows 11 run. A refusal the operator cannot read, with a
      // command they cannot paste, is a refusal that costs them an hour.
      `Refusing to start: the data directory "${dir}" already exists and is not owned by this ` +
        `machine's administrators (owner: ${owner}). It holds the SyncVault database, which ` +
        'decides what this service - running with full privileges - copies, overwrites and ' +
        'deletes, so adopting one that a standard user could have written is not something a ' +
        'backup tool may do quietly. Fix it by taking ownership of the directory (on Windows: ' +
        // By SID: icacls resolves `Administrators` through the language pack
        // (`Administratoren` on a German Windows) and the command would fail.
        `icacls "${dir}" /setowner *S-1-5-32-544 /T /C /L), by deleting it if it is not yours, or ` +
        'by pointing SYNCVAULT_DATA_DIR somewhere you control. Set SYNCVAULT_TRUST_DATA_DIR=1 ' +
        'only if you are certain the directory and the database in it are yours.',
      'DATA_DIR_UNTRUSTED',
      { dir, owner },
    );
    this.name = 'UntrustedDataDirError';
  }
}

/**
 * Review 2026-11-12 #62: an explicit data dir below a folder a standard user
 * can rename or re-permission. Code: `DATA_DIR_PARENT_EXPOSED`. ASCII only.
 */
export class DataDirParentExposedError extends SyncVaultError {
  constructor(dir: string) {
    super(
      `Refusing to start: a folder above the data directory "${dir}" can be renamed or ` +
        're-permissioned by a standard user (or is a link). The service would restrict the ' +
        'data directory with full privileges, and such a user could redirect that to any ' +
        'folder. Move SYNCVAULT_DATA_DIR below an administrator-only folder (the default is ' +
        '%ProgramData%\\SyncVault), or remove the Modify / Full control rights of Users and ' +
        'Authenticated Users on the folders above it. Set SYNCVAULT_TRUST_DATA_DIR=1 only if no ' +
        'one else can log on to this machine.',
      'DATA_DIR_PARENT_EXPOSED',
      { dir },
    );
    this.name = 'DataDirParentExposedError';
  }
}

/**
 * Review 2026-11-12 #62 (owner decision R3 #62): before the LocalSystem
 * service writes any ACL on an EXPLICIT data dir (`SYNCVAULT_DATA_DIR`), the
 * folders above it must be ones no standard user can swap. The default
 * (%ProgramData%\SyncVault of the service's own profile) is not re-vetted
 * at every start; `SYNCVAULT_TRUST_DATA_DIR=1` stays the escape hatch.
 */
export function assertDataDirAncestorsSafe(
  dataDir: string,
  env: NodeJS.ProcessEnv,
  deps: GrantVetDeps,
): void {
  if (!env['SYNCVAULT_DATA_DIR'] || env['SYNCVAULT_TRUST_DATA_DIR'] === '1') return;
  const refusal = findDataDirAncestorRefusal(dataDir, deps);
  if (refusal === null) return;
  if (refusal.refusal === 'security-unreadable') {
    throw new DataDirSecurityUnreadableError(dataDir, refusal.folder, refusal.cause);
  }
  throw new DataDirParentExposedError(dataDir);
}

/**
 * 0.12.0 VM smoke: the permissions of a folder above an explicit data dir
 * could not be read (a Get-Acl timeout under load). Refused like an exposed
 * parent, but said as what it is. Code: `DATA_DIR_SECURITY_UNREADABLE`.
 */
export class DataDirSecurityUnreadableError extends SyncVaultError {
  constructor(dir: string, folder: string, cause?: string) {
    super(
      `Refusing to start: could not read the permissions of "${folder}"` +
        (cause !== undefined ? ` (${cause})` : '') +
        `, a folder above the data directory "${dir}", so it is not known whether the ` +
        'permissions the service writes there could be redirected. Try again (start the ' +
        'service again once the machine is less busy).',
      'DATA_DIR_SECURITY_UNREADABLE',
      { dir, folder, ...(cause !== undefined ? { cause } : {}) },
    );
    this.name = 'DataDirSecurityUnreadableError';
  }
}

/**
 * Thrown when the data directory is, sits below, or contains a symlink or
 * junction. Code: `DATA_DIR_IS_LINK`. ASCII only, like the error above.
 */
export class DataDirIsLinkError extends SyncVaultError {
  constructor(dir: string, linkPath: string) {
    super(
      `Refusing to start: "${linkPath}" in the data directory "${dir}" is a symbolic link or ` +
        'junction. The service runs with full privileges and restricts its data directory ' +
        'without following links, so a link here could make it protect the wrong place or ' +
        'write its files somewhere else entirely. Nothing creates links in this directory on ' +
        'its own: remove the link (or point SYNCVAULT_DATA_DIR at a real directory) and start ' +
        'the service again.',
      'DATA_DIR_IS_LINK',
      { dir, linkPath },
    );
    this.name = 'DataDirIsLinkError';
  }
}

/** `existsSync` follows links, so a link to nothing reads as absent. */
function isDanglingLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Refuse a data directory that is, or sits below, a symlink or junction.
 * Cheap (no walk): `main()` runs it BEFORE any privileged icacls call, so
 * the hardening never acts through a link, and again as part of
 * `assertNoLinksInDataDir` afterwards.
 */
export function assertDataDirIsNotALink(dir: string): void {
  const resolved = path.resolve(dir);
  const real = realpathSync.native(resolved);
  const same =
    process.platform === 'win32'
      ? real.toLowerCase() === resolved.toLowerCase()
      : real === resolved;
  if (lstatSync(resolved).isSymbolicLink() || !same) {
    throw new DataDirIsLinkError(dir, resolved);
  }
}

/**
 * Refuse a data directory that is a link, sits below one, or contains one.
 *
 * `windowsHardeningCommands` passes `/L` so its recursive walks never follow a
 * junction OUT of the directory. That leaves two ways a link still hurts:
 * applied to a directory that IS a junction, `/L` protects the junction object
 * and not its target; and a junction left inside (say `logs`) would have the
 * SYSTEM logger write wherever it points. Both can be planted while the
 * directory still carries ProgramData's inherited `Users:(CI)(AD)` — or at any
 * time by a user who created the directory before the first start.
 *
 * So this runs AFTER `secureDataDir`: from then on a standard user can no
 * longer create, rename or delete anything in the tree, and what this walk
 * sees is what the service will use. Nothing legitimate puts a link here.
 */
export function assertNoLinksInDataDir(
  dir: string,
  readdir: (p: string) => Dirent[] = (p) => readdirSync(p, { withFileTypes: true }),
): void {
  assertDataDirIsNotALink(dir);
  const root = path.resolve(dir);
  const pending = [root];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    for (const entry of readdir(current)) {
      const full = path.join(current, entry.name);
      // Dirent reports junctions and symlinks alike as symbolic links, and
      // never follows them — so a linked directory is not walked into.
      if (entry.isSymbolicLink()) throw new DataDirIsLinkError(dir, full);
      // Review 2026-11-12 #95: the content trees are checked themselves (a
      // junction NAMED undo-trash is refused above) but not walked.
      if (current === root && DATA_DIR_CONTENT_TREES.has(entry.name.toLowerCase())) continue;
      if (entry.isDirectory()) pending.push(full);
    }
  }
}

/**
 * Review 2026-11-12 #95: folders of the data dir that hold copies of the
 * user's files — the undo trash and the default work folder for packed
 * Sicherungen. They can hold hundreds of thousands of entries, so the
 * start-up link walk does not descend into them; the undo restore, the
 * sweep and the executor refuse links there themselves.
 */
export const DATA_DIR_CONTENT_TREES: ReadonlySet<string> = new Set(['undo-trash', 'staging']);

// Written into the data directory once the recursive icacls walk succeeded,
// so later starts touch only the directory itself. Defined beside the
// reconfigure plan, which honours it too (review 2026-11-12 #64).
export { TREE_HARDENED_MARKER };

/** Owner SIDs a pre-existing data directory may legitimately have on Windows. */
const TRUSTED_OWNER_SIDS = new Set([
  'S-1-5-18', // NT AUTHORITY\SYSTEM — what `mkdirSync` under the service produces
  'S-1-5-32-544', // BUILTIN\Administrators — what `secureDataDir` sets
]);

export interface DataDirTrustDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** Does the path exist? Both the directory and the database are asked. */
  exists: (p: string) => boolean;
  /** POSIX: owner uid + permission bits of the directory. */
  statDir: (p: string) => { uid: number; mode: number };
  /** POSIX: the effective uid of this process. */
  euid: () => number;
  /** Windows: owner SID of the directory, or null when it cannot be read. */
  ownerSid: (p: string) => string | null;
}

/**
 * Read a directory's owner SID, language-independently.
 *
 * `icacls` prints the DACL and not the owner, so this is PowerShell — but it
 * asks for the SID rather than the account NAME for the same reason
 * `windowsHardeningCommands` writes SIDs: `BUILTIN\Administrators` is
 * `VORDEFINIERT\Administratoren` on a German install, and a name comparison
 * would silently mis-classify most of the world's machines.
 */
/**
 * The PowerShell invocation that reads a directory's owner SID.
 *
 * Split out because it interpolates an operator-controlled path
 * (`SYNCVAULT_DATA_DIR`) into a command that runs as LocalSystem. PowerShell
 * single-quoted strings escape `'` by doubling it; without that, a directory
 * named `C:\x'; Remove-Item -Recurse C:\ ; '` is arbitrary code as SYSTEM.
 * `-LiteralPath` keeps `[`, `]` and `*` from being read as wildcards.
 */
export function ownerSidCommand(dir: string): string[] {
  return [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `(Get-Acl -LiteralPath ${psSingleQuoted(dir)}).GetOwner([System.Security.Principal.SecurityIdentifier]).Value`,
  ];
}

/**
 * The SID out of PowerShell's stdout, or null when the output is not one.
 *
 * Null is not "assume trusted" — `assertTrustedDataDir` turns it into a
 * refusal. Anything unexpected (an error line, a banner, a truncated SID) has
 * to land there rather than be coerced into a value.
 */
export function parseOwnerSid(out: string): string | null {
  const sid = out.trim();
  return /^S-1-\d+(-\d+)+$/.test(sid) ? sid : null;
}

function readWindowsOwnerSid(dir: string): string | null {
  try {
    return parseOwnerSid(
      execFileSync(windowsPowerShell(), ownerSidCommand(dir), {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15_000,
      }),
    );
  } catch {
    return null;
  }
}

/**
 * Refuse to adopt a database this service cannot prove is its own (S4).
 *
 * WHY `secureDataDir` IS NOT ENOUGH. It takes ownership and rewrites the DACL
 * unconditionally, but never looks at who owned the directory BEFORE — so the
 * scenario it was written for still worked end to end. `C:\ProgramData` grants
 * BUILTIN\Users "create folders" and CREATOR OWNER full control, so a standard
 * user creates `C:\ProgramData\SyncVault` ahead of the first service start,
 * plants `syncvault.db`, and the SYSTEM service adopts an attacker-authored
 * database — `workflows` rows carrying `delete` steps and cron triggers
 * included. The directory only became a trust boundary from the SECOND start
 * onward. This is the first.
 *
 * REFUSE, RATHER THAN QUARANTINE-AND-START-CLEAN. Both stop the adoption. The
 * difference is what a user experiences when the check is WRONG — an
 * administrator who created the folder by hand, or restored it from a backup.
 * Quarantining renames the database aside and the service comes up healthy
 * with no jobs, no workflows and no ledger: the Dashboard looks fine, the
 * nightly Sicherung stops, and nobody is told. That is precisely the silent
 * misbehaviour CLAUDE.md ranks below a loud error. Refusing destroys nothing,
 * is visible immediately (the SCM reports a failed start, the UI cannot
 * reach the service), and names its own remedy above.
 *
 * ON WINDOWS ANY EXISTING DIRECTORY IS CHECKED, database or not. A directory
 * a standard user created and owns can be swapped for a junction, or carry
 * an open handle with WRITE_DAC, at any moment before the hardening takes it
 * away — "no database yet" does not make it safe. A first install is not
 * affected: the directory does not exist, and the service creates it (owner
 * SYSTEM or Administrators). `main()` calls this again right after
 * `mkdirSync`, so a directory raced in between the two is caught as well.
 * On POSIX the check stays scoped to adoption (database present): the
 * directory lives in the user's own state dir.
 *
 * `SYNCVAULT_TRUST_DATA_DIR=1` is the escape hatch, for the developer running
 * `node service-main.js` unelevated on Windows (where `secureDataDir`'s
 * `icacls` cannot have succeeded, so the directory is owned by them) and for
 * anyone whose owner cannot be read.
 */
export function assertTrustedDataDir(dir: string, dbPath: string, deps: DataDirTrustDeps): void {
  if (deps.env['SYNCVAULT_TRUST_DATA_DIR'] === '1') return;
  // Nothing on disk yet: the service will create it.
  if (!deps.exists(dir)) return;

  if (deps.platform === 'win32') {
    const sid = deps.ownerSid(dir);
    // An unreadable owner is not a pass. The point of the check is that an
    // unproven database does not get adopted, and "we could not tell" is
    // unproven — the escape hatch above is the one-step way out.
    if (sid === null) throw new UntrustedDataDirError(dir, 'unreadable');
    if (!TRUSTED_OWNER_SIDS.has(sid)) throw new UntrustedDataDirError(dir, sid);
    return;
  }

  // Nothing to adopt: `secureDataDir`'s chmod is the whole answer on POSIX.
  if (!deps.exists(dbPath)) return;

  // POSIX equivalent. The directory lives under the user's own state dir, so
  // "owned by me or by root" is the norm; anything else means another local
  // account authored the database. Group/other-writable is the direct analogue
  // of the inherited `BUILTIN\Users:(AD)` ACE — whoever can write into the
  // directory can replace the database in it.
  let stat: { uid: number; mode: number };
  try {
    stat = deps.statDir(dir);
  } catch {
    throw new UntrustedDataDirError(dir, 'unreadable');
  }
  if (stat.uid !== deps.euid() && stat.uid !== 0) {
    throw new UntrustedDataDirError(dir, `uid ${stat.uid}`);
  }
  if ((stat.mode & 0o022) !== 0) {
    throw new UntrustedDataDirError(dir, `mode ${(stat.mode & 0o777).toString(8)}`);
  }
}

/** What was in the data dir at the S4 trust check. */
export interface StartupPlantSnapshot {
  db: boolean;
  journal: boolean;
}

export function startupPlantSnapshot(
  dbPath: string,
  exists: (p: string) => boolean,
): StartupPlantSnapshot {
  return { db: exists(dbPath), journal: exists(restoreJournalPath(dbPath)) };
}

/**
 * S4, after hardening: a database — or a config-restore journal, which makes
 * createServer rename a `.pre-restore-*` file into place — that was not
 * there at the trust check was planted while the directory was still open.
 * Never adopt either.
 */
export function assertNothingPlantedDuringStartup(
  dataDir: string,
  dbPath: string,
  before: StartupPlantSnapshot,
  exists: (p: string) => boolean,
): void {
  if (!before.db && exists(dbPath)) {
    throw new UntrustedDataDirError(dataDir, 'database appeared during startup');
  }
  if (!before.journal && exists(restoreJournalPath(dbPath))) {
    throw new UntrustedDataDirError(dataDir, 'restore journal appeared during startup');
  }
}

/** The production wiring for {@link assertTrustedDataDir}. */
function dataDirTrustDeps(): DataDirTrustDeps {
  return {
    platform: process.platform,
    env: process.env,
    exists: existsSync,
    statDir: (p): { uid: number; mode: number } => {
      const s = statSync(p);
      return { uid: s.uid, mode: s.mode };
    },
    euid: () => (typeof process.geteuid === 'function' ? process.geteuid() : 0),
    ownerSid: readWindowsOwnerSid,
  };
}

// ── Data-directory hardening (L2) ────────────────────────────────────────

/**
 * The commands that lock down `dir`, in the order they must run.
 *
 * `directory` touches the directory alone and runs on every start. `tree`
 * walks everything below it and only has to run until it has succeeded once
 * (see `SecureDataDirDeps.treeHardened`): from then on nobody but SYSTEM and
 * the administrators can create anything in the tree, and what the service
 * creates inherits the directory's DACL by itself.
 *
 * Every icacls walk carries `/L` — act on a symlink/junction ITSELF, never on
 * its target — so no walk can be led out of the directory.
 * (`assertNoLinksInDataDir` then refuses a tree that contains a link at all.)
 */
export function windowsHardeningCommands(
  dir: string,
  env: NodeJS.ProcessEnv = process.env,
): {
  directory: string[][];
  tree: string[][];
} {
  return {
    directory: [
      [
        // Absolute paths (SEC-21): a bare name is resolved through the
        // current directory first.
        windowsPowerShell(env),
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        protectedDirectoryAclScript(dir),
      ],
    ],
    tree: [
      [
        system32Binary('icacls.exe', env),
        `${dir}\\*`,
        '/setowner',
        SID_ADMINISTRATORS,
        '/T',
        '/C',
        '/L',
        '/Q',
      ],
      // Everything below inherits from the directory and nothing else. Also
      // heals a tree 0.10.0 left with empty DACLs: the owner (set just above;
      // the SYSTEM token holds Administrators) may always rewrite a DACL.
      // icacls expands the `*` itself; there is no shell.
      [system32Binary('icacls.exe', env), `${dir}\\*`, '/reset', '/T', '/C', '/L', '/Q'],
    ],
  };
}

export interface SecureDataDirDeps {
  platform: NodeJS.Platform;
  chmod: (p: string, mode: number) => void;
  run: (file: string, args: string[]) => void;
  warn: (message: string, meta: Record<string, unknown>) => void;
  /**
   * Whether `dir` has any entries. The tree commands glob `<dir>\\*`, which
   * matches nothing — and makes icacls exit non-zero — in an empty directory.
   * Defaults to "yes".
   */
  hasChildren?: (dir: string) => boolean;
  /**
   * Whether the tree walk already succeeded on an earlier start. Walking
   * 100k undo-trash files on every boot delays the service for no gain.
   * Defaults to "no".
   */
  treeHardened?: (dir: string) => boolean;
  /** Record that the tree walk succeeded. */
  markTreeHardened?: (dir: string) => void;
  /**
   * Windows only: carry on with a warning when icacls fails, instead of
   * refusing to start. For the developer running `node service-main.js`
   * unelevated (`SYNCVAULT_TRUST_DATA_DIR=1`), never for the real service.
   */
  failOpen?: boolean;
}

/**
 * Thrown when the service runs as its virtual account and finds its data
 * directory missing or not locked down. Code: `DATA_DIR_NOT_PREPARED`.
 */
export class DataDirNotPreparedError extends SyncVaultError {
  /**
   * @param accountSid Review 2026-11-12 #94: set when the service runs as an
   *   account an administrator chose (not LocalSystem, not the virtual
   *   account); the message then names it and the grant that lets it in,
   *   instead of sending the admin to `reconfigure`, which would replace it.
   */
  constructor(dir: string, reason: string, accountSid?: string, remedy?: string) {
    super(
      accountSid === undefined
        ? `Refusing to start: the data directory "${dir}" is not prepared for the SyncVault ` +
            `service account (${reason}). The service runs as ${SERVICE_ACCOUNT}, which may use ` +
            'but never change the permissions of its own directory. Run "syncvault service ' +
            'install" (or "syncvault service reconfigure") from an administrator prompt.'
        : `Refusing to start: the data directory "${dir}" is not prepared for the account the ` +
            `service logs on as (${accountSid}; ${reason}). That account is kept. ` +
            `${remedy ?? grantRemedy(dir, accountSid)} - then start the service again.`,
      'DATA_DIR_NOT_PREPARED',
      { dir, reason, ...(accountSid === undefined ? {} : { accountSid }) },
    );
    this.name = 'DataDirNotPreparedError';
  }
}

/** The grant that lets a custom service account into its data dir (#94). */
function grantRemedy(dir: string, accountSid: string): string {
  return (
    'Give it access from an administrator prompt: ' +
    `icacls "${dir}" /grant "*${accountSid}:(OI)(CI)M" /L`
  );
}

/**
 * Follow-up of #94: what is wrong with a data dir a custom account found,
 * and the remedy for exactly that. A grant fixes only a missing entry (and an
 * unreadable ACL — the account without an entry cannot read it); a foreign
 * entry, inheritance or a wrong owner each need their own command.
 */
function customAccountProblem(
  dir: string,
  report: AclReport,
  allowed: readonly string[],
  accountSid: string,
): { reason: string; remedy: string } | null {
  const owners = [SID_LOCAL_SYSTEM.slice(1), SID_ADMINISTRATORS.slice(1)];
  const foreign = [...new Set(report.aces.map((a) => a.sid))].filter((s) => !allowed.includes(s));
  const steps: string[] = [];
  const reasons: string[] = [];
  if (!report.protected) {
    reasons.push('it inherits permissions from its parent');
    steps.push(`icacls "${dir}" /inheritance:d /L`);
  }
  if (!owners.includes(report.owner)) {
    reasons.push(`it is owned by ${report.owner}`);
    steps.push(`icacls "${dir}" /setowner "*${SID_ADMINISTRATORS.slice(1)}" /L`);
  }
  if (foreign.length > 0) {
    reasons.push(`it has entries for ${foreign.join(', ')}`);
    for (const sid of foreign) steps.push(`icacls "${dir}" /remove:g "*${sid}" /L`);
  }
  if (steps.length > 0) {
    return {
      reason: `its permissions are not the expected ones: ${reasons.join('; ')}`,
      remedy: `Lock it down from an administrator prompt: ${steps.join(' ; ')}`,
    };
  }
  if (!report.aces.some((ace) => ace.sid === accountSid && grantsModify(ace))) {
    return {
      reason: 'it has no entry for this account with read/write access',
      remedy: grantRemedy(dir, accountSid),
    };
  }
  return null;
}

/**
 * Review 2026-11-12 #94: which identity the service process has. LocalSystem
 * hardens its own data directory; the virtual account and any other account
 * only verify what an administrator prepared. An unreadable identity keeps
 * the strict virtual-account check.
 */
export function classifyProcessIdentity(sid: string | null): 'localsystem' | 'virtual' | 'other' {
  if (sid === SID_LOCAL_SYSTEM.slice(1)) return 'localsystem';
  if (sid === null || sid === serviceSid()) return 'virtual';
  return 'other';
}

export interface PreparedDataDirDeps {
  exists: (p: string) => boolean;
  readAclReport: (dir: string) => AclReport | null;
}

/**
 * The virtual account's side of the data-directory contract (SEC-6).
 *
 * As `NT SERVICE\syncvault.exe` the service holds no SeRestorePrivilege and
 * no ownership: it cannot set an owner or a protected DACL, and it must not
 * create the directory itself (ProgramData would lend it `Users:(CI)(AD)`).
 * The elevated `syncvault service install`/`reconfigure` prepares the
 * directory; at runtime the service only VERIFIES and refuses anything else.
 */
export function verifyPreparedDataDir(
  dir: string,
  deps: PreparedDataDirDeps,
  /** #94: the SID of a custom account the service runs as; it may hold an entry too. */
  accountSid?: string,
): string[] {
  if (!deps.exists(dir)) {
    throw new DataDirNotPreparedError(
      dir,
      'it does not exist',
      accountSid,
      // A grant on a missing folder fails. Only the elevated reconfigure
      // creates and locks it — and it replaces the account, so say so.
      accountSid === undefined
        ? undefined
        : 'Create and lock it from an administrator prompt with "syncvault service reconfigure ' +
            `--force" (that switches the service to ${SERVICE_ACCOUNT}), set the account again ` +
            `in Services (services.msc), then: icacls "${dir}" /grant "*${accountSid}:(OI)(CI)M" /L`,
    );
  }
  const report = deps.readAclReport(dir);
  if (report === null) {
    throw new DataDirNotPreparedError(dir, 'its permissions cannot be read', accountSid);
  }
  const sid = serviceSid();
  const allowed = [
    SID_LOCAL_SYSTEM.slice(1),
    SID_ADMINISTRATORS.slice(1),
    sid,
    ...(accountSid === undefined ? [] : [accountSid]),
  ];
  if (accountSid !== undefined) {
    // Allowed is not enough: the account must have its own read/write entry,
    // or the service dies at the database open without this guidance.
    const problem = customAccountProblem(dir, report, allowed, accountSid);
    if (problem !== null) {
      throw new DataDirNotPreparedError(dir, problem.reason, accountSid, problem.remedy);
    }
  }
  if (!isLockedDown(report, allowed)) {
    throw new DataDirNotPreparedError(dir, 'its permissions are not the expected ones', accountSid);
  }
  // F9: the service SID needs Modify only. Installs prepared before that
  // grant it FullControl — WRITE_DAC / WRITE_OWNER on its own directory. The
  // account cannot reduce its own rights, and refusing would brick every one
  // of those installs, so it starts and SAYS so; the elevated reconfigure
  // rewrites the DACL with Modify.
  const warnings: string[] = [];
  if (report.aces.some((ace) => ace.sid === sid && grantsRepermission(ace))) {
    warnings.push(
      `The service account may change the permissions of its data directory "${dir}" (it was ` +
        'prepared by an older version). Run "syncvault service reconfigure" from an ' +
        'administrator prompt to reduce that to read/write access.',
    );
  }
  return warnings;
}

function readProcessSid(): string | null {
  try {
    const out = execFileSync(system32Binary('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
    });
    return /"(S-1-[\d-]+)"/.exec(out)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Why the last {@link readAclReport} of a folder failed (0.12.0 VM smoke). */
const aclReadFailures = new Map<string, string>();

function readAclReport(dir: string): AclReport | null {
  try {
    const report = parseAclReport(
      execFileSync(
        windowsPowerShell(),
        ['-NoProfile', '-NonInteractive', '-Command', aclReportScript()],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 15_000,
          env: { ...process.env, [ACL_TARGET_ENV]: dir },
        },
      ),
    );
    if (report === null) aclReadFailures.set(dir, 'unreadable answer');
    else aclReadFailures.delete(dir);
    return report;
  } catch (err) {
    aclReadFailures.set(dir, aclReadFailureCause(err));
    return null;
  }
}

/** Thrown when the data directory could not be locked down. Code: `DATA_DIR_NOT_HARDENED`. */
export class DataDirHardeningError extends SyncVaultError {
  constructor(dir: string, command: string, cause: string) {
    super(
      `Refusing to start: could not restrict the permissions of the data directory "${dir}" ` +
        `(${command}: ${cause}). Without that, standard users could read or rewrite the ` +
        'SyncVault database this service runs with full privileges. Run "syncvault service ' +
        'reconfigure" from an administrator prompt (it prepares the directory and moves the ' +
        'service to its own account), or fix the permissions by hand so that only SYSTEM and ' +
        'Administrators have access.',
      'DATA_DIR_NOT_HARDENED',
      { dir, command, cause },
    );
    this.name = 'DataDirHardeningError';
  }
}

/**
 * Restrict the service's data directory to the account the service runs as.
 *
 * WHY (L2, and it is a real finding, not a theoretical one). The service runs
 * as **LocalSystem**, and its SQLite database — including the backup ledger,
 * which is the SOLE authority for what retention may delete — lives at
 * `%ProgramData%\SyncVault\syncvault.db`. `mkdirSync` applies no ACL of its
 * own, so the directory simply INHERITS `C:\ProgramData`'s, and that ACL
 * contains two entries that matter:
 *
 *   BUILTIN\Users:(CI)(AD)        create folders / append data
 *   CREATOR OWNER:(OI)(CI)(IO)(F) full control, to whoever created it
 *
 * A standard user could otherwise plant or rewrite `syncvault.db`, and a
 * crafted row then reaches `fs.rm(..., { recursive: true })` running as
 * SYSTEM. The database file is the trust boundary for the whole service, so
 * the directory holding it has to be one too.
 *
 * FAIL CLOSED on Windows: a SYSTEM service on an unprotected database is the
 * exact exposure this exists to prevent, and a refusal is loud. POSIX gets the
 * equivalent `0700` with a warning on failure — the directory sits in the
 * user's own state dir there.
 */
export function secureDataDir(dir: string, deps: SecureDataDirDeps): void {
  if (deps.platform !== 'win32') {
    try {
      deps.chmod(dir, 0o700);
    } catch (err) {
      deps.warn('Could not restrict the data directory to this account', {
        dir,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  const { directory, tree } = windowsHardeningCommands(dir);
  /** Runs `commands`; false when one failed under the escape hatch. */
  const runAll = (commands: string[][]): boolean => {
    for (const [file, ...args] of commands) {
      try {
        // The array shape keeps each command and its arguments together for
        // the test to assert on.
        deps.run(file as string, args);
      } catch (err) {
        const command = [file, ...args].join(' ');
        const cause = err instanceof Error ? err.message : String(err);
        if (deps.failOpen !== true) throw new DataDirHardeningError(dir, command, cause);
        deps.warn(
          'Could not take ownership of / restrict the data directory. It may be readable or ' +
            'writable by standard users. Continuing only because SYNCVAULT_TRUST_DATA_DIR=1.',
          { dir, command, error: cause },
        );
        return false;
      }
    }
    return true;
  };
  if (!runAll(directory)) return;
  // Fix run 5: the marker is judged only now — after the lock-down nobody
  // else can plant, hard-link or rename an entry in the directory.
  const walkTree = !(deps.treeHardened?.(dir) ?? false) && (deps.hasChildren?.(dir) ?? true);
  if (!walkTree) return;
  if (runAll(tree)) deps.markTreeHardened?.(dir);
}

export { protectedDirectoryAclScript } from './windows-acl.js';

// ── Port conflict ──────────────────────────────────────────

/** Thrown when SERVICE_PORT is already taken. Code: `SERVICE_PORT_IN_USE`. */
export class PortInUseError extends SyncVaultError {
  constructor(port: number, dataDir: string) {
    super(portConflictMessage(port, dataDir), 'SERVICE_PORT_IN_USE', { port, dataDir });
    this.name = 'PortInUseError';
  }
}

/**
 * Is this a "port already taken" failure?
 *
 * Checked by `code` first and by message second: Fastify wraps listen errors
 * and the wrapper is not guaranteed to carry the errno through.
 */
export function isAddressInUse(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;
  if ('code' in err && (err as NodeJS.ErrnoException).code === 'EADDRINUSE') return true;
  return err instanceof Error && err.message.includes('EADDRINUSE');
}

/**
 * What the operator is told when the port is taken.
 *
 * Deliberately NOT the fallback Electron uses. `electron-main.ts` catches
 * EADDRINUSE, probes /health and adopts the already-running service, which is
 * right: the service is the authority on that machine. The reverse is not.
 * A service that adopted the desktop app's embedded server would run the
 * background engine against the app's per-user database instead of the one in
 * `dataDir` - a different set of jobs, with no message anywhere. A backup
 * engine silently running the wrong job set is exactly the failure this
 * project ranks below a loud error.
 *
 * ASCII only: this is read from the winsw log and the SCM console, in the
 * machine's OEM codepage.
 */
export function portConflictMessage(port: number, dataDir: string): string {
  return (
    `Refusing to start: port ${port} is already in use. That is almost always the SyncVault ` +
    'desktop app, which runs its own copy of this server, or a second copy of this service. ' +
    'The service did not fall back to the instance that holds the port: that instance serves ' +
    `a different database, so the jobs it would run are not the ones configured in "${dataDir}", ` +
    'and running the wrong backups while reporting success is worse than not starting. ' +
    'Close the SyncVault desktop app (or stop the other service) and start this service again.'
  );
}

// ── Main ─────────────────────────────────────────────────────────────────

export async function main(): Promise<void> {
  // Review 2026-11-12 #56: wired FIRST. A `net stop` (IPC 'shutdown') or a
  // wrapper that dies while the data dir is hardened, the database opened or
  // the port awaited used to be dropped — and a child whose wrapper was
  // already gone then bound 7432 as an orphan nothing could stop.
  const stopLatch = createStopLatch();
  installShutdownHandlers(process, (reason) => stopLatch.request(reason));
  const dataDir = resolveDataDir();
  const dbPath = path.join(dataDir, 'syncvault.db');
  const logDir = path.join(dataDir, 'logs');
  const undoDir = path.join(dataDir, 'undo-trash'); // a DATA_DIR_CONTENT_TREES entry

  // S4: BEFORE anything is created, opened or written. If the directory is
  // already there and this service cannot prove it is its own, it is not
  // adopted — and no log file is written into it either.
  const trustDeps = dataDirTrustDeps();
  assertTrustedDataDir(dataDir, dbPath, trustDeps);
  const atTrustCheck = startupPlantSnapshot(dbPath, existsSync);
  const isWindows = process.platform === 'win32';
  const trustEscape = process.env['SYNCVAULT_TRUST_DATA_DIR'] === '1';

  // As LocalSystem (installs from before the virtual account, or a service
  // not yet reconfigured) the service hardens its own directory. As
  // NT SERVICE\syncvault.exe it cannot, and only verifies what the elevated
  // install prepared. An unreadable identity counts as unprivileged.
  const hardeningWarnings: Array<[string, Record<string, unknown>]> = [];
  // #94: a third kind — an account an administrator chose (a domain account
  // for NAS access) runs like the virtual account: it verifies, and its own
  // SID may hold an entry in the prepared directory.
  const processSid = isWindows ? readProcessSid() : null;
  const identity = isWindows ? classifyProcessIdentity(processSid) : 'localsystem';
  const runsAsSystem = identity === 'localsystem';
  if (isWindows && !trustEscape && !runsAsSystem) {
    const accountSid = identity === 'other' && processSid !== null ? processSid : undefined;
    for (const warning of verifyPreparedDataDir(
      dataDir,
      { exists: existsSync, readAclReport },
      accountSid,
    )) {
      hardeningWarnings.push([warning, { dataDir }]);
    }
    assertNoLinksInDataDir(dataDir);
  } else {
    // #62: before the first privileged write (the mkdir below included).
    if (isWindows) {
      assertDataDirAncestorsSafe(dataDir, process.env, {
        policyAllows: () => true,
        lstat: (p) => {
          try {
            return lstatSync(p);
          } catch {
            return null;
          }
        },
        realpath: (p) => {
          try {
            return realpathSync.native(p);
          } catch {
            return null;
          }
        },
        securityOf: readAclReport,
        securityFailure: (p) => aclReadFailures.get(p) ?? null,
      });
    }
    // Ensure the data dir exists before Fastify tries to open the DB.
    mkdirSync(dataDir, { recursive: true });

    if (isWindows) {
      // Again, now that it exists: `mkdirSync` happily accepts a directory a
      // standard user raced in after the first check. And never let the
      // privileged icacls calls below act through a link.
      assertTrustedDataDir(dataDir, dbPath, trustDeps);
      assertDataDirIsNotALink(dataDir);
    }

    // L2: harden the directory BEFORE anything is created inside it. The logger
    // does not exist yet — warnings are held and written once it does.
    const treeMarker = path.join(dataDir, TREE_HARDENED_MARKER);
    secureDataDir(dataDir, {
      platform: process.platform,
      chmod: chmodSync,
      run: (file, args) => {
        execFileSync(file, args, { stdio: 'ignore', windowsHide: true, timeout: 120_000 });
      },
      hasChildren: (dir) => readdirSync(dir).length > 0,
      // Trusted only when the marker is ours: a marker planted while the fresh
      // directory still carried ProgramData's ACL would skip the walk that
      // re-owns and resets whatever was planted alongside it.
      // Fix run 5: a regular single-link file (a hard link to an admin-owned
      // file reads as admin-owned), and no top-level entry a user owns.
      // Skipping the walk on a later START is acceptable (unlike in
      // `service reconfigure`, which always walks): this marker is written
      // only right after a full walk succeeded, and from then on the tree is
      // locked to SYSTEM / Administrators — no user can add an entry anywhere
      // in it, so nothing deeper can have appeared that a walk would re-own.
      treeHardened: () =>
        treeMarkerTrusted(dataDir, TREE_HARDENED_MARKER, {
          lstat: (p) => {
            try {
              return lstatSync(p);
            } catch {
              return null;
            }
          },
          ownerSid: trustDeps.ownerSid,
          readdir: (d) => readdirSync(d),
        }),
      // Runs right after the walk, so nobody but the service can write here any
      // more — and still never through an existing entry: a link is refused, a
      // stale (untrusted) marker replaced, the new one created exclusively.
      markTreeHardened: () => {
        if (existsSync(treeMarker) || isDanglingLink(treeMarker)) {
          if (lstatSync(treeMarker).isSymbolicLink()) {
            throw new DataDirIsLinkError(dataDir, treeMarker);
          }
          unlinkSync(treeMarker);
        }
        writeFileSync(treeMarker, `${new Date().toISOString()}\n`, { flag: 'wx' });
      },
      failOpen: trustEscape,
      warn: (message, meta) => hardeningWarnings.push([message, meta]),
    });

    if (isWindows && !trustEscape) {
      // AFTER hardening: from here a standard user can no longer plant or swap
      // anything in the tree, so what these see is what the service will use.
      assertNoLinksInDataDir(dataDir);
      // A database (or restore journal) that was not there at the trust check
      // was planted while the directory was still open — never adopt it.
      assertNothingPlantedDuringStartup(dataDir, dbPath, atTrustCheck, existsSync);
    }
  }

  // Created by the service into the hardened directory, so they inherit its
  // DACL.
  mkdirSync(logDir, { recursive: true });
  mkdirSync(undoDir, { recursive: true });

  initFileLogger(logDir);
  const log = getFileLogger();
  for (const [message, meta] of hardeningWarnings) log.warn(message, meta);
  // Distinct from `server.ts`'s own start line: in service mode BOTH fire, and
  // two identical entries 70 ms apart made a real log ambiguous about which
  // component was starting.
  log.info('SyncVault Windows Service host starting', {
    platform: process.platform,
    dataDir,
    pid: process.pid,
  });

  // M1. This process is NOT Electron, so `process.resourcesPath` is
  // undefined and the bundled, digest-pinned 7-Zip is only reachable through
  // `SYNCVAULT_RESOURCES_DIR` or a `resources` directory next to
  // `process.execPath`. On Windows a missing bundled binary no longer falls
  // through to a `PATH` scan (that scan ran as LocalSystem — see
  // `findSevenZip`), so 7z backups simply fail until it is configured. Say so
  // at startup rather than letting an operator discover it at 03:00 from a
  // red nightly run.
  const bundledSevenZip = findBundledSevenZip();
  if (bundledSevenZip) {
    log.info('7-Zip: using the bundled binary', { path: bundledSevenZip });
  } else {
    const fallback = findSevenZip();
    log.warn('7-Zip: no bundled binary found for this process', {
      hint: 'set SYNCVAULT_RESOURCES_DIR to the directory holding 7za.exe, or SYNCVAULT_SEVENZIP_PATH to the binary itself',
      resolvedInstead: fallback ?? 'none — 7z backups will fail',
    });
  }

  // #56: once the database is open, a stop ends the start through the
  // listen's catch below, which closes it first.
  const startupStop = (): void => {
    const reason = stopLatch.requested();
    if (reason === null) return;
    log.info(`Received ${reason} while starting; not starting`);
    throw new StartupAbortedError(reason);
  };
  // #160: a marker left from a planned stop that never came must not make
  // the next real shutdown skip its jobs.
  consumePlannedStopMarker(dataDir);

  // A stop asked for while the data dir was being prepared: nothing is open yet.
  if (stopLatch.requested() !== null) {
    log.info(`Received ${stopLatch.requested()} while starting; not starting`);
    process.exit(0);
  }

  let app: Awaited<ReturnType<typeof createServer>>;
  try {
    app = await createServer({
      dbPath,
      mode: 'service',
      // 0.12.0 VM smoke: without it `/health` answered version "unknown".
      appVersion: SERVICE_VERSION,
      ...(isWindows ? { serviceAccount: identity } : {}),
      logger: { level: 'info' },
      logDir,
      undoDir,
      enableDocs: false,
    });
  } catch (err) {
    // Review 2026-11-12 #99 / #194: the database file is left as it was; say
    // what is wrong with it and what to do, instead of a bare SqliteError.
    if (err instanceof SyncVaultError && err.code === 'DB_CORRUPT') {
      log.error(
        'The SyncVault database is damaged; no sync runs. Restore a config backup as administrator with "syncvault restore <backup> --service" while the service is stopped.',
        { dbPath },
      );
    } else if (
      err instanceof SyncVaultError &&
      ['DB_UNAVAILABLE', 'DB_DISK_FULL', 'DB_READONLY', 'DB_IO'].includes(err.code)
    ) {
      // Review 2026-11-12 #30 / #170: not damage — locked, missing folder,
      // full disk or no write access. Do not restore a snapshot over it.
      log.error(
        'The SyncVault database could not be opened or written; the file is not damaged and was left as it was. Free space or check access to its folder, then start the service again.',
        { dbPath, code: err.code },
      );
    } else if (err instanceof SyncVaultError && err.code === 'DB_SCHEMA_TOO_NEW') {
      log.error(
        'The SyncVault database was written by a newer SyncVault; nothing was changed. Install the newer SyncVault again.',
        { dbPath, ...err.context },
      );
    }
    throw err;
  }

  // Bind to localhost only — the service exposes REST on SERVICE_PORT the same
  // way the embedded Electron server does. Which is exactly why the port can
  // already be taken: the desktop app binds it too. Say so, and stop; see
  // `portConflictMessage` for why adopting the other instance is not an
  // option here even though Electron adopting US is correct.
  try {
    // A predecessor still shutting down — or an orphan about to notice its
    // wrapper is gone (see installShutdownHandlers) — holds the port for a few
    // seconds. Failing at once used up node-windows' restarts.
    // #56: the database is open now — a stop still ends the start cleanly.
    startupStop();
    await listenWithRetry(
      () => app.listen({ port: SERVICE_PORT, host: SERVICE_HOST }).then(() => undefined),
      { shouldAbort: () => stopLatch.requested() !== null },
    );
    startupStop();
  } catch (err) {
    if (err instanceof StartupAbortedError) {
      await app.close().catch(() => undefined);
      process.exit(0);
    }
    if (!isAddressInUse(err)) throw err;
    const conflict = new PortInUseError(SERVICE_PORT, dataDir);
    log.error(conflict.message, { port: SERVICE_PORT, dataDir });
    // Release the DB handle and the WAL before exiting, so the instance the
    // operator is about to start does not inherit a stale lock.
    await app.close().catch(() => undefined);
    throw conflict;
  }
  app.syncEngine.start();

  log.info(`SyncVault service ready on ${SERVICE_BASE_URL}`);

  // ── Graceful shutdown ──────────────────────────────────────────────────
  // `net stop SyncVault` reaches node-windows's wrapper, which forwards it to
  // this process as the IPC message 'shutdown' (see installShutdownHandlers).
  // systemd sends SIGTERM with a 90s default timeout before SIGKILL.
  //
  // The shutdown flow mirrors STABILITY-H2 in Electron:
  //   1. Run SystemShutdown jobs (13s deadline)
  //   2. Stop sync engine (aborts running jobs via H1 AbortSignal)
  //   3. Drain: wait for the aborted runs to let go (5s, 2s as an orphan; #18)
  //   4. Await Fastify close (2s deadline) — closes the database
  //   5. process.exit(0)
  let shuttingDown = false;
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`Received ${signal}, starting graceful shutdown`);

    // An orphan (its wrapper is gone) must free the port quickly: the
    // replacement instance is already trying to bind it. SystemShutdown jobs
    // are for a machine shutdown, not for this — nor for a stop SyncVault
    // asked for itself (update, reconfigure, `service stop`; #160).
    if (shouldRunShutdownJobs(signal, dataDir)) {
      try {
        await app.syncEngine.runShutdownJobsWithDeadline(13_000);
      } catch (err) {
        log.warn('runShutdownJobsWithDeadline threw', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } else if (signal !== 'parent-lost') {
      log.info('Planned stop (update, reconfigure or service stop): SystemShutdown jobs skipped');
    }

    try {
      app.syncEngine.stop();
      // Review 2026-11-12 #18: a file already in flight still lands; its undo
      // or ledger row needs the database, which close() shuts. Bounded: an
      // orphan must free the port quickly, and 13 + 5 + 2 s stays inside the
      // 30 s stop timeout the service is registered with.
      const drained = await app.syncEngine.drain(signal === 'parent-lost' ? 2_000 : 5_000);
      if (!drained) log.warn('Shutdown: a run had not finished at the drain deadline');
    } catch {
      /* best-effort */
    }

    try {
      await Promise.race([app.close(), new Promise<void>((resolve) => setTimeout(resolve, 2_000))]);
    } catch {
      /* best-effort */
    }

    log.info('SyncVault service stopped cleanly');
    process.exit(0);
  }

  // #56: from here on a stop runs the full shutdown — at once, when one came
  // in between the last startup check and now.
  stopLatch.arm((signal) => void shutdown(signal));
}

/**
 * Whether a stop runs the SystemShutdown jobs (review 2026-11-12 #160): not
 * for an orphan, and not for a stop marked as planned (the marker is
 * consumed either way, so the next real shutdown runs them again).
 */
export function shouldRunShutdownJobs(signal: string, dataDir: string): boolean {
  const planned = consumePlannedStopMarker(dataDir);
  return signal !== 'parent-lost' && !planned;
}

/** A stop request ended the service start (review 2026-11-12 #56). */
export class StartupAbortedError extends Error {
  constructor(readonly reason: string) {
    super(`Service start aborted: ${reason}`);
    this.name = 'StartupAbortedError';
  }
}

/**
 * Holds a stop request until the service is ready to shut down properly
 * (review 2026-11-12 #56): before `arm`, the first request is remembered for
 * the start to check; `arm` hands a pending one over at once, and every later
 * request goes straight through.
 */
export function createStopLatch(): {
  request: (reason: string) => void;
  requested: () => string | null;
  arm: (handler: (reason: string) => void) => void;
} {
  let pending: string | null = null;
  let handler: ((reason: string) => void) | null = null;
  return {
    request: (reason): void => {
      if (handler !== null) handler(reason);
      else pending ??= reason;
    },
    requested: () => pending,
    arm: (h): void => {
      handler = h;
      if (pending !== null) h(pending);
    },
  };
}

/** The slice of `process` the shutdown wiring needs — injectable for tests. */
export interface ShutdownSignalSource {
  /** True when forked with an IPC channel (node-windows' wrapper.js). */
  connected?: boolean;
  /**
   * Present only on a process forked with an IPC channel — and still present
   * after that channel closed. Tells a fork whose parent already died apart
   * from a console run (review 2026-11-12 #56).
   */
  send?: (...args: never[]) => unknown;
  on(event: 'SIGTERM' | 'SIGINT' | 'SIGBREAK' | 'disconnect', listener: () => void): unknown;
  on(event: 'message', listener: (message: unknown) => void): unknown;
}

/**
 * Route every way the service can be told to stop into one `shutdown`.
 *
 * SVC-3 (review 2026-10-03): under node-windows the service is NOT signalled.
 * Its wrapper (`node-windows/lib/wrapper.js`) forks this script and, with
 * `stopparentfirst` (see `windowsServiceOptions`), stops it on `net stop` with
 * `child.send('shutdown')` — an IPC message. Only SIGTERM/SIGINT/SIGBREAK
 * were handled, so the message was ignored and the wrapper's exit took the
 * process down mid-copy: no SystemShutdown jobs, no engine stop, no clean
 * DB close. The signals stay for systemd and a console Ctrl+C.
 */
export function installShutdownHandlers(
  proc: ShutdownSignalSource,
  shutdown: (reason: string) => void,
): void {
  proc.on('SIGTERM', () => shutdown('SIGTERM'));
  proc.on('SIGINT', () => shutdown('SIGINT'));
  // Windows Service Control Manager sends SIGBREAK on Ctrl+Break / stop
  proc.on('SIGBREAK', () => shutdown('SIGBREAK'));
  proc.on('message', function onServiceIpcMessage(message: unknown) {
    if (message === 'shutdown') shutdown('ipc');
  });
  // Orphan guard (found in the Windows 11 VM): winsw killed wrapper.js, then
  // aborted its stop ("Access is denied" on a PID-reused csrss it took for a
  // child) before it reached this process. The orphan kept the port, and
  // every later start failed while /health still answered. The IPC channel
  // closes whenever the parent dies, however it dies.
  if (proc.connected === true) {
    proc.on('disconnect', () => shutdown('parent-lost'));
  } else if (typeof proc.send === 'function') {
    // #56: forked, but the channel is already closed — the wrapper died
    // before this ran. No 'disconnect' will ever come.
    queueMicrotask(() => shutdown('parent-lost'));
  }
}

/**
 * `listen`, retried while the port is taken (EADDRINUSE), for up to
 * `timeoutMs`. Any other error, and the last address-in-use error after the
 * timeout, is thrown unchanged.
 */
export async function listenWithRetry(
  listen: () => Promise<void>,
  options: {
    timeoutMs?: number;
    intervalMs?: number;
    sleep?: (ms: number) => Promise<void>;
    /** Review 2026-11-12 #56: a stop request ends the waiting. */
    shouldAbort?: () => boolean;
  } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const intervalMs = options.intervalMs ?? 1_000;
  const sleep =
    options.sleep ?? ((ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms)));
  for (let waited = 0; ; waited += intervalMs) {
    try {
      await listen();
      return;
    } catch (err) {
      if (!isAddressInUse(err) || waited >= timeoutMs) throw err;
    }
    if (options.shouldAbort?.() === true) throw new StartupAbortedError('stop requested');
    await sleep(intervalMs);
  }
}

// Only auto-run when invoked directly (not when imported by tests).
// `import.meta.url` is the module URL; `process.argv[1]` is the entry
// script. When node-windows (or `node service-main.js` directly) runs
// this file, the two match and we boot. When a test imports
// `{ main, resolveDataDir }`, they don't match and we stay quiet.
// TypeScript-friendly file URL compare:
const entryUrl = process.argv[1] ? new URL(`file://${path.resolve(process.argv[1])}`).href : '';
if (import.meta.url === entryUrl) {
  main().catch((err) => {
    console.error('SyncVault service failed to start:', err);
    process.exit(1);
  });
}

// Also exported for unit tests
export { resolveDataDir };
