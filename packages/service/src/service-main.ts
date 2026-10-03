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

import path from 'node:path';
import os from 'node:os';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { findBundledSevenZip, findSevenZip, SyncVaultError } from '@syncvault/core';
import { createServer } from './server.js';
import { getFileLogger, initFileLogger } from './logger.js';
import { SERVICE_BASE_URL, SERVICE_HOST, SERVICE_PORT } from './constants.js';

// ── Paths ────────────────────────────────────────────────────────────────

/**
 * Resolve the service's persistent data directory.
 *
 * Windows: `%ProgramData%\SyncVault` — per-machine, survives user changes,
 *          doesn't require a logged-in user to exist.
 * Linux:   `$XDG_STATE_HOME/syncvault` or `~/.local/state/syncvault`.
 * macOS:   `~/Library/Application Support/SyncVault`.
 *
 * The service process writes the DB, logs, and undo-trash under here.
 * `SYNCVAULT_DATA_DIR` environment override takes precedence if set
 * (useful for testing + for users who want to relocate the data dir).
 */
function resolveDataDir(): string {
  const override = process.env['SYNCVAULT_DATA_DIR'];
  if (override) return path.resolve(override);

  if (process.platform === 'win32') {
    const programData = process.env['ProgramData'] ?? 'C:\\ProgramData';
    return path.join(programData, 'SyncVault');
  }

  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'SyncVault');
  }

  // POSIX / Linux
  const xdgState = process.env['XDG_STATE_HOME'];
  const base =
    xdgState && path.isAbsolute(xdgState) ? xdgState : path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'syncvault');
}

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
        `icacls "${dir}" /setowner Administrators /T), by deleting it if it is not yours, or ` +
        'by pointing SYNCVAULT_DATA_DIR somewhere you control. Set SYNCVAULT_TRUST_DATA_DIR=1 ' +
        'only if you are certain the directory and the database in it are yours.',
      'DATA_DIR_UNTRUSTED',
      { dir, owner },
    );
    this.name = 'UntrustedDataDirError';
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
export function assertNoLinksInDataDir(dir: string): void {
  const resolved = path.resolve(dir);
  const real = realpathSync.native(resolved);
  const same =
    process.platform === 'win32'
      ? real.toLowerCase() === resolved.toLowerCase()
      : real === resolved;
  if (lstatSync(resolved).isSymbolicLink() || !same) {
    throw new DataDirIsLinkError(dir, resolved);
  }
  const pending = [resolved];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      // Dirent reports junctions and symlinks alike as symbolic links, and
      // never follows them — so a linked directory is not walked into.
      if (entry.isSymbolicLink()) throw new DataDirIsLinkError(dir, full);
      if (entry.isDirectory()) pending.push(full);
    }
  }
}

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
  const literal = dir.replace(/'/g, "''");
  return [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `(Get-Acl -LiteralPath '${literal}').GetOwner([System.Security.Principal.SecurityIdentifier]).Value`,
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
      execFileSync('powershell.exe', ownerSidCommand(dir), {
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
 * SCOPED TO ADOPTION, so a first install cannot trip it. The check only runs
 * when the database ALREADY EXISTS: with no database there is nothing to
 * adopt, and hardening the directory — which happens either way — is the
 * whole answer.
 *
 * `SYNCVAULT_TRUST_DATA_DIR=1` is the escape hatch, for the developer running
 * `node service-main.js` unelevated on Windows (where `secureDataDir`'s
 * `icacls` cannot have succeeded, so the directory is owned by them) and for
 * anyone whose owner cannot be read.
 */
export function assertTrustedDataDir(dir: string, dbPath: string, deps: DataDirTrustDeps): void {
  if (deps.env['SYNCVAULT_TRUST_DATA_DIR'] === '1') return;
  // Nothing on disk yet, or nothing to adopt: `secureDataDir` owns the rest.
  if (!deps.exists(dir) || !deps.exists(dbPath)) return;

  if (deps.platform === 'win32') {
    const sid = deps.ownerSid(dir);
    // An unreadable owner is not a pass. The point of the check is that an
    // unproven database does not get adopted, and "we could not tell" is
    // unproven — the escape hatch above is the one-step way out.
    if (sid === null) throw new UntrustedDataDirError(dir, 'unreadable');
    if (!TRUSTED_OWNER_SIDS.has(sid)) throw new UntrustedDataDirError(dir, sid);
    return;
  }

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
 * Well-known SIDs, used instead of account names.
 *
 * `icacls` resolves names through the local language pack — `Users` is
 * `Benutzer` on a German install and `Utilisateurs` on a French one — so a
 * name-based ACE silently fails to apply on most of the world's machines.
 * SIDs are the same everywhere; `*` is how icacls is told the string is one.
 */
const SID_LOCAL_SYSTEM = '*S-1-5-18';
const SID_ADMINISTRATORS = '*S-1-5-32-544';
const SID_USERS = '*S-1-5-32-545';

/** The `icacls` invocations that lock down `dir`, in the order they must run. */
export function windowsHardeningCommands(dir: string): string[][] {
  return [
    // Ownership FIRST. An owner always holds WRITE_DAC implicitly, so a
    // directory a standard user created (and therefore owns) can have its
    // permissions rewritten by that user no matter what DACL we set below.
    // `/L` on every command: act on a symlink/junction ITSELF, never on its
    // target. On the very first start the freshly created directory briefly
    // inherits ProgramData's `Users:(CI)(AD)`, so a standard user can race a
    // junction into it; without `/L` the `/T` walks below would follow it and
    // re-own / reset ACLs anywhere on the volume, as SYSTEM.
    ['icacls', dir, '/setowner', SID_ADMINISTRATORS, '/T', '/C', '/L', '/Q'],
    // Then the DACL — on the DIRECTORY ONLY: drop every inherited ACE and
    // grant exactly three, inheritable. `/inheritance:r` is the load-bearing
    // switch — what is inherited from `C:\ProgramData` is precisely the
    // problem (see `secureDataDir`). NO `/T` here: run against a file, the
    // `(OI)(CI)` grant is invalid and fails under `/C` after
    // `/inheritance:r` already stripped the file's ACEs, leaving an EMPTY
    // DACL. That is how 0.10.0 locked its own SYSTEM service out of
    // syncvault.db on every start after the first (SQLITE_CANTOPEN).
    [
      'icacls',
      dir,
      '/inheritance:r',
      '/grant:r',
      `${SID_LOCAL_SYSTEM}:(OI)(CI)F`,
      `${SID_ADMINISTRATORS}:(OI)(CI)F`,
      `${SID_USERS}:(OI)(CI)RX`,
      '/C',
      '/L',
      '/Q',
    ],
    // Finally everything below inherits from the directory and nothing else:
    // `/reset` drops explicit ACEs a planter may have added and re-enables
    // inheritance. It also heals a tree 0.10.0 left with empty DACLs — the
    // owner (Administrators, set above; the SYSTEM token holds that group)
    // may always rewrite a DACL. icacls expands the `*` itself; there is no
    // shell. `secureDataDir` skips this command for an empty directory, where
    // the glob would match nothing and icacls would exit non-zero.
    ['icacls', `${dir}\\*`, '/reset', '/T', '/C', '/L', '/Q'],
  ];
}

export interface SecureDataDirDeps {
  platform: NodeJS.Platform;
  chmod: (p: string, mode: number) => void;
  run: (file: string, args: string[]) => void;
  /**
   * Whether `dir` has any entries. The final `icacls <dir>\\* /reset` exits
   * non-zero when the glob matches nothing, which would read as a failed
   * hardening on a first start. Defaults to "yes".
   */
  hasChildren?: (dir: string) => boolean;
  warn: (message: string, meta: Record<string, unknown>) => void;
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
 * A standard user can therefore create `C:\ProgramData\SyncVault` BEFORE the
 * service ever starts, become its CREATOR OWNER with full control, and plant
 * or later rewrite `syncvault.db`. A crafted row then reaches `fs.rm(...,
 * { recursive: true })` running as SYSTEM — and the workflows table in the
 * same file is worse still, since a `delete` step is arbitrary by design. The
 * database file is the trust boundary for the whole service, so the directory
 * holding it has to be one too.
 *
 * The remedy is ownership plus an explicit DACL, both of which need
 * administrative rights — which the service has and a developer running
 * `node service-main.js` by hand does not. A failure is therefore LOUD but
 * not fatal: refusing to start would break every unprivileged invocation, and
 * a service that will not start is not more secure than one that warns.
 *
 * POSIX gets the equivalent: `0700`, so the data directory is not readable by
 * other local accounts.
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

  const commands = windowsHardeningCommands(dir);
  // The `/reset` walk is only for what already exists; anything created after
  // this call inherits the directory's DACL by itself.
  if (deps.hasChildren !== undefined && !deps.hasChildren(dir)) commands.pop();
  for (const [file, ...args] of commands) {
    try {
      // `file` is always 'icacls' — the array shape is what keeps the command
      // and its arguments together for the test to assert on.
      deps.run(file as string, args);
    } catch (err) {
      deps.warn(
        'Could not take ownership of / restrict the data directory. It may be writable by ' +
          'standard users, which would let them rewrite the SyncVault database this service ' +
          'runs as SYSTEM. Re-run the service install elevated, or set the permissions by hand.',
        {
          dir,
          command: [file, ...args].join(' '),
          error: err instanceof Error ? err.message : String(err),
        },
      );
      return;
    }
  }
}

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
  const dataDir = resolveDataDir();
  const dbPath = path.join(dataDir, 'syncvault.db');
  const logDir = path.join(dataDir, 'logs');
  const undoDir = path.join(dataDir, 'undo-trash');

  // S4: BEFORE anything is created, opened or written. If the directory is
  // already there and holds a database this service cannot prove is its own,
  // it is not adopted — and no log file is written into it either.
  assertTrustedDataDir(dataDir, dbPath, dataDirTrustDeps());

  // Ensure the data dir exists before Fastify tries to open the DB.
  mkdirSync(dataDir, { recursive: true });

  // L2: harden the directory BEFORE anything is created inside it, so nothing
  // the service writes is ever reachable through the ACL ProgramData lends a
  // fresh directory. The logger does not exist yet — warnings are held and
  // written once it does.
  const hardeningWarnings: Array<[string, Record<string, unknown>]> = [];
  secureDataDir(dataDir, {
    platform: process.platform,
    chmod: chmodSync,
    run: (file, args) => {
      execFileSync(file, args, { stdio: 'ignore', windowsHide: true });
    },
    hasChildren: (dir) => readdirSync(dir).length > 0,
    warn: (message, meta) => hardeningWarnings.push([message, meta]),
  });
  // AFTER hardening: from here a standard user can no longer plant or swap
  // anything in the tree. Windows only — POSIX hardening is a chmod on a
  // directory under the user's own state dir, and a symlinked home (Fedora
  // Atomic: /home -> /var/home) is normal there.
  if (process.platform === 'win32') assertNoLinksInDataDir(dataDir);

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

  const app = await createServer({
    dbPath,
    logger: { level: 'info' },
    logDir,
    undoDir,
    enableDocs: false,
  });

  // Bind to localhost only — the service exposes REST on SERVICE_PORT the same
  // way the embedded Electron server does. Which is exactly why the port can
  // already be taken: the desktop app binds it too. Say so, and stop; see
  // `portConflictMessage` for why adopting the other instance is not an
  // option here even though Electron adopting US is correct.
  try {
    await app.listen({ port: SERVICE_PORT, host: SERVICE_HOST });
  } catch (err) {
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
  // node-windows stops the service by sending SIGTERM. `net stop SyncVault`
  // on Windows translates to SCM_CONTROL_STOP which node-windows's wrapper
  // translates to process.exit() after giving us a brief grace window.
  // systemd sends SIGTERM with a 90s default timeout before SIGKILL.
  //
  // The shutdown flow mirrors STABILITY-H2 in Electron:
  //   1. Run SystemShutdown jobs (13s deadline)
  //   2. Stop sync engine (aborts running jobs via H1 AbortSignal)
  //   3. Await Fastify close (2s deadline)
  //   4. process.exit(0)
  let shuttingDown = false;
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`Received ${signal}, starting graceful shutdown`);

    try {
      await app.syncEngine.runShutdownJobsWithDeadline(13_000);
    } catch (err) {
      log.warn('runShutdownJobsWithDeadline threw', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    try {
      app.syncEngine.stop();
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

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  // Windows Service Control Manager sends SIGBREAK on Ctrl+Break / stop
  process.on('SIGBREAK', () => void shutdown('SIGBREAK'));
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
