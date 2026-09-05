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
import { chmodSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { findBundledSevenZip, findSevenZip } from '@syncvault/core';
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
    ['icacls', dir, '/setowner', SID_ADMINISTRATORS, '/T', '/C', '/Q'],
    // Then the DACL: drop every inherited ACE and grant exactly three.
    // `/inheritance:r` is the load-bearing switch — what is inherited from
    // `C:\ProgramData` is precisely the problem (see `secureDataDir`).
    [
      'icacls',
      dir,
      '/inheritance:r',
      '/grant:r',
      `${SID_LOCAL_SYSTEM}:(OI)(CI)F`,
      `${SID_ADMINISTRATORS}:(OI)(CI)F`,
      `${SID_USERS}:(OI)(CI)RX`,
      '/T',
      '/C',
      '/Q',
    ],
  ];
}

export interface SecureDataDirDeps {
  platform: NodeJS.Platform;
  chmod: (p: string, mode: number) => void;
  run: (file: string, args: string[]) => void;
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

  for (const [file, ...args] of windowsHardeningCommands(dir)) {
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

// ── Main ─────────────────────────────────────────────────────────────────

export async function main(): Promise<void> {
  const dataDir = resolveDataDir();
  const dbPath = path.join(dataDir, 'syncvault.db');
  const logDir = path.join(dataDir, 'logs');
  const undoDir = path.join(dataDir, 'undo-trash');

  // Ensure the data dir exists before Fastify tries to open the DB.
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  mkdirSync(undoDir, { recursive: true });

  initFileLogger(logDir);
  const log = getFileLogger();

  // L2: before anything writes into it. `/T` applies the change to the log
  // and undo-trash directories created just above as well.
  secureDataDir(dataDir, {
    platform: process.platform,
    chmod: chmodSync,
    run: (file, args) => {
      execFileSync(file, args, { stdio: 'ignore', windowsHide: true });
    },
    warn: (message, meta) => log.warn(message, meta),
  });
  log.info('SyncVault service starting', {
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
  // way the embedded Electron server does.
  await app.listen({ port: SERVICE_PORT, host: SERVICE_HOST });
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
