// ---------------------------------------------------------------------------
// SyncVault — service startup wiring (S3 / S4)
// ---------------------------------------------------------------------------
// `service-main.spec.ts` covers the data-directory helpers. This file covers
// their CALL SITE, which is the whole point:
//
//   S3. Deleting the `secureDataDir(...)` line from `main()` left all 511
//       service tests passing. The helper was tested; the wiring was not —
//       the same shape as S2 in the core package.
//   S4. `secureDataDir` takes ownership unconditionally and never looked at
//       who owned the directory BEFORE, so the attack it was written for
//       still worked on a FIRST start: plant `C:\ProgramData\SyncVault` and a
//       `syncvault.db` in it, and the SYSTEM service adopts an
//       attacker-authored database.
//
// `createServer` is mocked so `main()` reaches the end without opening a real
// database or binding a port; everything before it is the real code path.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const fake = vi.hoisted((): { listens: number; starts: number; serverOptions: unknown } => ({
  listens: 0,
  starts: 0,
  serverOptions: undefined,
}));

vi.mock('./server.js', () => ({
  createServer: async (options: unknown) => {
    fake.serverOptions = options;
    return {
      listen: async () => {
        fake.listens += 1;
      },
      close: async () => undefined,
      syncEngine: {
        start: () => {
          fake.starts += 1;
        },
        stop: () => undefined,
        runShutdownJobsWithDeadline: async () => undefined,
      },
    };
  },
}));

const { main } = await import('./service-main.js');
const { getFileLogger } = await import('./logger.js');
const { SERVICE_VERSION } = await import('./version.js');

const itPosix = process.platform !== 'win32' ? it : it.skip;

let tmp: string;
let dataDir: string;

/** Signal handlers `main()` registers, removed so they do not pile up. */
function dropSignalHandlers(): void {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGBREAK'] as const) {
    process.removeAllListeners(signal);
  }
  // Only OUR IPC listener: the test runner talks to this worker over the
  // same 'message' channel.
  for (const l of process.listeners('message')) {
    if (l.name === 'onServiceIpcMessage') process.off('message', l);
  }
}

beforeEach(() => {
  fake.listens = 0;
  fake.starts = 0;
  fake.serverOptions = undefined;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-startup-'));
  dataDir = path.join(tmp, 'data');
  process.env['SYNCVAULT_DATA_DIR'] = dataDir;
  delete process.env['SYNCVAULT_TRUST_DATA_DIR'];
});

afterEach(async () => {
  dropSignalHandlers();
  delete process.env['SYNCVAULT_DATA_DIR'];
  delete process.env['SYNCVAULT_TRUST_DATA_DIR'];
  // Winston's daily-rotate transports hold open streams under `tmp`; removing
  // the directory underneath them throws ENOENT out of a later flush.
  const log = getFileLogger();
  log.clear();
  await new Promise((resolve) => setTimeout(resolve, 20));
  fs.rmSync(tmp, { recursive: true, force: true });
});

// 0.12.0 VM smoke: `/health` answered `version: "unknown"` in service mode —
// main() passed no appVersion. The service package's own version (its
// package.json ships beside dist/ in app.asar, as for `syncvault --version`).
describe('main() tells the server its version', () => {
  itPosix('passes the service package version as appVersion', async () => {
    await main();
    expect(SERVICE_VERSION).toMatch(/^\d+\.\d+\.\d+/);
    // The release bumps every package.json together; /health must name the
    // version the app shows.
    const appPkg: unknown = JSON.parse(
      fs.readFileSync(new URL('../../app/package.json', import.meta.url), 'utf8'),
    );
    expect(appPkg).toMatchObject({ version: SERVICE_VERSION });
    expect(fake.serverOptions).toMatchObject({ mode: 'service', appVersion: SERVICE_VERSION });
  });
});

describe('main() hardens the data directory (S3)', () => {
  itPosix('restricts the data directory it is about to write into', async () => {
    // Start from a genuinely group/other-readable directory, so the assertion
    // below is about `secureDataDir` running and not about this host's umask.
    fs.mkdirSync(dataDir, { recursive: true });
    fs.chmodSync(dataDir, 0o755);
    expect(fs.statSync(dataDir).mode & 0o077).not.toBe(0);

    await main();

    // Removing the `secureDataDir(...)` call from `main()` leaves this at
    // 0755 — the whole S3 finding.
    expect(fs.statSync(dataDir).mode & 0o777).toBe(0o700);
    // …and the rest of the boot really did happen, so the assertion above is
    // not passing because startup died early.
    expect(fake.listens).toBe(1);
    expect(fake.starts).toBe(1);
  });
});

describe('main() refuses to adopt a foreign database (S4)', () => {
  itPosix('refuses when a database sits in a world-writable data directory', async () => {
    // The POSIX shape of the ProgramData attack: a directory anybody may
    // write into, already holding a database this service did not create.
    fs.mkdirSync(dataDir, { recursive: true });
    fs.chmodSync(dataDir, 0o777);
    fs.writeFileSync(path.join(dataDir, 'syncvault.db'), 'nicht unsere datenbank');

    await expect(main()).rejects.toMatchObject({ code: 'DATA_DIR_UNTRUSTED' });
    // Nothing was started, and nothing was written into the directory.
    expect(fake.listens).toBe(0);
    expect(fs.existsSync(path.join(dataDir, 'logs'))).toBe(false);
  });

  itPosix('starts normally when the same directory holds no database yet', async () => {
    // Scoped to ADOPTION: with nothing to adopt, `secureDataDir` locking the
    // directory down is the entire answer, and a first install must not trip.
    fs.mkdirSync(dataDir, { recursive: true });
    fs.chmodSync(dataDir, 0o777);

    await main();

    expect(fake.listens).toBe(1);
    expect(fs.statSync(dataDir).mode & 0o777).toBe(0o700);
  });

  itPosix('honours the SYNCVAULT_TRUST_DATA_DIR escape hatch', async () => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.chmodSync(dataDir, 0o777);
    fs.writeFileSync(path.join(dataDir, 'syncvault.db'), 'meine eigene datenbank');
    process.env['SYNCVAULT_TRUST_DATA_DIR'] = '1';

    await main();

    expect(fake.listens).toBe(1);
  });
});
