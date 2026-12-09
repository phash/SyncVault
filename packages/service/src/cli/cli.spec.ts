// ---------------------------------------------------------------------------
// SyncVault — CLI Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  writeFileSync,
  readFileSync,
  unlinkSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  existsSync,
  symlinkSync,
  linkSync,
  lstatSync,
  renameSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cliPrompt,
  createProgram,
  installSteps,
  type MigrationResult,
  EXIT_RECONFIGURE_ACCOUNT_NOT_RESTORED,
  EXIT_RECONFIGURE_LEFT_STOPPED,
  EXIT_UNINSTALL_BACKUP_NOTHING,
  EXIT_INSTALL_INCOMPLETE,
  EXIT_INSTALL_NOT_RUNNING,
  resourcesDirVetDeps,
  foreignDbImport,
  pairingDirCleanup,
  revokeGrantsFs,
  serviceMainOverride,
  serviceTiming,
  windowsServiceOptions,
  dataDirAncestorRefusalText,
} from './cli.js';
import { challengeMac } from '../auth.js';
import { ConflictStrategy, createDatabase, JobRepository, JobType } from '@syncvault/core';
import type { DesktopConfig } from './desktop-migration.js';

// Review 2026-11-12 #61: the install specs point SYNCVAULT_SERVICE_MAIN at a
// tmp script with the platform stubbed to win32 — there is no icacls here to
// vet its folder, so they trust it. The refusal has its own test below.
serviceMainOverride.trust = () => true;
import { serviceSid } from '../windows-acl.js';

// Mock node:child_process for service start/stop tests.
//
// `vi.hoisted` is load-bearing: `vi.mock` is hoisted above every import, and
// `cli.ts` now imports `@syncvault/core` (for `findSevenZipInDir`, S5), whose
// barrel pulls in modules that import `node:child_process` at module scope
// (the 7-Zip helpers among them). The factory therefore runs during that
// import, and a plain
// `const` declared below it is still in its temporal dead zone.
const mockExecFileSync = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => ({
  // The REST of the module is passed through. Replacing the whole of
  // `node:child_process` with a single function breaks any transitive import
  // that needs another one of its exports — `sevenzip.ts` uses `execFile`.
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: mockExecFileSync,
}));

// Mock node-windows so `installWindowsService()` can be driven all the way
// to `new nw.Service(...)` on this (Linux) host — S5's re-review found that
// reverting `installWindowsService()` to the old inline literal (so
// `windowsServiceOptions(scriptPath)` is never called) left every service
// test green, because the two tests above only exercise the
// "node-windows isn't installed / not on Windows" early-return branch and
// never reach the actual registration call.
//
// `node-windows` IS a real dependency in this workspace (it is only
// Windows-only at RUNTIME, via `loadNodeWindows`'s own `process.platform`
// check — the package itself installs fine cross-platform), so this can
// mock the real module rather than a virtual one.
const nodeWindowsServiceCalls = vi.hoisted(() => [] as import('node-windows').ServiceOptions[]);
// Every `Service#directory(dir)` argument, in order. This is the ONLY place
// the asar redirect (defect 2) is observable from the outside: node-windows
// keeps `_directory` private and derives it from the script path unless
// something sets it.
const nodeWindowsDirectoryCalls = vi.hoisted(() => [] as Array<string | undefined>);
// Stands in for the package's CommonJS `module.exports` — the object
// `daemon.js` holds as `wincmd`, and the only writable handle on `elevate`.
const originalElevate = vi.hoisted(
  () =>
    function nodeWindowsUacElevate(): void {
      /* node-windows' fire-and-forget, UAC-shelling elevate; the CLI must replace it */
    },
);
const nodeWindowsCjs = vi.hoisted(() => ({ elevate: originalElevate }));
// What each successive `install()` emits, and every lifecycle call in order —
// SVC-12 drives the "already installed" refresh through these.
const nodeWindowsInstallEvents = vi.hoisted(() => [] as string[]);
const nodeWindowsLifecycle = vi.hoisted(() => [] as string[]);
// What each successive `uninstall()` emits ('none': nothing, the winsw-stderr
// path in node-windows' daemon.js).
const nodeWindowsUninstallEvents = vi.hoisted(() => [] as string[]);
// WP9: node-windows 1.0.0-beta.8's winsw.js console.logs `{ loc, xml, config }`
// while it builds the XML, i.e. during `install()` before it emits.
const nodeWindowsDebugLog = vi.hoisted(() => ({ on: false }));
// Review 2026-11-12 #63: in a re-registration (`install` answered
// 'alreadyinstalled'), the uninstall really removes the service from the SCM
// until the next install — unless a test keeps it `markedForDeletion`.
const scmRegistration = vi.hoisted(() => ({ removed: false, markedForDeletion: false }));
// Review 2026-11-12 #92 follow-up: the Linux specs' temp paths are not
// Windows paths, so the real grant vet refuses all of them as `not-absolute`.
// A test that needs a verdict for a cli.ts-level vet sets `vetHook.verdict`;
// otherwise the real function runs.
const vetHook = vi.hoisted(() => ({
  verdict: null as null | ((folder: string) => string | null),
}));
vi.mock('../service-account.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../service-account.js')>();
  return {
    ...actual,
    vetFolderForGrant: (folder: string, deps: Parameters<typeof actual.vetFolderForGrant>[1]) =>
      vetHook.verdict === null
        ? actual.vetFolderForGrant(folder, deps)
        : (vetHook.verdict(folder) as ReturnType<typeof actual.vetFolderForGrant>),
  };
});

vi.mock('node-windows', () => {
  class FakeService {
    private handlers = new Map<string, Array<(err?: unknown) => void>>();
    constructor(options: import('node-windows').ServiceOptions) {
      nodeWindowsServiceCalls.push(options);
    }
    on(event: string, listener: (err?: unknown) => void): void {
      const existing = this.handlers.get(event) ?? [];
      existing.push(listener);
      this.handlers.set(event, existing);
    }
    directory(dir?: string): string {
      nodeWindowsDirectoryCalls.push(dir);
      return `${dir ?? ''}/daemon`;
    }
    private reRegistering = false;
    install(): void {
      nodeWindowsLifecycle.push('install');
      if (nodeWindowsDebugLog.on) {
        console.log({ loc: 'winsw.js ~line 77', xml: [{ id: 'syncvault.exe' }], config: {} });
      }
      const event = nodeWindowsInstallEvents.shift() ?? 'install';
      if (event === 'alreadyinstalled') this.reRegistering = true;
      else scmRegistration.removed = false;
      for (const cb of this.handlers.get(event) ?? []) cb();
    }
    uninstall(): void {
      nodeWindowsLifecycle.push('uninstall');
      if (this.reRegistering && !scmRegistration.markedForDeletion) scmRegistration.removed = true;
      const event = nodeWindowsUninstallEvents.shift() ?? 'uninstall';
      for (const cb of this.handlers.get(event) ?? []) cb();
    }
    start(): void {
      nodeWindowsLifecycle.push('start');
    }
    stop(): void {
      /* no-op stub */
    }
  }
  return { Service: FakeService, EventLogger: class {}, default: nodeWindowsCjs };
});

// ---------------------------------------------------------------------------
// Mock fetch globally
// ---------------------------------------------------------------------------

const mockFetch = vi.fn();

vi.stubGlobal('fetch', mockFetch);

// Prevent process.exit from killing the test runner
const mockExit = vi.spyOn(process, 'exit').mockImplementation(() => {
  throw new Error('process.exit called');
});

// Capture console output
const consoleLogs: string[] = [];
const consoleErrors: string[] = [];

const originalLog = console.log;
const originalError = console.error;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function runCommand(args: string[]): Promise<void> {
  const program = createProgram();
  program.exitOverride();
  await program.parseAsync(['node', 'syncvault', ...args]);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CLI', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockExit.mockClear();
    scmRegistration.removed = false;
    scmRegistration.markedForDeletion = false;
    consoleLogs.length = 0;
    consoleErrors.length = 0;
    console.log = (...args: unknown[]) => consoleLogs.push(args.map(String).join(' '));
    console.error = (...args: unknown[]) => consoleErrors.push(args.map(String).join(' '));
  });

  afterEach(() => {
    console.log = originalLog;
    console.error = originalError;
  });

  // ── authentication (FUNC-S-01) ────────────────────────────────────

  describe('authentication', () => {
    afterEach(() => {
      delete process.env['SYNCVAULT_TOKEN'];
    });

    /** Answers /auth/challenge the way the real service does for `token`. */
    function serviceHolding(token: string, apiBody: unknown): void {
      mockFetch.mockImplementation((input: string) => {
        const url = new URL(input);
        if (url.pathname === '/auth/challenge') {
          const nonce = url.searchParams.get('nonce') ?? '';
          return Promise.resolve(jsonResponse(200, { mac: challengeMac(token, nonce) }));
        }
        return Promise.resolve(jsonResponse(200, apiBody));
      });
    }

    // SEC-10: runs FIRST — the identity check is memoised per process once it
    // has succeeded.
    it('refuses to send the token to a listener that cannot prove it holds it', async () => {
      process.env['SYNCVAULT_TOKEN'] = 'test-token-123';
      serviceHolding('a-different-token', { data: [] });

      await expect(runCommand(['list'])).rejects.toThrow('process.exit called');

      // Only the challenge went out — never a request carrying the token.
      for (const [, init] of mockFetch.mock.calls as Array<[string, RequestInit | undefined]>) {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        expect(headers['Authorization']).toBeUndefined();
      }
      expect(consoleErrors.join('\n')).toContain('could not prove');
    });

    it('fails closed when the challenge itself cannot be reached', async () => {
      process.env['SYNCVAULT_TOKEN'] = 'test-token-123';
      mockFetch.mockRejectedValue(new TypeError('fetch failed'));
      await expect(runCommand(['list'])).rejects.toThrow('process.exit called');
      expect(mockFetch.mock.calls.every(([u]) => String(u).includes('/auth/challenge'))).toBe(true);
    });

    it('sends the bearer token from SYNCVAULT_TOKEN on /api/* calls', async () => {
      process.env['SYNCVAULT_TOKEN'] = 'test-token-123';
      serviceHolding('test-token-123', { data: [] });

      await runCommand(['list']);

      const apiCall = (mockFetch.mock.calls as Array<[string, RequestInit]>).find(([u]) =>
        u.includes('/api/jobs'),
      );
      const headers = apiCall?.[1].headers as Record<string, string>;
      expect(headers['Authorization']).toBe('Bearer test-token-123');
    });
  });

  // ── list ─────────────────────────────────────────────────────────

  describe('list', () => {
    it('should display jobs in a table', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          data: [
            {
              id: 'abc12345-6789-0000-0000-000000000000',
              name: 'Daily Backup',
              type: 'backup',
              enabled: true,
              source: { type: 'local', path: 'C:\\Users\\data' },
              destination: { type: 'local', path: 'D:\\backup' },
              createdAt: Date.now(),
            },
          ],
        }),
      );

      await runCommand(['list']);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/jobs'),
        expect.anything(),
      );
      const output = consoleLogs.join('\n');
      expect(output).toContain('Daily Backup');
      expect(output).toContain('backup');
    });

    it('should show message when no jobs exist', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: [] }));

      await runCommand(['list']);

      const output = consoleLogs.join('\n');
      expect(output).toContain('No jobs configured');
    });

    it('should handle API errors', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(500, { error: 'Internal error' }));

      await expect(runCommand(['list'])).rejects.toThrow('process.exit');

      const output = consoleErrors.join('\n');
      expect(output).toContain('Internal error');
    });
  });

  // ── run ──────────────────────────────────────────────────────────

  describe('run', () => {
    // WP5b: `run` resolves its argument (id, unique prefix, exact name) first.
    it('should trigger a job and display run ID', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { data: [{ id: 'job-123', name: 'Nightly' }] }),
      );
      mockFetch.mockResolvedValueOnce(jsonResponse(202, { data: { runId: 'run-abc123' } }));

      await runCommand(['run', 'job-123']);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/jobs/job-123/run'),
        expect.objectContaining({ method: 'POST' }),
      );
      const output = consoleLogs.join('\n');
      expect(output).toContain('run-abc123');
    });

    it('should handle job not found', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: [] }));

      await expect(runCommand(['run', 'bad-id'])).rejects.toThrow('process.exit');

      const output = consoleErrors.join('\n');
      expect(output).toContain('no job with the name or id "bad-id"');
    });

    it('should print the refusal of the run itself', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: [{ id: 'job-123', name: 'A' }] }));
      mockFetch.mockResolvedValueOnce(jsonResponse(404, { error: 'Job not found' }));

      await expect(runCommand(['run', 'job-123'])).rejects.toThrow('process.exit');

      expect(consoleErrors.join('\n')).toContain('Job not found');
    });
  });

  // ── status ─────────────────────────────────────────────────────

  describe('status', () => {
    it('should display service status', async () => {
      // The REAL /health shape — no `{ data }` envelope (field feedback
      // 2026-12: the old envelope mock hid "No status data received.").
      mockFetch.mockImplementation((input: string) =>
        Promise.resolve(
          new URL(input).pathname === '/health'
            ? jsonResponse(200, { status: 'ok', version: '0.1.0', mode: 'service', uptime: 3661 })
            : jsonResponse(200, { data: [] }),
        ),
      );

      await runCommand(['status']);

      const output = consoleLogs.join('\n');
      expect(output).toContain('ok');
      expect(output).toContain('0.1.0');
      expect(output).toContain('1h 1m 1s');
    });
  });

  // ── logs ───────────────────────────────────────────────────────

  describe('logs', () => {
    it('should display logs from recent runs', async () => {
      // First call: GET /api/runs
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          data: [{ id: 'run-1', jobId: 'job-1', status: 'success', startedAt: Date.now() }],
        }),
      );

      // Second call: GET /api/runs/run-1
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          data: {
            id: 'run-1',
            jobId: 'job-1',
            status: 'success',
            logs: [
              {
                id: 'log-1',
                runId: 'run-1',
                level: 'info',
                message: 'Sync completed',
                filePath: null,
                timestamp: 1706000000000,
              },
            ],
          },
        }),
      );

      await runCommand(['logs']);

      const output = consoleLogs.join('\n');
      expect(output).toContain('Sync completed');
    });

    it('should show message when no runs exist', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: [] }));

      await runCommand(['logs']);

      const output = consoleLogs.join('\n');
      expect(output).toContain('No runs found');
    });

    it('should filter logs by job ID', async () => {
      // GET /api/jobs/:id/runs
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          data: [{ id: 'run-1', jobId: 'job-abc', status: 'success', startedAt: Date.now() }],
        }),
      );

      // GET /api/runs/run-1
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          data: {
            id: 'run-1',
            jobId: 'job-abc',
            status: 'success',
            logs: [
              {
                id: 'log-1',
                runId: 'run-1',
                level: 'error',
                message: 'File not found',
                filePath: '/tmp/missing.txt',
                timestamp: 1706000000000,
              },
            ],
          },
        }),
      );

      await runCommand(['logs', '--job', 'job-abc']);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/jobs/job-abc/runs'),
        expect.anything(),
      );
      const output = consoleLogs.join('\n');
      expect(output).toContain('File not found');
    });
  });

  // ── service ────────────────────────────────────────────────────

  describe('service', () => {
    it('should show running status when health check succeeds', async () => {
      // The REAL /health shape — no `{ data }` envelope. The old mock wrapped
      // it in one, which is exactly what hid the bug that made every real
      // `service status` say "not answering on its port" (VM run 2026-10-04).
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { status: 'ok', version: '0.10.1', mode: 'service', uptime: 100 }),
      );

      await runCommand(['service', 'status']);

      const output = consoleLogs.join('\n');
      expect(output).toContain('running');
    });

    it('should handle unknown action', async () => {
      await expect(runCommand(['service', 'restart'])).rejects.toThrow('process.exit');

      const output = consoleErrors.join('\n');
      expect(output).toContain('Unknown service action');
    });

    // v0.2.3: install / uninstall only work on Windows + when node-windows
    // is installed. On the Linux CI host both checks fail — we verify the
    // friendly error message path.
    it('service install on Linux shows platform-specific error', async () => {
      if (process.platform === 'win32') return; // skip on Windows
      await expect(runCommand(['service', 'install'])).rejects.toThrow('process.exit');
      const output = consoleErrors.join('\n');
      expect(output).toMatch(/only supported on Windows|node-windows is not installed/);
    });

    it('service uninstall on Linux shows platform-specific error', async () => {
      if (process.platform === 'win32') return;
      await expect(runCommand(['service', 'uninstall'])).rejects.toThrow('process.exit');
      const output = consoleErrors.join('\n');
      expect(output).toMatch(/only supported on Windows|node-windows/);
    });

    // S5: the helper (`windowsServiceOptions`) is well covered in
    // `windows-service-options.spec.ts` — its CALL SITE was not. Reverting
    // `installWindowsService()` to `new nw.Service({ name, description,
    // script })` (no `windowsServiceOptions(...)`, no `env`) left every
    // service test — this file included — green. This drives the REAL
    // `service install` command (through `createProgram()`, exactly how a
    // user invokes it) with `node-windows` mocked and `process.platform`
    // stubbed to `win32` so the real registration path is reached.
    describe('service install wiring (S5)', () => {
      const originalPlatform = process.platform;

      /**
       * PowerShell answers: the Get-Acl report `reconfigure` reads (the data
       * dir is owned by Administrators) and, for everything else, the SCM
       * state `readScmState` asks for.
       */
      /**
       * `scm` answers every Win32_Service State query (a function sees each
       * call, so a test can make the service stop after the switch); `account`
       * answers the StartName query (F5/F6). `onSc`/`onNet` may throw to make
       * a step fail.
       */
      function fakeWindowsTools(
        scm: string | (() => string),
        opts: {
          account?: string | (() => string);
          /** Owner SID of every Get-Acl target (default Administrators). */
          owner?: string;
          onSc?: (args: string[]) => void;
          onNet?: (args: string[]) => void;
          /** Sees every PowerShell call before it is answered; may throw. */
          onPowerShell?: (args: string[]) => void;
          /** Get-Acl report for one target; undefined = the default answer. */
          acl?: (target: string) => string | undefined;
          /** #93: the subfolder walk's answer for one folder (default: nothing found). */
          subfolders?: (target: string) => string;
        } = {},
      ) {
        let state = typeof scm === 'string' ? scm : '';
        return (
          file: string,
          args?: readonly string[],
          execOpts?: { env?: Record<string, string | undefined> },
        ): string | undefined => {
          const list = (args ?? []).map(String);
          if (/sc\.exe$/i.test(String(file))) opts.onSc?.(list);
          if (/net\.exe$/i.test(String(file))) {
            opts.onNet?.(list);
            // A plain state string behaves like a real service: net stop
            // stops it, net start starts it again.
            if (list[0] === 'stop' && state === 'Running') state = 'Stopped';
            if (list[0] === 'start' && state === 'Stopped') state = 'Running';
          }
          if (!String(file).toLowerCase().endsWith('powershell.exe')) return undefined;
          opts.onPowerShell?.(list);
          // `reconfigure` creates a missing data dir through PowerShell
          // ([IO.Directory]::CreateDirectory with its ACL).
          const dir = execOpts?.env?.['SV_DIR'];
          if (dir !== undefined && list.some((a) => a.includes('CreateDirectory'))) {
            mkdirSync(dir, { recursive: true });
            return '';
          }
          if (list.some((a) => a.includes('GetDirectories'))) {
            const target = execOpts?.env?.['SV_ACL_TARGET'] ?? '';
            return opts.subfolders?.(target) ?? 'DONE\r\n';
          }
          if (list.some((a) => a.includes('Get-Acl'))) {
            const target = execOpts?.env?.['SV_ACL_TARGET'];
            const custom = target === undefined ? undefined : opts.acl?.(target);
            if (custom !== undefined) return custom;
            return `OWNER ${opts.owner ?? 'S-1-5-32-544'}\r\nPROTECTED True\r\n`;
          }
          if (list.some((a) => a.includes('.StartName'))) {
            const account =
              typeof opts.account === 'function' ? opts.account() : (opts.account ?? 'LocalSystem');
            return `${account}\r\n`;
          }
          if (scmRegistration.removed) return '\r\n';
          return `${typeof scm === 'function' ? scm() : state}\r\n`;
        };
      }
      /** The service answers /health as itself (F1) — or, with `false`, not at all. */
      function healthAnswers(ok: boolean | (() => boolean)): void {
        mockFetch.mockImplementation((input: string) => {
          if (String(input).endsWith('/health')) {
            const up = typeof ok === 'function' ? ok() : ok;
            return up
              ? // A freshly started process: the real /health always sends uptime.
                Promise.resolve(jsonResponse(200, { status: 'ok', mode: 'service', uptime: 0 }))
              : Promise.reject(new TypeError('fetch failed'));
          }
          return Promise.reject(new TypeError('fetch failed'));
        });
      }
      const savedTiming = { ...serviceTiming };
      let tmp: string;
      let scriptPath: string;
      let resourcesDir: string;

      beforeEach(() => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        tmp = mkdtempSync(join(tmpdir(), 'sv-cli-svc-install-'));
        scriptPath = join(tmp, 'service-main.js');
        writeFileSync(scriptPath, '// entry point');
        resourcesDir = join(tmp, 'resources');
        // `BINARY_NAMES` in `sevenzip.ts` is fixed at module load time from
        // the REAL `process.platform` (this host is Linux), independent of
        // the stub above — so the fixture binary must match `7zz`, not
        // `7za.exe`, or `findSevenZipInDir` finds nothing and the whole
        // point of the test (a real `env` entry) never gets exercised.
        mkdirSync(resourcesDir);
        writeFileSync(join(resourcesDir, '7zz'), 'binary');
        process.env['SYNCVAULT_SERVICE_MAIN'] = scriptPath;
        process.env['SYNCVAULT_RESOURCES_DIR'] = resourcesDir;
        // `service install` now also runs `reconfigure`, which prepares the
        // data dir. Keep it in the tmp dir: with `process.platform` stubbed to
        // win32 the default `C:\ProgramData\SyncVault` is a RELATIVE name on
        // this Linux host and would be created inside the repository.
        process.env['SYNCVAULT_DATA_DIR'] = join(tmp, 'data');
        mockExecFileSync.mockImplementation(fakeWindowsTools('Running'));
        healthAnswers(true);
        Object.assign(serviceTiming, {
          startTimeoutMs: 0,
          healthTimeoutMs: 0,
          stabilityMs: 0,
          stopTimeoutMs: 0,
          intervalMs: 0,
        });
        nodeWindowsServiceCalls.length = 0;
        nodeWindowsDirectoryCalls.length = 0;
        nodeWindowsCjs.elevate = originalElevate;
        scmRegistration.removed = false;
        scmRegistration.markedForDeletion = false;
      });

      afterEach(() => {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
        delete process.env['SYNCVAULT_SERVICE_MAIN'];
        delete process.env['SYNCVAULT_RESOURCES_DIR'];
        delete process.env['SYNCVAULT_DATA_DIR'];
        Object.assign(serviceTiming, savedTiming);
        rmSync(tmp, { recursive: true, force: true });
      });

      // Owner decision 2026-10-03: the switch happens only when nothing would
      // break — a job on a folder the account cannot reach keeps the service
      // on LocalSystem (exit 3) instead of failing every night from then on.
      it('reconfigure refuses to switch while a job folder is not ready', async () => {
        const { default: Database } = await import('better-sqlite3');
        const dataDir = join(tmp, 'data');
        mkdirSync(dataDir, { recursive: true });
        const db = new Database(join(dataDir, 'syncvault.db'));
        db.exec(
          'CREATE TABLE jobs (source TEXT, destination TEXT); ' +
            'CREATE TABLE workflows (steps_json TEXT); ' +
            'CREATE TABLE settings (key TEXT, value TEXT);',
        );
        db.prepare('INSERT INTO jobs VALUES (?, ?)').run(
          JSON.stringify({ type: 'local', path: 'C:\\Users\\m\\Docs' }),
          JSON.stringify({ type: 'local', path: 'E:\\Backup' }),
        );
        db.close();
        mockExecFileSync.mockClear();

        await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit called');

        expect(mockExit).toHaveBeenCalledWith(3);
        const switched = mockExecFileSync.mock.calls.some(
          ([, args]) => Array.isArray(args) && args.includes('obj='),
        );
        expect(switched).toBe(false);
      });

      /** An empty service DB (no jobs) in the data dir. */
      async function emptyServiceDb(): Promise<string> {
        const { default: Database } = await import('better-sqlite3');
        const dataDir = join(tmp, 'data');
        mkdirSync(dataDir, { recursive: true });
        const db = new Database(join(dataDir, 'syncvault.db'));
        db.exec(
          'CREATE TABLE jobs (source TEXT, destination TEXT); ' +
            'CREATE TABLE workflows (steps_json TEXT); ' +
            'CREATE TABLE settings (key TEXT, value TEXT);',
        );
        db.close();
        return dataDir;
      }

      /**
       * A packaged layout: the entry point inside app.asar, so the daemon
       * folder (and its winsw XML) is `<tmp>/resources/daemon` — what makes
       * `pointWinswLogsAt` really run.
       */
      function packagedLayout(dataDir: string): { daemonDir: string; xmlPath: string } {
        process.env['SYNCVAULT_SERVICE_MAIN'] = join(
          tmp,
          'resources',
          'app.asar',
          'node_modules',
          '@syncvault',
          'service',
          'dist',
          'service-main.js',
        );
        const daemonDir = join(tmp, 'resources', 'daemon');
        mkdirSync(daemonDir, { recursive: true });
        const xmlPath = join(daemonDir, 'syncvault.xml');
        writeFileSync(
          xmlPath,
          '<service>\n  <id>syncvault.exe</id>\n' +
            `  <env name="SYNCVAULT_DATA_DIR" value="${dataDir}"/>\n</service>\n`,
        );
        writeFileSync(join(daemonDir, 'syncvault.exe'), 'winsw');
        return { daemonDir, xmlPath };
      }

      function execCalls(): Array<{ file: string; args: string[] }> {
        return mockExecFileSync.mock.calls.map(([file, args]) => ({
          file: String(file),
          args: Array.isArray(args) ? args.map(String) : [],
        }));
      }

      // Security review: only a process running as the service account could
      // swap the winsw log folder while the elevated CLI creates it. A re-run
      // of reconfigure on a service already running as that account must
      // stop it first. Packaged layout, so the log folder really is created.
      // Review 2026-11-12 #93: a granted job folder whose subfolder has its
      // own permissions (inheritance off, no entry for the account or its
      // groups) blocks the switch, named, unless --force.
      describe('subfolders with their own permissions (#93)', () => {
        const SID = serviceSid();
        const b64 = (p: string): string => Buffer.from(p, 'utf8').toString('base64');

        async function jobOn(folder: string): Promise<void> {
          const { default: Database } = await import('better-sqlite3');
          const dataDir = join(tmp, 'data');
          mkdirSync(dataDir, { recursive: true });
          const db = new Database(join(dataDir, 'syncvault.db'));
          db.exec(
            'CREATE TABLE jobs (source TEXT, destination TEXT); ' +
              'CREATE TABLE workflows (steps_json TEXT); ' +
              'CREATE TABLE settings (key TEXT, value TEXT);',
          );
          db.prepare('INSERT INTO jobs VALUES (?, ?)').run(
            JSON.stringify({ type: 'local', path: folder }),
            JSON.stringify({ type: 'local', path: folder }),
          );
          db.close();
        }

        function tools(walk: string): ReturnType<typeof fakeWindowsTools> {
          return fakeWindowsTools('Running', {
            acl: (target) =>
              target === 'D:\\praxisdaten'
                ? `OWNER S-1-5-32-544\r\nPROTECTED False\r\nACE ${SID} Allow 1245631 0 3\r\n`
                : undefined,
            subfolders: (target) => (target === 'D:\\praxisdaten' ? walk : 'DONE\r\n'),
          });
        }

        it('refuses with exit 4, names the subfolder and switches nothing', async () => {
          await jobOn('D:\\praxisdaten');
          mockExecFileSync.mockImplementation(
            tools(
              [
                `PROTECTED ${b64('D:\\praxisdaten\\Lohn')}`,
                'ACE S-1-5-18 Allow 2032127 0 3',
                'ACE S-1-5-32-544 Allow 2032127 0 3',
                'ACE S-1-5-21-1-2-3-1201 Allow 1245631 0 3',
                'DONE',
              ].join('\r\n'),
            ),
          );
          await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');
          expect(mockExit).toHaveBeenCalledWith(4);
          expect(consoleErrors.join('\n')).toContain('D:\\praxisdaten\\Lohn');
          // Follow-up of #93: "read access" is granted as RX — a Modify grant
          // would widen a deliberately restricted folder to write access.
          expect(consoleErrors.join('\n')).toContain(`*${SID}:(OI)(CI)RX" /L`);
          expect(consoleErrors.join('\n')).not.toContain(`*${SID}:(OI)(CI)M" /L`);
          const switched = mockExecFileSync.mock.calls.some(
            ([, args]) => Array.isArray(args) && args.includes('obj='),
          );
          expect(switched).toBe(false);
        });

        // Follow-up of #93: a walk that stopped at its limit or timed out
        // made a large practice tree (D:\\praxisdaten) impossible to harden —
        // only --force got past it, skipping every other check too. It warns
        // with the path now; a protected subfolder FOUND still blocks.
        it('a walk that could not finish warns with the path and still switches', async () => {
          await jobOn('D:\\praxisdaten');
          mockExecFileSync.mockImplementation(tools('INCOMPLETE\r\n'));
          await runCommand(['service', 'reconfigure']);
          expect(mockExit).not.toHaveBeenCalledWith(3);
          expect([...consoleLogs, ...consoleErrors].join('\n')).toMatch(
            /not all .*checked.*praxisdaten/,
          );
          const switched = mockExecFileSync.mock.calls.some(
            ([, args]) => Array.isArray(args) && args.includes('obj='),
          );
          expect(switched).toBe(true);
        });

        it('switches when every protected subfolder is readable for the account', async () => {
          await jobOn('D:\\praxisdaten');
          mockExecFileSync.mockImplementation(
            tools(
              [
                `PROTECTED ${b64('D:\\praxisdaten\\Team')}`,
                'ACE S-1-5-32-545 Allow 1179817 0 3',
                'DONE',
              ].join('\r\n'),
            ),
          );
          await runCommand(['service', 'reconfigure']);
          const switched = mockExecFileSync.mock.calls.some(
            ([, args]) => Array.isArray(args) && args.includes('obj='),
          );
          expect(switched).toBe(true);
        });
      });

      // WP10 10d: the field case — a hardened service writing to a NAS. A
      // job folder below a share registered WITH user and password needs no
      // NTFS grant and must not block the switch; it is not probed (the CLI
      // cannot read the service's DPAPI password). A UNC folder on no
      // registered share (or one without password) still blocks, with the
      // hint to register the share.
      describe('job folders on network shares (WP10 10d)', () => {
        const SID = serviceSid();

        async function nasJob(
          share: { root: string; withPassword: boolean; scope?: string | null } | null,
        ): Promise<void> {
          const { default: Database } = await import('better-sqlite3');
          const dataDir = join(tmp, 'data');
          mkdirSync(dataDir, { recursive: true });
          const db = new Database(join(dataDir, 'syncvault.db'));
          db.exec(
            'CREATE TABLE jobs (source TEXT, destination TEXT); ' +
              'CREATE TABLE workflows (steps_json TEXT); ' +
              'CREATE TABLE settings (key TEXT, value TEXT); ' +
              'CREATE TABLE network_shares (id TEXT, unc_root TEXT, unc_key TEXT, ' +
              'username TEXT, secret_blob TEXT, created_at INTEGER, updated_at INTEGER, ' +
              'secret_scope TEXT);',
          );
          db.prepare('INSERT INTO jobs VALUES (?, ?)').run(
            JSON.stringify({ type: 'local', path: 'D:\\praxisdaten' }),
            JSON.stringify({ type: 'local', path: '\\\\NAS\\backup\\praxis' }),
          );
          if (share !== null) {
            db.prepare('INSERT INTO network_shares VALUES (?, ?, ?, ?, ?, 1, 1, ?)').run(
              'sh1',
              share.root,
              share.root.toLowerCase(),
              'NAS\\backup',
              share.withPassword ? 'AQAAANCMnd8BFdERjHoAwE' : null,
              share.withPassword ? (share.scope === undefined ? SID : share.scope) : null,
            );
          }
          db.close();
        }

        function tools(): ReturnType<typeof fakeWindowsTools> {
          return fakeWindowsTools('Running', {
            acl: (target) =>
              target === 'D:\\praxisdaten'
                ? `OWNER S-1-5-32-544\r\nPROTECTED False\r\nACE ${SID} Allow 1245631 0 3\r\n`
                : undefined,
            subfolders: () => 'DONE\r\n',
          });
        }

        const askedShare = (): boolean =>
          mockExecFileSync.mock.calls.some(([, args, opts]) => {
            const env = (opts as { env?: Record<string, string> } | undefined)?.env ?? {};
            const values = [
              ...(Array.isArray(args) ? args.map(String) : []),
              ...Object.values(env),
            ];
            return values.some((v) => /^\\\\nas\\/i.test(v));
          });

        it('switches with a destination on a share registered with user and password', async () => {
          await nasJob({ root: '\\\\nas\\backup', withPassword: true });
          mockExecFileSync.mockImplementation(tools());
          await runCommand(['service', 'reconfigure']);
          expect(mockExit).not.toHaveBeenCalledWith(3);
          const switched = mockExecFileSync.mock.calls.some(
            ([, args]) => Array.isArray(args) && args.includes('obj='),
          );
          expect(switched).toBe(true);
          const out = [...consoleLogs, ...consoleErrors].join('\n');
          expect(out).toMatch(/NAS\\backup\\praxis/);
          expect(out).toMatch(/Verbindung testen|Test connection/);
          // Nothing granted on, or looked up below, the share.
          expect(askedShare()).toBe(false);
        });

        // Review A4 / D3+: a password protected under another account (here
        // LocalSystem's, or an unknown scope from before schema 19) cannot be
        // read by the virtual account. Named, but the switch goes on.
        it.each([
          ['LocalSystem', 'S-1-5-18'],
          ['an unknown account', null],
        ])('switches, naming a share whose password was protected by %s', async (_label, scope) => {
          await nasJob({ root: '\\\\nas\\backup', withPassword: true, scope });
          mockExecFileSync.mockImplementation(tools());
          await runCommand(['service', 'reconfigure']);
          expect(mockExit).not.toHaveBeenCalledWith(3);
          const switched = mockExecFileSync.mock.calls.some(
            ([, args]) => Array.isArray(args) && args.includes('obj='),
          );
          expect(switched).toBe(true);
          const out = [...consoleLogs, ...consoleErrors].join('\n');
          expect(out).toMatch(/enter the password again after the switch/);
          expect(out).toMatch(/NAS\\backup\\praxis/);
          expect(askedShare()).toBe(false);
        });

        it('refuses (exit 3) a share folder that is not registered, naming the fix', async () => {
          await nasJob(null);
          mockExecFileSync.mockImplementation(tools());
          await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');
          expect(mockExit).toHaveBeenCalledWith(3);
          expect(consoleErrors.join('\n')).toMatch(/register the share/i);
          expect(askedShare()).toBe(false);
        });

        it('refuses (exit 3) a share registered without password', async () => {
          await nasJob({ root: '\\\\nas\\backup', withPassword: false });
          mockExecFileSync.mockImplementation(tools());
          await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');
          expect(mockExit).toHaveBeenCalledWith(3);
        });
      });

      it('reconfigure stops a running service before it touches the log folder or the account', async () => {
        const dataDir = await emptyServiceDb();
        const { xmlPath } = packagedLayout(dataDir);
        const logs = join(dataDir, 'logs');
        // Observe the ORDER: was the logs folder there when net stop ran?
        let logsExistedAtStop: boolean | null = null;
        let running = true;
        mockExecFileSync.mockImplementation(
          fakeWindowsTools(() => (running ? 'Running' : 'Stopped'), {
            account: 'LocalSystem',
            onNet: (args) => {
              if (args[0] === 'stop') {
                logsExistedAtStop ??= existsSync(logs);
                running = false;
              }
              if (args[0] === 'start') running = true;
            },
          }),
        );
        mockExecFileSync.mockClear();

        await runCommand(['service', 'reconfigure']);

        expect(mockExit).not.toHaveBeenCalled();
        const calls = execCalls();
        const stop = calls.findIndex((c) => /net\.exe$/i.test(c.file) && c.args[0] === 'stop');
        const account = calls.findIndex((c) => c.args[0] === 'config' && c.args.includes('obj='));
        expect(account, 'no sc config obj= call').toBeGreaterThan(-1);
        expect(stop, 'no net stop call').toBeGreaterThan(-1);
        expect(stop).toBeLessThan(account);
        expect(logsExistedAtStop).toBe(false);
        expect(existsSync(join(logs, 'winsw'))).toBe(true);
        expect(readFileSync(xmlPath, 'utf8')).toContain(
          `<logpath>${join(logs, 'winsw')}</logpath>`,
        );
        expect(consoleLogs.join('\n')).toMatch(/Service account configured/);
      });

      // F5: `net stop` exits 2 for "not started" AND "could not stop" — a
      // service that is still running must abort the reconfigure untouched.
      it('reconfigure aborts, changing nothing, when the service does not stop', async () => {
        const dataDir = await emptyServiceDb();
        packagedLayout(dataDir);
        mockExecFileSync.mockImplementation(
          fakeWindowsTools(() => 'Running', { account: 'LocalSystem' }),
        );
        mockExecFileSync.mockClear();

        await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

        expect(mockExit).toHaveBeenCalledWith(1);
        expect(execCalls().some((c) => c.args.includes('obj='))).toBe(false);
        expect(existsSync(join(dataDir, 'logs'))).toBe(false);
        expect(consoleErrors.join('\n')).toMatch(/could not be stopped/);
        // Review 2026-11-12 #188: Phase 1 and 2 already ran — saying "nothing
        // was changed" contradicts the ✓ lines printed above it.
        expect(consoleErrors.join('\n')).not.toMatch(/Nothing was changed/);
        expect(consoleErrors.join('\n')).toMatch(/service account was NOT changed/);
        expect(consoleErrors.join('\n')).toMatch(/permissions .* were already applied/);
      });

      // F1: SCM "running" is only the winsw wrapper — the service has to
      // answer as itself, and keep doing so.
      // VM finding: an orphaned service-main from a half-finished winsw stop
      // kept answering /health as "the service" while every new start failed
      // on the taken port. Its old uptime must not count as a started service.
      it('reconfigure rolls back when only an older process answers on the port', async () => {
        const dataDir = await emptyServiceDb();
        packagedLayout(dataDir);
        let running = true;
        mockExecFileSync.mockImplementation(
          fakeWindowsTools(() => (running ? 'Running' : 'Stopped'), {
            account: 'LocalSystem',
            onNet: (args) => {
              running = args[0] === 'start';
            },
          }),
        );
        mockFetch.mockImplementation((input: string) =>
          String(input).endsWith('/health')
            ? Promise.resolve(jsonResponse(200, { status: 'ok', mode: 'service', uptime: 86_400 }))
            : Promise.reject(new TypeError('fetch failed')),
        );
        mockExecFileSync.mockClear();

        await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

        // #58: the rollback's own start is not confirmed either.
        expect(mockExit).toHaveBeenCalledWith(EXIT_RECONFIGURE_LEFT_STOPPED);
        expect(consoleLogs.join('\n')).not.toMatch(/Service account configured/);
      });

      it('reconfigure rolls back when the restarted service never answers', async () => {
        const dataDir = await emptyServiceDb();
        const { xmlPath } = packagedLayout(dataDir);
        const original = readFileSync(xmlPath, 'utf8');
        let running = true;
        let switched = false;
        mockExecFileSync.mockImplementation(
          fakeWindowsTools(() => (running ? 'Running' : 'Stopped'), {
            account: 'LocalSystem',
            onNet: (args) => {
              running = args[0] === 'start';
            },
            onSc: (args) => {
              if (args.includes('obj=')) switched = args.includes('NT SERVICE\\syncvault.exe');
            },
          }),
        );
        // Healthy only while NOT on the virtual account (e.g. logon right missing).
        healthAnswers(() => !switched);
        mockExecFileSync.mockClear();

        await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

        expect(mockExit).toHaveBeenCalledWith(1);
        expect(consoleLogs.join('\n')).not.toMatch(/Service account configured/);
        const accountCalls = execCalls().filter((c) => c.args.includes('obj='));
        expect(accountCalls.at(-1)?.args).toContain('LocalSystem');
        expect(readFileSync(xmlPath, 'utf8')).toBe(original);
        expect(consoleErrors.join('\n')).toMatch(/runs again as LocalSystem/);
      });

      // Review 2026-11-12 #160: a stop SyncVault asks for itself is marked as
      // planned BEFORE `net stop`, so the service skips its shutdown jobs.
      it('service stop marks the stop as planned before net stop (#160)', async () => {
        const dataDir = join(tmp, 'data');
        mkdirSync(dataDir, { recursive: true });
        const markerAtStop: boolean[] = [];
        mockExecFileSync.mockImplementation(
          fakeWindowsTools('Running', {
            onNet: (args) => {
              if (args[0] === 'stop') markerAtStop.push(existsSync(join(dataDir, 'planned-stop')));
            },
          }),
        );

        await runCommand(['service', 'stop']);

        expect(markerAtStop).toEqual([true]);
      });

      it('service planned-stop writes the marker for the installer (#160)', async () => {
        const dataDir = join(tmp, 'data');
        mkdirSync(dataDir, { recursive: true });

        await runCommand(['service', 'planned-stop']);

        expect(existsSync(join(dataDir, 'planned-stop'))).toBe(true);
      });

      // Review 2026-11-12 #64: the re-own + reset walks over the whole data
      // dir (undo trash included) ran on every "Jetzt härten", also after a
      // 'not ready' — minutes each on a large trash. A tree the service (or an
      // earlier reconfigure) already hardened carries an admin-owned marker.
      describe('tree walks only once (#64)', () => {
        const walks = (): number =>
          execCalls().filter((c) => /icacls/i.test(c.file) && c.args.includes('/T')).length;

        // Fix run 5 (security review): a marker cannot prove that no user-owned
        // entry sits DEEPER in the tree. Reconfigure is a rare elevated
        // one-time operation, so it walks every time, marker or not.
        it('walks both times, also under a trusted marker it wrote itself', async () => {
          const dataDir = await emptyServiceDb();
          packagedLayout(dataDir);
          mockExecFileSync.mockImplementation(
            fakeWindowsTools('Running', { account: 'LocalSystem' }),
          );
          mockExecFileSync.mockClear();
          await runCommand(['service', 'reconfigure']).catch(() => undefined);
          expect(walks()).toBe(2);
          expect(existsSync(join(dataDir, '.syncvault-acl-v3-virtual'))).toBe(true);

          mockExecFileSync.mockImplementation(
            fakeWindowsTools('Running', { account: 'LocalSystem' }),
          );
          mockExecFileSync.mockClear();
          await runCommand(['service', 'reconfigure']).catch(() => undefined);
          expect(walks()).toBe(2);
        });

        // Review of fix run 4: the LocalSystem service-main writes the v2
        // marker after ITS walk (0.10.1+). That walk hardened the tree for
        // SYSTEM / Administrators; it did not make the contents inherit the
        // grant for the virtual account. The first switch must still walk.
        it('walks on the first switch although service-main left its own marker', async () => {
          const dataDir = await emptyServiceDb();
          packagedLayout(dataDir);
          writeFileSync(join(dataDir, '.syncvault-acl-v2'), 'service-main');
          mockExecFileSync.mockImplementation(
            fakeWindowsTools('Running', { account: 'LocalSystem' }),
          );
          mockExecFileSync.mockClear();
          await runCommand(['service', 'reconfigure']).catch(() => undefined);
          expect(walks()).toBe(2);
        });

        // Fix run 5: a user who could write into the data dir before the
        // lock-down hard-links an admin-owned file there as the marker.
        it('walks when the marker is a hard link (its owner reads as Administrators)', async () => {
          const dataDir = await emptyServiceDb();
          packagedLayout(dataDir);
          const adminFile = join(tmp, 'admin-owned.txt');
          writeFileSync(adminFile, 'admin');
          linkSync(adminFile, join(dataDir, '.syncvault-acl-v3-virtual'));
          mockExecFileSync.mockImplementation(
            fakeWindowsTools('Running', { account: 'LocalSystem' }),
          );
          mockExecFileSync.mockClear();
          await runCommand(['service', 'reconfigure']).catch(() => undefined);
          expect(walks()).toBe(2);
          // Replaced by our own single-link marker; the other file untouched.
          expect(readFileSync(adminFile, 'utf8')).toBe('admin');
          expect(lstatSync(join(dataDir, '.syncvault-acl-v3-virtual')).nlink).toBe(1);
        });

        it('walks when a top-level entry of the data dir belongs to a standard user', async () => {
          const dataDir = await emptyServiceDb();
          packagedLayout(dataDir);
          writeFileSync(join(dataDir, '.syncvault-acl-v3-virtual'), 'ours');
          const planted = join(dataDir, 'planted.txt');
          writeFileSync(planted, 'x');
          mockExecFileSync.mockImplementation(
            fakeWindowsTools('Running', {
              account: 'LocalSystem',
              acl: (target) =>
                target === planted ? 'OWNER S-1-5-21-1-2-3-1001\r\nPROTECTED False\r\n' : undefined,
            }),
          );
          mockExecFileSync.mockClear();
          await runCommand(['service', 'reconfigure']).catch(() => undefined);
          expect(walks()).toBe(2);
        });

        it('walks again when the marker is owned by a standard user', async () => {
          const dataDir = await emptyServiceDb();
          packagedLayout(dataDir);
          const marker = join(dataDir, '.syncvault-acl-v3-virtual');
          writeFileSync(marker, 'planted');
          mockExecFileSync.mockImplementation(
            fakeWindowsTools('Running', {
              account: 'LocalSystem',
              acl: (target) =>
                target === marker ? 'OWNER S-1-5-21-1-2-3-1001\r\nPROTECTED False\r\n' : undefined,
            }),
          );
          mockExecFileSync.mockClear();
          await runCommand(['service', 'reconfigure']).catch(() => undefined);
          expect(walks()).toBe(2);
          // Replaced by our own, never written through the planted one.
          expect(readFileSync(marker, 'utf8')).not.toBe('planted');
        });
      });

      // Review 2026-11-12 #62 (owner decision R3 #62): an ancestor a standard
      // user can rename lets them aim the elevated Set-Acl / icacls /T at any
      // folder. Vetted before ANY privileged write — also the dir's creation.
      it('reconfigure refuses a data dir below a parent users may modify (#62)', async () => {
        const dataDir = await emptyServiceDb();
        packagedLayout(dataDir);
        mockExecFileSync.mockImplementation(
          fakeWindowsTools('Running', {
            account: 'LocalSystem',
            acl: (target) =>
              target === tmp
                ? 'OWNER S-1-5-32-544\r\nPROTECTED False\r\nACE S-1-5-11 Allow 197055 0 3\r\n'
                : undefined,
          }),
        );
        mockExecFileSync.mockClear();

        await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

        expect(mockExit).toHaveBeenCalledWith(1);
        expect(consoleErrors.join('\n')).toMatch(/standard user/);
        const privileged = execCalls().filter(
          (c) =>
            /icacls/i.test(c.file) ||
            /net\.exe$/i.test(c.file) ||
            c.args.some((a) => /Set-Acl|CreateDirectory/.test(a)),
        );
        expect(privileged).toEqual([]);
      });

      // Fix run 5: a missing ancestor is created by the elevated caller — or
      // first, as a junction, by any user who may create folders in the
      // nearest existing one.
      describe('missing and re-planted data-dir ancestors (fix run 5)', () => {
        const privilegedCalls = () =>
          execCalls().filter(
            (c) =>
              /icacls/i.test(c.file) ||
              /net\.exe$/i.test(c.file) ||
              c.args.some((a) => /Set-Acl|CreateDirectory/.test(a)),
          );

        it('refuses a missing ancestor below a folder users may create in, before any write', async () => {
          const dataDir = join(tmp, 'neu', 'data');
          process.env['SYNCVAULT_DATA_DIR'] = dataDir;
          packagedLayout(dataDir);
          mockExecFileSync.mockImplementation(
            fakeWindowsTools('Running', {
              account: 'LocalSystem',
              acl: (target) =>
                target === tmp
                  ? 'OWNER S-1-5-32-544\r\nPROTECTED False\r\nACE S-1-5-11 Allow 4 0 3\r\n'
                  : undefined,
            }),
          );
          mockExecFileSync.mockClear();

          await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(1);
          expect(privilegedCalls()).toEqual([]);
          expect(existsSync(join(tmp, 'neu'))).toBe(false);
        });

        it('creates a missing ancestor below a protected folder', async () => {
          const dataDir = join(tmp, 'neu', 'data');
          process.env['SYNCVAULT_DATA_DIR'] = dataDir;
          packagedLayout(dataDir);
          mockExecFileSync.mockImplementation(
            fakeWindowsTools('Running', { account: 'LocalSystem' }),
          );
          mockExecFileSync.mockClear();

          await runCommand(['service', 'reconfigure']).catch(() => undefined);

          expect(existsSync(dataDir)).toBe(true);
          expect(execCalls().some((c) => c.args.some((a) => /Set-Acl/.test(a)))).toBe(true);
        });

        it('refuses at the re-vet when an ancestor became a link after the creation', async () => {
          const { default: Database } = await import('better-sqlite3');
          const parent = join(tmp, 'a');
          const dataDir = join(parent, 'data');
          mkdirSync(dataDir, { recursive: true });
          new Database(join(dataDir, 'syncvault.db')).close();
          process.env['SYNCVAULT_DATA_DIR'] = dataDir;
          packagedLayout(dataDir);
          let swapped = false;
          mockExecFileSync.mockImplementation(
            fakeWindowsTools('Running', {
              account: 'LocalSystem',
              acl: (target) => {
                // The owner read of the data dir: after the vet and the
                // creation, before the first ACL write — swap the parent.
                if (target === dataDir && !swapped) {
                  swapped = true;
                  renameSync(parent, `${parent}-real`);
                  symlinkSync(`${parent}-real`, parent, 'dir');
                }
                return undefined;
              },
            }),
          );
          mockExecFileSync.mockClear();

          await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

          expect(swapped).toBe(true);
          expect(mockExit).toHaveBeenCalledWith(1);
          expect(execCalls().filter((c) => c.args.some((a) => /Set-Acl/.test(a)))).toEqual([]);
          expect(execCalls().filter((c) => /icacls/i.test(c.file))).toEqual([]);
        });
      });

      it('service install refuses a SYNCVAULT_DATA_DIR below an exposed parent (#62)', async () => {
        mockExecFileSync.mockImplementation(
          fakeWindowsTools('Running', {
            acl: (target) =>
              target === tmp ? 'OWNER S-1-5-21-1-2-3-1001\r\nPROTECTED False\r\n' : undefined,
          }),
        );
        await expect(runCommand(['service', 'install'])).rejects.toThrow('process.exit');
        expect(mockExit).toHaveBeenCalledWith(1);
        expect(nodeWindowsServiceCalls).toHaveLength(0);
      });

      // Review 2026-11-12 #57: like the real net.exe — `net start` on a
      // running service fails, and a new account applies only at a start.
      // The switched service's wrapper stays "Running" while service-main
      // crashes, so the rollback has to stop it before it starts it again.
      function realisticNet(opts: { stopWorks?: (n: number) => boolean } = {}) {
        let state = 'Running';
        let configured = 'LocalSystem';
        let runningAs = 'LocalSystem';
        let stops = 0;
        const tools = fakeWindowsTools(() => state, {
          account: () => configured,
          onSc: (args) => {
            const i = args.indexOf('obj=');
            if (i >= 0) configured = args[i + 1] ?? configured;
          },
          onNet: (args) => {
            if (args[0] === 'stop') {
              stops++;
              if (opts.stopWorks?.(stops) ?? true) state = 'Stopped';
            }
            if (args[0] === 'start') {
              if (state === 'Running') {
                throw Object.assign(new Error('The requested service has already been started.'), {
                  status: 2,
                });
              }
              state = 'Running';
              runningAs = configured;
            }
          },
        });
        healthAnswers(() => state === 'Running' && runningAs !== 'NT SERVICE\\syncvault.exe');
        return tools;
      }

      it('reconfigure stops a crash-looping switched service before rolling back (#57)', async () => {
        const dataDir = await emptyServiceDb();
        packagedLayout(dataDir);
        mockExecFileSync.mockImplementation(realisticNet());
        mockExecFileSync.mockClear();

        await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

        expect(mockExit).toHaveBeenCalledWith(1);
        const steps = execCalls()
          .filter((c) => /net\.exe$/i.test(c.file) || c.args.includes('obj='))
          .map((c) => (c.args.includes('obj=') ? `obj ${c.args.at(-1)}` : `net ${c.args[0]}`));
        // stop → switch → start (fails health) → stop → back → start
        expect(steps).toEqual([
          'net stop',
          'obj NT SERVICE\\syncvault.exe',
          'net start',
          'net stop',
          'obj LocalSystem',
          'net start',
        ]);
        expect(consoleErrors.join('\n')).toMatch(/runs again as LocalSystem/);
        expect(consoleErrors.join('\n')).not.toMatch(/STOPPED/);
      });

      it('reports a still-running service when the stop after a failed switch fails (#57)', async () => {
        const dataDir = await emptyServiceDb();
        packagedLayout(dataDir);
        mockExecFileSync.mockImplementation(realisticNet({ stopWorks: (n) => n === 1 }));

        await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

        // Review 2026-11-12 #58: it still runs as the new account — not "unchanged".
        expect(mockExit).toHaveBeenCalledWith(EXIT_RECONFIGURE_ACCOUNT_NOT_RESTORED);
        const errors = consoleErrors.join('\n');
        expect(errors).not.toMatch(/STOPPED/);
        expect(errors).toMatch(/still running/i);
        expect(errors).toMatch(/NT SERVICE\\syncvault\.exe/);
      });

      it('reconfigure treats a service that stops right after the switch as a failure', async () => {
        const dataDir = await emptyServiceDb();
        packagedLayout(dataDir);
        let reads = 0;
        let stopped = false;
        let restarted = false;
        mockExecFileSync.mockImplementation(
          fakeWindowsTools(
            () => {
              if (!stopped) return 'Running';
              if (!restarted) return 'Stopped';
              // Running once after the start, then the wrapper gives up.
              reads++;
              return reads <= 1 ? 'Running' : 'Stopped';
            },
            {
              account: 'LocalSystem',
              onNet: (args) => {
                if (args[0] === 'stop') stopped = true;
                if (args[0] === 'start') restarted = true;
              },
            },
          ),
        );
        mockExecFileSync.mockClear();

        await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

        // Review 2026-11-12 #58: left stopped — the app must not say "unchanged".
        expect(mockExit).toHaveBeenCalledWith(EXIT_RECONFIGURE_LEFT_STOPPED);
        expect(consoleLogs.join('\n')).not.toMatch(/Service account configured/);
        // The rollback could not bring it back either — and says so.
        expect(consoleErrors.join('\n')).toMatch(/STOPPED/);
      });

      // F5: a failing rollback is reported, not swallowed.
      it('reports a rollback whose sc config fails', async () => {
        const dataDir = await emptyServiceDb();
        packagedLayout(dataDir);
        let running = true;
        mockExecFileSync.mockImplementation(
          fakeWindowsTools(() => (running ? 'Running' : 'Stopped'), {
            account: 'LocalSystem',
            onNet: (args) => {
              running = args[0] === 'start';
            },
            onSc: (args) => {
              if (args.includes('LocalSystem')) throw new Error('Access is denied.');
            },
          }),
        );
        healthAnswers(false);
        mockExecFileSync.mockClear();

        await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

        // Review 2026-11-12 #58: the account could not be set back.
        expect(mockExit).toHaveBeenCalledWith(EXIT_RECONFIGURE_ACCOUNT_NOT_RESTORED);
        expect(consoleErrors.join('\n')).toMatch(
          /Rollback: could not set the service account back to LocalSystem/,
        );
        expect(consoleErrors.join('\n')).toMatch(/STOPPED/);
      });

      // F5/F6: the rollback goes back to what the service ran as — a virtual
      // service is never handed to LocalSystem.
      it('rolls a virtual service back to the virtual account, never to LocalSystem', async () => {
        const dataDir = await emptyServiceDb();
        packagedLayout(dataDir);
        let running = true;
        mockExecFileSync.mockImplementation(
          fakeWindowsTools(() => (running ? 'Running' : 'Stopped'), {
            account: 'NT SERVICE\\syncvault.exe',
            onNet: (args) => {
              running = args[0] === 'start';
            },
          }),
        );
        healthAnswers(false);
        mockExecFileSync.mockClear();

        await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

        // #58: the rollback's own start is not confirmed either.
        expect(mockExit).toHaveBeenCalledWith(EXIT_RECONFIGURE_LEFT_STOPPED);
        const toLocalSystem = execCalls().some(
          (c) => c.args.includes('obj=') && c.args.includes('LocalSystem'),
        );
        expect(toLocalSystem).toBe(false);
      });

      // F11: an admin prompt with SYNCVAULT_DATA_DIR would prepare one
      // directory and switch a service that runs on another.
      it('reconfigure refuses when this prompt names another data dir than the service uses', async () => {
        await emptyServiceDb();
        packagedLayout(join(tmp, 'somewhere-else'));
        mockExecFileSync.mockClear();

        await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

        expect(mockExit).toHaveBeenCalledWith(1);
        expect(consoleErrors.join('\n')).toMatch(/not the one the installed service uses/);
        expect(execCalls().some((c) => c.args.includes('obj='))).toBe(false);
      });

      // Review 2026-11-12 #187: an unreadable account is not LocalSystem. A
      // rollback to "the previous state" would otherwise hand a virtual
      // service to LocalSystem.
      function startNameCalls(): Array<{ timeout?: number }> {
        return mockExecFileSync.mock.calls
          .filter(
            ([, args]) => Array.isArray(args) && args.some((a) => String(a).includes('.StartName')),
          )
          .map(([, , o]) => (o ?? {}) as { timeout?: number });
      }

      it('reconfigure refuses, changing nothing, when the current account cannot be read', async () => {
        await emptyServiceDb();
        rmSync(join(tmp, 'data'), { recursive: true, force: true });
        mockExecFileSync.mockImplementation(
          fakeWindowsTools('Running', {
            account: () => {
              throw new Error('ETIMEDOUT');
            },
          }),
        );
        mockExecFileSync.mockClear();

        await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

        expect(mockExit).toHaveBeenCalledWith(1);
        expect(consoleErrors.join('\n')).toMatch(/Could not read the current service account/);
        const calls = execCalls();
        expect(calls.some((c) => c.args[0] === 'config')).toBe(false);
        expect(calls.some((c) => /net\.exe$/i.test(c.file))).toBe(false);
        expect(calls.some((c) => c.args.some((a) => a.includes('CreateDirectory')))).toBe(false);
        expect(existsSync(join(tmp, 'data'))).toBe(false);
        // One retry, 90 s each (the VM smoke gave up after 2 × 30 s on a loaded host).
        expect(startNameCalls()).toHaveLength(2);
        expect(startNameCalls().every((o) => o.timeout === 90_000)).toBe(true);
      });

      it('reconfigure reads the account again once when the first read fails', async () => {
        const dataDir = await emptyServiceDb();
        packagedLayout(dataDir);
        let reads = 0;
        let running = true;
        mockExecFileSync.mockImplementation(
          fakeWindowsTools(() => (running ? 'Running' : 'Stopped'), {
            account: () => {
              reads++;
              if (reads === 1) throw new Error('ETIMEDOUT');
              return 'NT SERVICE\\syncvault.exe';
            },
            onNet: (args) => {
              running = args[0] === 'start';
            },
          }),
        );
        healthAnswers(false);
        mockExecFileSync.mockClear();

        await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

        const toLocalSystem = execCalls().some(
          (c) => c.args.includes('obj=') && c.args.includes('LocalSystem'),
        );
        expect(toLocalSystem).toBe(false);
      });

      it('install refuses before re-registering when the existing account cannot be read', async () => {
        await emptyServiceDb();
        mockExecFileSync.mockImplementation(
          fakeWindowsTools('Running', {
            account: () => {
              throw new Error('ETIMEDOUT');
            },
          }),
        );
        nodeWindowsLifecycle.length = 0;
        nodeWindowsInstallEvents.length = 0;
        nodeWindowsInstallEvents.push('alreadyinstalled', 'install');

        await expect(runCommand(['service', 'install'])).rejects.toThrow('process.exit');

        expect(mockExit).toHaveBeenCalledWith(1);
        expect(nodeWindowsLifecycle).toEqual([]);
        expect(consoleErrors.join('\n')).toMatch(/Could not read the current service account/);
        nodeWindowsInstallEvents.length = 0;
      });

      /**
       * A service that really starts and stops: `net start`/`net stop` and
       * node-windows' `svc.start()` move the state. `healthy()` decides
       * whether the started service answers on its port.
       */
      function liveService(opts: {
        account: string;
        healthy: (onVirtual: boolean) => boolean;
        onPowerShell?: (args: string[]) => void;
        onSc?: (args: string[]) => void;
      }): { restore: () => void; netStarts: () => number } {
        let running = false;
        let onVirtual = false;
        let netStarts = 0;
        mockExecFileSync.mockImplementation(
          fakeWindowsTools(() => (running ? 'Running' : 'Stopped'), {
            account: opts.account,
            onNet: (args) => {
              if (args[0] === 'start') {
                netStarts++;
                running = true;
              }
              if (args[0] === 'stop') running = false;
            },
            onSc: (args) => {
              opts.onSc?.(args);
              if (args.includes('obj=')) onVirtual = args.includes('NT SERVICE\\syncvault.exe');
            },
            ...(opts.onPowerShell === undefined ? {} : { onPowerShell: opts.onPowerShell }),
          }),
        );
        healthAnswers(() => running && opts.healthy(onVirtual));
        const origPush = nodeWindowsLifecycle.push.bind(nodeWindowsLifecycle);
        nodeWindowsLifecycle.length = 0;
        nodeWindowsLifecycle.push = (...items: string[]): number => {
          if (items.includes('start')) running = true;
          // A (re-)registration leaves the service stopped.
          if (items.includes('uninstall')) running = false;
          return origPush(...items);
        };
        return {
          restore: () => Reflect.deleteProperty(nodeWindowsLifecycle, 'push'),
          netStarts: () => netStarts,
        };
      }

      // Review 2026-11-12 #63: with services.msc open, DeleteService only
      // MARKS the old registration; the re-install then failed (1072), was
      // reported as "Service installed.", and the service vanished once the
      // console closed.
      it('install refuses to re-register while the old service is only marked for deletion', async () => {
        await emptyServiceDb();
        mockExecFileSync.mockImplementation(
          fakeWindowsTools('Stopped', { account: 'LocalSystem' }),
        );
        nodeWindowsLifecycle.length = 0;
        nodeWindowsInstallEvents.length = 0;
        nodeWindowsInstallEvents.push('alreadyinstalled', 'install');
        scmRegistration.markedForDeletion = true;

        await expect(runCommand(['service', 'install'])).rejects.toThrow('process.exit');

        expect(mockExit).toHaveBeenCalledWith(1);
        expect(nodeWindowsLifecycle).toEqual(['install', 'uninstall']);
        const errors = consoleErrors.join('\n');
        expect(errors).toMatch(/marked for deletion/);
        expect(errors).toMatch(/services\.msc/);
        expect(consoleLogs.join('\n')).not.toMatch(/Service installed\./);
        nodeWindowsInstallEvents.length = 0;
      });

      function lastAccountCall(): string[] | undefined {
        return execCalls()
          .filter((c) => c.args.includes('obj='))
          .at(-1)?.args;
      }

      // Review 2026-11-12 #5: `service install` over a working LocalSystem
      // service switched it and only then tried a start — with no rollback,
      // so a refused "Log on as a service" right left it stopped for good.
      it('install over a LocalSystem service rolls back to LocalSystem when the virtual account cannot start', async () => {
        await emptyServiceDb();
        const svc = liveService({ account: 'LocalSystem', healthy: (onVirtual) => !onVirtual });
        nodeWindowsInstallEvents.length = 0;
        nodeWindowsInstallEvents.push('alreadyinstalled', 'install');
        mockExecFileSync.mockClear();
        try {
          await runCommand(['service', 'install']);
        } finally {
          svc.restore();
        }

        expect(mockExit).not.toHaveBeenCalled();
        expect(lastAccountCall()).toContain('LocalSystem');
        expect(consoleErrors.join('\n')).not.toMatch(/did not start as NT SERVICE/);
        expect(consoleErrors.join('\n')).toMatch(/as LocalSystem for now/);
        expect(consoleLogs.join('\n')).toMatch(/Service is running/);
      });

      // WP9 (field report): `service install` printed node-windows' debug
      // object. Muted around the node-windows call; everything else, and
      // console.log itself afterwards, untouched.
      it('prints no node-windows debug object during install', async () => {
        await emptyServiceDb();
        const svc = liveService({ account: 'LocalSystem', healthy: () => true });
        nodeWindowsInstallEvents.length = 0;
        nodeWindowsInstallEvents.push('alreadyinstalled', 'install');
        nodeWindowsDebugLog.on = true;
        const stub = console.log;
        try {
          await runCommand(['service', 'install']);
        } finally {
          nodeWindowsDebugLog.on = false;
          svc.restore();
        }

        expect(mockExit).not.toHaveBeenCalled();
        expect(nodeWindowsLifecycle.filter((c) => c === 'install').length).toBeGreaterThan(1);
        expect(consoleLogs.join('\n')).not.toMatch(/\[object Object\]|winsw\.js|loc:/);
        expect(consoleLogs.join('\n')).toMatch(/Service is running/);
        expect(console.log).toBe(stub);
      });

      it('install over a LocalSystem service confirms the virtual account once and keeps it', async () => {
        await emptyServiceDb();
        const svc = liveService({ account: 'LocalSystem', healthy: () => true });
        nodeWindowsInstallEvents.length = 0;
        nodeWindowsInstallEvents.push('alreadyinstalled', 'install');
        mockExecFileSync.mockClear();
        try {
          await runCommand(['service', 'install']);
        } finally {
          svc.restore();
        }

        expect(mockExit).not.toHaveBeenCalled();
        expect(lastAccountCall()).toContain('NT SERVICE\\syncvault.exe');
        // Started (and confirmed) once, by reconfigure — not a second time.
        expect(svc.netStarts()).toBe(1);
        expect(nodeWindowsLifecycle).not.toContain('start');
        expect(consoleLogs.join('\n')).toMatch(/Service is running/);
      });

      // Review 2026-11-12 #89 / #94: an admin set the service to log on as a
      // domain account (NAS access). `service install` re-registered it as
      // LocalSystem and then switched it — the account (and its password)
      // was gone without a word. Owner decision: keep the existing account.
      describe('a custom (domain) service account (#89, #94)', () => {
        const ACCOUNT = 'CONTOSO\\svc-backup';

        it('install refuses before re-registering and names the account', async () => {
          await emptyServiceDb();
          mockExecFileSync.mockImplementation(fakeWindowsTools('Running', { account: ACCOUNT }));
          nodeWindowsLifecycle.length = 0;
          nodeWindowsInstallEvents.length = 0;
          nodeWindowsInstallEvents.push('alreadyinstalled', 'install');
          mockExecFileSync.mockClear();

          await expect(runCommand(['service', 'install'])).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(1);
          expect(nodeWindowsLifecycle).toEqual([]);
          expect(lastAccountCall()).toBeUndefined();
          expect(consoleErrors.join('\n')).toContain(ACCOUNT);
          expect(consoleErrors.join('\n')).toMatch(/--force/);
          nodeWindowsInstallEvents.length = 0;
        });

        it('install --force replaces it and says so by name', async () => {
          await emptyServiceDb();
          const svc = liveService({ account: ACCOUNT, healthy: () => true });
          nodeWindowsInstallEvents.length = 0;
          nodeWindowsInstallEvents.push('alreadyinstalled', 'install');
          try {
            await runCommand(['service', 'install', '--force']);
          } finally {
            svc.restore();
          }
          expect(lastAccountCall()).toContain('NT SERVICE\\syncvault.exe');
          const all = [...consoleLogs, ...consoleErrors].join('\n');
          expect(all).toMatch(new RegExp(`${ACCOUNT.replace(/\\/g, '\\\\')}.*replaced`));
        });

        // Follow-up of #89: install's --force means "replace the custom
        // account" — it must not also skip the folder-readiness gate, or the
        // switch breaks jobs whose folders need their owner's grant.
        it('install --force still stays on LocalSystem while job folders are not ready', async () => {
          const dataDir = await emptyServiceDb();
          const { default: Database } = await import('better-sqlite3');
          const db = new Database(join(dataDir, 'syncvault.db'));
          db.prepare('INSERT INTO jobs VALUES (?, ?)').run(
            JSON.stringify({ type: 'local', path: 'C:\\Users\\m\\Docs' }),
            JSON.stringify({ type: 'local', path: 'E:\\Backup' }),
          );
          db.close();
          const svc = liveService({ account: ACCOUNT, healthy: () => true });
          mockExecFileSync.mockClear();
          nodeWindowsInstallEvents.length = 0;
          nodeWindowsInstallEvents.push('alreadyinstalled', 'install');
          try {
            await runCommand(['service', 'install', '--force']);
          } finally {
            svc.restore();
          }
          expect(lastAccountCall() ?? []).not.toContain('NT SERVICE\\syncvault.exe');
          expect(consoleErrors.join('\n')).toMatch(/as LocalSystem for now/);
        });

        it('a rollback after install --force names the account, never "()"', async () => {
          await emptyServiceDb();
          const svc = liveService({ account: ACCOUNT, healthy: (onVirtual) => !onVirtual });
          nodeWindowsInstallEvents.length = 0;
          nodeWindowsInstallEvents.push('alreadyinstalled', 'install');
          try {
            await runCommand(['service', 'install', '--force']).catch(() => undefined);
          } finally {
            svc.restore();
          }
          const errors = consoleErrors.join('\n');
          expect(errors).toContain(ACCOUNT);
          expect(errors).not.toMatch(/\(\)/);
        });

        it('reconfigure keeps it: refuses without --force, switching nothing', async () => {
          await emptyServiceDb();
          mockExecFileSync.mockImplementation(fakeWindowsTools('Running', { account: ACCOUNT }));
          mockExecFileSync.mockClear();
          await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');
          expect(mockExit).toHaveBeenCalledWith(1);
          expect(lastAccountCall()).toBeUndefined();
          expect(consoleErrors.join('\n')).toContain(ACCOUNT);
        });
      });

      it('a fresh install whose start fails never falls back to LocalSystem', async () => {
        await emptyServiceDb();
        const svc = liveService({ account: '', healthy: (onVirtual) => !onVirtual });
        mockExecFileSync.mockClear();
        try {
          await expect(runCommand(['service', 'install'])).rejects.toThrow('process.exit');
        } finally {
          svc.restore();
        }

        // Review B3: registered but not running is its own exit code — the
        // setup must never call this "runs as a service".
        expect(mockExit).toHaveBeenCalledWith(EXIT_INSTALL_NOT_RUNNING);
        expect(
          execCalls().some((c) => c.args.includes('obj=') && c.args.includes('LocalSystem')),
        ).toBe(false);
        expect(consoleErrors.join('\n')).toMatch(/did not start as NT SERVICE/);
      });

      // Review 2026-11-12 #88: an install that stops inside reconfigure must
      // not leave a LocalSystem registration that starts by itself at boot.
      function demandStartCalls(): number {
        return execCalls().filter((c) => c.args[0] === 'config' && c.args.includes('demand'))
          .length;
      }
      const failLockDown = (args: string[]): void => {
        if (args.some((a) => a.includes('Set-Acl'))) throw new Error('Access is denied.');
      };

      it('a fresh install whose data dir cannot be locked is set to manual start', async () => {
        await emptyServiceDb();
        mockExecFileSync.mockImplementation(
          fakeWindowsTools('Stopped', { account: '', onPowerShell: failLockDown }),
        );
        nodeWindowsLifecycle.length = 0;
        mockExecFileSync.mockClear();

        await expect(runCommand(['service', 'install'])).rejects.toThrow('process.exit');

        expect(mockExit).toHaveBeenCalledWith(1);
        expect(demandStartCalls()).toBe(1);
        expect(execCalls().some((c) => c.args.includes('obj='))).toBe(false);
        expect(nodeWindowsLifecycle).not.toContain('start');
        expect(consoleErrors.join('\n')).toMatch(/manual start/);
      });

      it('a fresh install over a user-owned data dir is set to manual start', async () => {
        const dataDir = await emptyServiceDb();
        // Only the data dir itself: its parents pass the #62 ancestor vet.
        mockExecFileSync.mockImplementation(
          fakeWindowsTools('Stopped', {
            account: '',
            acl: (target) =>
              target === dataDir ? 'OWNER S-1-5-21-1-2-3-1001\r\nPROTECTED True\r\n' : undefined,
          }),
        );
        mockExecFileSync.mockClear();

        await expect(runCommand(['service', 'install'])).rejects.toThrow('process.exit');

        expect(mockExit).toHaveBeenCalledWith(1);
        expect(demandStartCalls()).toBe(1);
      });

      it('a fresh install whose job configuration cannot be read is set to manual start', async () => {
        const dataDir = join(tmp, 'data');
        mkdirSync(dataDir, { recursive: true });
        writeFileSync(join(dataDir, 'syncvault.db'), 'not a database');
        mockExecFileSync.mockImplementation(fakeWindowsTools('Stopped', { account: '' }));
        mockExecFileSync.mockClear();

        await expect(runCommand(['service', 'install'])).rejects.toThrow('process.exit');

        expect(mockExit).toHaveBeenCalledWith(1);
        expect(consoleErrors.join('\n')).toMatch(/Could not read the job configuration/);
        expect(demandStartCalls()).toBe(1);
      });

      it('an update of a hardened service that stops early goes back to the virtual account', async () => {
        await emptyServiceDb();
        mockExecFileSync.mockImplementation(
          fakeWindowsTools('Stopped', {
            account: 'NT SERVICE\\syncvault.exe',
            onPowerShell: failLockDown,
          }),
        );
        nodeWindowsInstallEvents.length = 0;
        nodeWindowsInstallEvents.push('alreadyinstalled', 'install');
        mockExecFileSync.mockClear();

        await expect(runCommand(['service', 'install'])).rejects.toThrow('process.exit');

        expect(mockExit).toHaveBeenCalledWith(1);
        expect(lastAccountCall()).toContain('NT SERVICE\\syncvault.exe');
        expect(
          execCalls().some((c) => c.args.includes('obj=') && c.args.includes('LocalSystem')),
        ).toBe(false);
      });

      it('an update of a LocalSystem service that stops early keeps it as it was', async () => {
        await emptyServiceDb();
        mockExecFileSync.mockImplementation(
          fakeWindowsTools('Stopped', { account: 'LocalSystem', onPowerShell: failLockDown }),
        );
        nodeWindowsInstallEvents.length = 0;
        nodeWindowsInstallEvents.push('alreadyinstalled', 'install');
        mockExecFileSync.mockClear();

        await expect(runCommand(['service', 'install'])).rejects.toThrow('process.exit');

        expect(mockExit).toHaveBeenCalledWith(1);
        expect(demandStartCalls()).toBe(0);
        expect(execCalls().some((c) => c.args.includes('obj='))).toBe(false);
      });

      it('a plain reconfigure that stops early changes no service setting', async () => {
        await emptyServiceDb();
        mockExecFileSync.mockImplementation(
          fakeWindowsTools('Running', { account: 'LocalSystem', onPowerShell: failLockDown }),
        );
        mockExecFileSync.mockClear();

        await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

        expect(mockExit).toHaveBeenCalledWith(1);
        expect(execCalls().some((c) => /sc\.exe$/i.test(c.file) && c.args[0] === 'config')).toBe(
          false,
        );
      });

      it('says so when the manual start type cannot be set', async () => {
        await emptyServiceDb();
        mockExecFileSync.mockImplementation(
          fakeWindowsTools('Stopped', {
            account: '',
            onPowerShell: failLockDown,
            onSc: (args) => {
              if (args.includes('demand')) throw new Error('Access is denied.');
            },
          }),
        );
        mockExecFileSync.mockClear();

        await expect(runCommand(['service', 'install'])).rejects.toThrow('process.exit');

        expect(mockExit).toHaveBeenCalledWith(1);
        expect(consoleErrors.join('\n')).toMatch(/could not set the service to manual start/);
      });

      // Review 2026-11-12 #90: node-windows settles `uninstall()` only on
      // 'uninstall'/'error'. 'alreadyuninstalled' (wrapper files gone) and a
      // winsw stderr line left the promise pending and the CLI exited 0.
      describe('service uninstall result (#90)', () => {
        afterEach(() => {
          nodeWindowsUninstallEvents.length = 0;
          nodeWindowsInstallEvents.length = 0;
        });

        /** SCM: registered until `sc delete` (or node-windows' uninstall) removes it. */
        function registeredService(opts: { deleteWorks: boolean; nwRemoves?: boolean }): void {
          let registered = true;
          const origPush = nodeWindowsLifecycle.push.bind(nodeWindowsLifecycle);
          nodeWindowsLifecycle.length = 0;
          nodeWindowsLifecycle.push = (...items: string[]): number => {
            if (items.includes('uninstall') && opts.nwRemoves === true) registered = false;
            return origPush(...items);
          };
          mockExecFileSync.mockImplementation(
            fakeWindowsTools(() => (registered ? 'Stopped' : ''), {
              onSc: (args) => {
                if (args[0] === 'delete') {
                  if (!opts.deleteWorks) throw Object.assign(new Error('denied'), { status: 5 });
                  registered = false;
                }
              },
            }),
          );
        }
        afterEach(() => {
          Reflect.deleteProperty(nodeWindowsLifecycle, 'push');
        });

        it('deletes a registration node-windows skipped as already uninstalled', async () => {
          registeredService({ deleteWorks: true });
          nodeWindowsUninstallEvents.push('alreadyuninstalled');
          mockExecFileSync.mockClear();

          await runCommand(['service', 'uninstall']);

          expect(mockExit).not.toHaveBeenCalled();
          expect(execCalls().some((c) => /sc\.exe$/i.test(c.file) && c.args[0] === 'delete')).toBe(
            true,
          );
          expect(consoleLogs.join('\n')).toMatch(/Service uninstalled/);
        });

        it('waits for a service sc delete only marked for deletion while it stopped', async () => {
          let reads = 0;
          let deleted = false;
          mockExecFileSync.mockImplementation(
            fakeWindowsTools(
              () => {
                if (!deleted) return 'Running';
                reads += 1;
                return reads < 3 ? 'Stop Pending' : '';
              },
              {
                onSc: (args) => {
                  if (args[0] === 'delete') deleted = true;
                },
              },
            ),
          );
          nodeWindowsUninstallEvents.push('alreadyuninstalled');
          serviceTiming.stopTimeoutMs = 5_000;

          await runCommand(['service', 'uninstall']);

          expect(mockExit).not.toHaveBeenCalled();
          expect(consoleLogs.join('\n')).toMatch(/Service uninstalled/);
        });

        it('exits non-zero when the service is still registered afterwards', async () => {
          registeredService({ deleteWorks: false });
          nodeWindowsUninstallEvents.push('alreadyuninstalled');

          await expect(runCommand(['service', 'uninstall'])).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(1);
          expect(consoleLogs.join('\n')).not.toMatch(/Service uninstalled/);
          expect(consoleErrors.join('\n')).toMatch(/syncvault\.exe/);
        });

        it('does not hang or exit 0 silently when node-windows reports nothing', async () => {
          registeredService({ deleteWorks: false });
          nodeWindowsUninstallEvents.push('none');
          const saved = serviceTiming.actionTimeoutMs;
          serviceTiming.actionTimeoutMs = 10;
          try {
            await expect(runCommand(['service', 'uninstall'])).rejects.toThrow('process.exit');
          } finally {
            serviceTiming.actionTimeoutMs = saved;
          }

          expect(mockExit).toHaveBeenCalledWith(1);
          expect(consoleErrors.join('\n')).toMatch(/did not report a result/);
        });

        it('reports success when node-windows removed the service', async () => {
          registeredService({ deleteWorks: false, nwRemoves: true });
          mockExecFileSync.mockClear();

          await runCommand(['service', 'uninstall']);

          expect(mockExit).not.toHaveBeenCalled();
          expect(consoleLogs.join('\n')).toMatch(/Service uninstalled/);
          expect(execCalls().some((c) => c.args[0] === 'delete')).toBe(false);
        });

        // Review 2026-11-12 #162: `service uninstall` left every folder grant
        // and the pairing hand-over folder. A later install computes the same
        // service SID and silently regained write access to all of them.
        describe('cleans up like the uninstaller (#162)', () => {
          const realIsFolder = revokeGrantsFs.isFolder;
          const realDir = pairingDirCleanup.dir;
          let pairing: string;
          beforeEach(async () => {
            const { default: Database } = await import('better-sqlite3');
            const dataDir = join(tmp, 'data');
            mkdirSync(dataDir, { recursive: true });
            const db = new Database(join(dataDir, 'syncvault.db'));
            db.exec(
              'CREATE TABLE jobs (source TEXT, destination TEXT); ' +
                'CREATE TABLE workflows (steps_json TEXT); ' +
                'CREATE TABLE settings (key TEXT, value TEXT);',
            );
            db.prepare('INSERT INTO jobs VALUES (?, ?)').run(
              JSON.stringify({ type: 'local', path: 'D:\\Praxisdaten' }),
              JSON.stringify({ type: 'local', path: 'M:\\Backup' }),
            );
            db.close();
            revokeGrantsFs.isFolder = () => true;
            pairing = join(tmp, 'SyncVault-pairing');
            mkdirSync(pairing);
            writeFileSync(join(pairing, 'S-1-5-21-1-2-3-1001.json'), '{}');
            pairingDirCleanup.dir = () => pairing;
          });
          afterEach(() => {
            revokeGrantsFs.isFolder = realIsFolder;
            pairingDirCleanup.dir = realDir;
          });

          it('revokes every folder grant once the registration is gone, then removes the pairing folder', async () => {
            registeredService({ deleteWorks: false, nwRemoves: true });
            const order: string[] = [];
            const base = mockExecFileSync.getMockImplementation();
            mockExecFileSync.mockImplementation(
              (file: string, args?: readonly string[], o?: { env?: Record<string, string> }) => {
                if (/icacls\.exe$/i.test(file) && args?.includes('/remove:g')) {
                  order.push(`revoke ${args[0]}`);
                }
                return base?.(file, args, o);
              },
            );
            const push = nodeWindowsLifecycle.push;
            nodeWindowsLifecycle.push = (...items: string[]): number => {
              if (items.includes('uninstall')) order.push('uninstall');
              return push(...items);
            };

            await runCommand(['service', 'uninstall']);

            expect(order).toEqual(['uninstall', 'revoke D:\\Praxisdaten', 'revoke M:\\Backup']);
            expect(existsSync(pairing)).toBe(false);
            expect(consoleLogs.join('\n')).toMatch(/Service uninstalled/);
          });

          it('keeps the pairing folder while the service is still registered', async () => {
            registeredService({ deleteWorks: false });
            nodeWindowsUninstallEvents.push('alreadyuninstalled');

            await expect(runCommand(['service', 'uninstall'])).rejects.toThrow('process.exit');

            expect(existsSync(pairing)).toBe(true);
          });

          // Review of fix run 4: revoking first left a still-registered (and
          // running) service without access to any job folder when the
          // uninstall then failed — every scheduled job failed, unexplained.
          it('keeps every folder grant while the service is still registered', async () => {
            registeredService({ deleteWorks: false });
            nodeWindowsUninstallEvents.push('alreadyuninstalled');
            mockExecFileSync.mockClear();

            await expect(runCommand(['service', 'uninstall'])).rejects.toThrow('process.exit');

            expect(
              execCalls().filter(
                (c) => /icacls\.exe$/i.test(c.file) && c.args.includes('/remove:g'),
              ),
            ).toEqual([]);
          });

          it('never follows a pairing folder that is a link', async () => {
            registeredService({ deleteWorks: false, nwRemoves: true });
            const target = join(tmp, 'elsewhere');
            mkdirSync(target);
            writeFileSync(join(target, 'keep.txt'), 'x');
            rmSync(pairing, { recursive: true });
            symlinkSync(target, pairing, 'dir');

            await runCommand(['service', 'uninstall']);

            expect(existsSync(join(target, 'keep.txt'))).toBe(true);
          });
        });

        it('install fails loudly when the re-registration never reports a result', async () => {
          nodeWindowsInstallEvents.push('alreadyinstalled');
          nodeWindowsUninstallEvents.push('none');
          const saved = serviceTiming.actionTimeoutMs;
          serviceTiming.actionTimeoutMs = 10;
          try {
            await expect(runCommand(['service', 'install'])).rejects.toThrow('process.exit');
          } finally {
            serviceTiming.actionTimeoutMs = saved;
          }

          expect(mockExit).toHaveBeenCalledWith(1);
          expect(consoleErrors.join('\n')).toMatch(/Re-registering failed/);
        });
      });

      // Review 2026-11-12 #91: `service start` printed "Service started." as
      // soon as net start exited 0 — over a crash-looping service — and never
      // created the winsw log folder winsw refuses to start without.
      describe('service start / stop (#91)', () => {
        function netStartCalls(): number {
          return execCalls().filter((c) => /net\.exe$/i.test(c.file) && c.args[0] === 'start')
            .length;
        }

        it('creates the winsw log folder before net start, and confirms the service', async () => {
          const dataDir = join(tmp, 'data');
          mkdirSync(dataDir, { recursive: true });
          let logsAtStart: boolean | null = null;
          mockExecFileSync.mockImplementation(
            fakeWindowsTools('Stopped', {
              onNet: (args) => {
                if (args[0] === 'start') logsAtStart = existsSync(join(dataDir, 'logs', 'winsw'));
              },
            }),
          );
          mockExecFileSync.mockClear();

          await runCommand(['service', 'start']);

          expect(mockExit).not.toHaveBeenCalled();
          expect(logsAtStart).toBe(true);
          expect(consoleLogs.join('\n')).toMatch(/Service is running/);
          // SEC-21: `net` from System32, not whatever `net.exe` the CWD holds.
          const net = execCalls().find((c) => /net\.exe$/i.test(c.file));
          expect(net?.file).toMatch(/System32\\net\.exe$/i);
        });

        it('does not report success when the started service does not answer as itself', async () => {
          mkdirSync(join(tmp, 'data'), { recursive: true });
          mockExecFileSync.mockImplementation(fakeWindowsTools('Stopped'));
          mockFetch.mockImplementation((input: string) =>
            String(input).endsWith('/health')
              ? Promise.resolve(jsonResponse(200, { status: 'ok', mode: 'app', uptime: 0 }))
              : Promise.reject(new TypeError('fetch failed')),
          );

          await expect(runCommand(['service', 'start'])).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(1);
          expect(consoleLogs.join('\n')).not.toMatch(/Service (is running|started)/);
          expect(consoleErrors.join('\n')).toMatch(/logs/);
        });

        it('names the log folder, not only "Run as Administrator", when net start fails', async () => {
          mkdirSync(join(tmp, 'data'), { recursive: true });
          mockExecFileSync.mockImplementation(
            fakeWindowsTools('Stopped', {
              onNet: (args) => {
                if (args[0] === 'start') throw Object.assign(new Error('1069'), { status: 2 });
              },
            }),
          );

          await expect(runCommand(['service', 'start'])).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(1);
          expect(consoleErrors.join('\n')).toContain(join(tmp, 'data', 'logs', 'winsw'));
        });

        it('says an already running service is running, without starting it again', async () => {
          mkdirSync(join(tmp, 'data'), { recursive: true });
          mockExecFileSync.mockImplementation(fakeWindowsTools('Running'));
          mockExecFileSync.mockClear();

          await runCommand(['service', 'start']);

          expect(mockExit).not.toHaveBeenCalled();
          expect(netStartCalls()).toBe(0);
          expect(consoleLogs.join('\n')).toMatch(/already running/);
        });

        it('stop: a service that was not running is "not running", exit 0', async () => {
          mockExecFileSync.mockImplementation(
            fakeWindowsTools('Stopped', {
              onNet: (args) => {
                if (args[0] === 'stop')
                  throw Object.assign(new Error('not started'), { status: 2 });
              },
            }),
          );

          await runCommand(['service', 'stop']);

          expect(mockExit).not.toHaveBeenCalled();
          expect(consoleLogs.join('\n')).toMatch(/not running/);
        });

        it('stop: reports success once Windows says Stopped', async () => {
          mockExecFileSync.mockImplementation(fakeWindowsTools('Running'));

          await runCommand(['service', 'stop']);

          expect(mockExit).not.toHaveBeenCalled();
          expect(consoleLogs.join('\n')).toMatch(/Service stopped/);
        });

        it('stop: exits 1 while the service still runs', async () => {
          mockExecFileSync.mockImplementation(
            fakeWindowsTools(() => 'Running', {
              onNet: () => {
                throw Object.assign(new Error('could not stop'), { status: 2 });
              },
            }),
          );

          await expect(runCommand(['service', 'stop'])).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(1);
          expect(consoleErrors.join('\n')).toMatch(/still running/);
        });
      });

      // Review 2026-11-12 #190: a real uninstall left the service SID's
      // inheritable Modify ACE on every granted job folder.
      describe('service revoke-grants (#190)', () => {
        async function dbWithFolders(
          folders: string[],
          dataDir = join(tmp, 'data'),
          staging?: string,
        ): Promise<void> {
          const { default: Database } = await import('better-sqlite3');
          mkdirSync(dataDir, { recursive: true });
          const db = new Database(join(dataDir, 'syncvault.db'));
          db.exec(
            'CREATE TABLE jobs (source TEXT, destination TEXT); ' +
              'CREATE TABLE workflows (steps_json TEXT); ' +
              'CREATE TABLE settings (key TEXT, value TEXT);',
          );
          const [a, b] = folders;
          db.prepare('INSERT INTO jobs VALUES (?, ?)').run(
            JSON.stringify({ type: 'local', path: a }),
            JSON.stringify({ type: 'local', path: b }),
          );
          if (staging !== undefined) {
            db.prepare('INSERT INTO settings VALUES (?, ?)').run('backup_staging_dir', staging);
          }
          db.close();
        }
        function removals(): string[][] {
          return execCalls()
            .filter((c) => /icacls\.exe$/i.test(c.file) && c.args.includes('/remove:g'))
            .map((c) => c.args);
        }

        const realIsFolder = revokeGrantsFs.isFolder;
        const folders = new Set<string>();
        beforeEach(() => {
          folders.clear();
          revokeGrantsFs.isFolder = (p) => folders.has(p);
        });
        afterEach(() => {
          revokeGrantsFs.isFolder = realIsFolder;
        });

        // Review 2026-11-12 #161: the elevated uninstaller inherits the user's
        // environment; a ProgramData from HKCU\Environment made revoke-grants
        // read no database and revoke nothing. The installer hands over the
        // known-folder value as SV_MACHINE_DATA_DIR.
        describe('the machine data dir from the installer (#161)', () => {
          afterEach(() => {
            delete process.env['SV_MACHINE_DATA_DIR'];
            delete process.env['ProgramData'];
          });

          function xmlWithoutDataDir(): void {
            packagedLayout(join(tmp, 'unused'));
            writeFileSync(
              join(tmp, 'resources', 'daemon', 'syncvault.xml'),
              '<service>\n  <id>syncvault.exe</id>\n</service>\n',
            );
          }

          it('revoke-grants reads the database below SV_MACHINE_DATA_DIR, not ProgramData', async () => {
            const there = 'D:\\Praxisdaten';
            folders.add(there);
            await dbWithFolders([there, there], join(tmp, 'pd', 'SyncVault'));
            xmlWithoutDataDir();
            process.env['ProgramData'] = join(tmp, 'evil');
            process.env['SV_MACHINE_DATA_DIR'] = join(tmp, 'pd');
            mockExecFileSync.mockImplementation(fakeWindowsTools('Stopped'));
            mockExecFileSync.mockClear();

            await runCommand(['service', 'revoke-grants']);

            expect(removals().map((a) => a[0])).toEqual([there]);
          });

          it('an explicit SYNCVAULT_DATA_DIR in the service XML still wins', async () => {
            const there = 'D:\\Xml';
            folders.add(there);
            const xmlDir = join(tmp, 'xmldata');
            await dbWithFolders([there, there], xmlDir);
            packagedLayout(xmlDir);
            process.env['SV_MACHINE_DATA_DIR'] = join(tmp, 'pd');
            mockExecFileSync.mockImplementation(fakeWindowsTools('Stopped'));
            mockExecFileSync.mockClear();

            await runCommand(['service', 'revoke-grants']);

            expect(removals().map((a) => a[0])).toEqual([there]);
          });
        });

        it('removes the grant from every existing configured folder, skipping missing ones', async () => {
          const there = 'D:\\Praxisdaten';
          folders.add(there);
          await dbWithFolders([there, 'E:\\gone']);
          mockExecFileSync.mockImplementation(fakeWindowsTools('Stopped'));
          mockExecFileSync.mockClear();

          await runCommand(['service', 'revoke-grants']);

          expect(mockExit).not.toHaveBeenCalled();
          expect(removals()).toHaveLength(1);
          expect(removals()[0]?.[0]).toBe(there);
          for (const args of removals()) {
            expect(args).toContain('/L');
            expect(args).not.toContain('/T');
          }
        });

        it('never fails the uninstall: an icacls error is reported and the rest goes on', async () => {
          const one = 'D:\\one';
          const two = 'E:\\two';
          folders.add(one).add(two);
          await dbWithFolders([one, two]);
          const base = fakeWindowsTools('Stopped');
          mockExecFileSync.mockImplementation(
            (file: string, args?: readonly string[], o?: { env?: Record<string, string> }) => {
              if (/icacls\.exe$/i.test(file) && args?.[0] === one) throw new Error('denied');
              return base(file, args, o);
            },
          );
          mockExecFileSync.mockClear();

          await runCommand(['service', 'revoke-grants']);

          expect(mockExit).not.toHaveBeenCalled();
          expect(removals().map((a) => a[0])).toEqual([one, two]);
          expect(consoleErrors.join('\n')).toContain('denied');
        });

        // The elevated uninstaller inherits the user's environment; the
        // INSTALLED service's data dir is the one in its winsw XML.
        it('reads the database of the installed service, not the prompt environment', async () => {
          const there = 'D:\\Praxisdaten';
          folders.add(there);
          const relocated = join(tmp, 'relocated');
          await dbWithFolders([there, 'E:\\gone'], relocated);
          packagedLayout(relocated);
          mockExecFileSync.mockImplementation(fakeWindowsTools('Stopped'));
          mockExecFileSync.mockClear();

          await runCommand(['service', 'revoke-grants']);

          expect(removals().map((a) => a[0])).toEqual([there]);
        });

        // #92 grants the locked `<work>\\SyncVault` folder explicitly, and
        // its inheritance is removed: revoking `<work>` alone left that ACE.
        it("also removes the grant from the work folder's locked SyncVault folder", async () => {
          const work = 'D:\\work';
          const lock = join(work, 'SyncVault');
          folders.add(work).add(lock);
          await dbWithFolders(['E:\\a', 'E:\\b'], join(tmp, 'data'), work);
          mockExecFileSync.mockImplementation(fakeWindowsTools('Stopped'));
          mockExecFileSync.mockClear();

          await runCommand(['service', 'revoke-grants']);

          expect(removals().map((a) => a[0])).toEqual([work, lock]);
        });

        it('does nothing, successfully, without a service database', async () => {
          mockExecFileSync.mockImplementation(fakeWindowsTools('Stopped'));
          mockExecFileSync.mockClear();

          await runCommand(['service', 'revoke-grants']);

          expect(mockExit).not.toHaveBeenCalled();
          expect(removals()).toEqual([]);
        });
      });

      // Field feedback 2026-12 #8: `service grant` gave Modify to a folder
      // that was only the SOURCE of a backup. The right follows the
      // folder's role in the service's jobs; `--read-only` asks for RX.
      describe('service grant — right by role (field feedback 2026-12 #8)', () => {
        async function dbWithBackupJob(typed = true): Promise<void> {
          const { default: Database } = await import('better-sqlite3');
          const dataDir = join(tmp, 'data');
          mkdirSync(dataDir, { recursive: true });
          const db = new Database(join(dataDir, 'syncvault.db'));
          db.exec(
            (typed
              ? 'CREATE TABLE jobs (type TEXT, source TEXT, destination TEXT); '
              : 'CREATE TABLE jobs (source TEXT, destination TEXT); ') +
              'CREATE TABLE workflows (steps_json TEXT); ' +
              'CREATE TABLE settings (key TEXT, value TEXT);',
          );
          const src = JSON.stringify({ type: 'local', path: 'E:\\T2medBackup' });
          const dst = JSON.stringify({ type: 'local', path: 'M:\\NAS' });
          if (typed) db.prepare('INSERT INTO jobs VALUES (?, ?, ?)').run('backup', src, dst);
          else db.prepare('INSERT INTO jobs VALUES (?, ?)').run(src, dst);
          db.close();
        }
        function grants(): string[][] {
          return execCalls()
            .filter((c) => /icacls\.exe$/i.test(c.file) && /^\/grant/.test(c.args[1] ?? ''))
            .map((c) => c.args);
        }
        const SID = serviceSid();

        beforeEach(() => {
          vetHook.verdict = () => null;
          mockExecFileSync.mockImplementation(fakeWindowsTools('Running'));
          mockExecFileSync.mockClear();
        });
        afterEach(() => {
          vetHook.verdict = null;
        });

        it('grants read & execute to a folder that is only a backup source', async () => {
          await dbWithBackupJob();
          await runCommand(['service', 'grant', 'E:\\T2medBackup']);
          expect(mockExit).not.toHaveBeenCalled();
          expect(grants()).toEqual([
            ['E:\\T2medBackup', '/grant', `*${SID}:(OI)(CI)RX`, '/C', '/L', '/Q'],
          ]);
          expect(consoleLogs.join('\n')).toMatch(/read & execute \(RX\).*only reads/i);
        });

        it('grants Modify to a destination, saying why', async () => {
          await dbWithBackupJob();
          await runCommand(['service', 'grant', 'M:\\NAS']);
          expect(grants()).toEqual([['M:\\NAS', '/grant', `*${SID}:(OI)(CI)M`, '/C', '/L', '/Q']]);
          expect(consoleLogs.join('\n')).toMatch(/modify \(M\).*writes/i);
        });

        it('keeps Modify for a folder no job uses', async () => {
          await dbWithBackupJob();
          await runCommand(['service', 'grant', 'F:\\Neu']);
          expect(grants()[0]?.[2]).toBe(`*${SID}:(OI)(CI)M`);
          expect(consoleLogs.join('\n')).toMatch(/no job or workflow uses it/);
        });

        it('--read-only grants RX to a folder no job uses', async () => {
          await dbWithBackupJob();
          await runCommand(['service', 'grant', '--read-only', 'F:\\Neu']);
          expect(grants()).toEqual([['F:\\Neu', '/grant', `*${SID}:(OI)(CI)RX`, '/C', '/L', '/Q']]);
        });

        it('--read-only refuses a folder a job writes into — that backup would fail', async () => {
          await dbWithBackupJob();
          await expect(runCommand(['service', 'grant', '--read-only', 'M:\\NAS'])).rejects.toThrow(
            'process.exit called',
          );
          expect(grants()).toEqual([]);
          expect(consoleErrors.join('\n')).toMatch(/M:\\NAS: .*writes into it/);
        });

        // Round 4, U5: the role reads switched-on entries only (T2), but the
        // refusal must see every entry — switching the writer on later would
        // otherwise fail the backup behind an RX grant.
        it('--read-only refuses a folder a SWITCHED-OFF job writes into (U5)', async () => {
          const { default: Database } = await import('better-sqlite3');
          const dataDir = join(tmp, 'data');
          mkdirSync(dataDir, { recursive: true });
          const db = new Database(join(dataDir, 'syncvault.db'));
          db.exec(
            'CREATE TABLE jobs (type TEXT, source TEXT, destination TEXT, enabled INTEGER); ' +
              'CREATE TABLE workflows (steps_json TEXT, enabled INTEGER); ' +
              'CREATE TABLE settings (key TEXT, value TEXT);',
          );
          db.prepare('INSERT INTO jobs VALUES (?, ?, ?, 0)').run(
            'backup',
            JSON.stringify({ type: 'local', path: 'E:\\Quelle' }),
            JSON.stringify({ type: 'local', path: 'M:\\Aus' }),
          );
          db.close();
          await expect(runCommand(['service', 'grant', '--read-only', 'M:\\Aus'])).rejects.toThrow(
            'process.exit called',
          );
          expect(grants()).toEqual([]);
          expect(consoleErrors.join('\n')).toMatch(/M:\\Aus: .*writes into it/);
        });

        // Review B1: a folder the role table does not know as written (a photo
        // or config-backup destination) needs Modify — the app says so.
        it('--modify grants Modify to a folder the jobs only read', async () => {
          await dbWithBackupJob();
          await runCommand(['service', 'grant', '--modify', 'E:\\T2medBackup']);
          expect(mockExit).not.toHaveBeenCalled();
          expect(grants()).toEqual([
            ['E:\\T2medBackup', '/grant', `*${SID}:(OI)(CI)M`, '/C', '/L', '/Q'],
          ]);
          expect(consoleLogs.join('\n')).toMatch(/modify \(M\): asked for with --modify/);
        });

        it('refuses --modify together with --read-only', async () => {
          await dbWithBackupJob();
          await expect(
            runCommand(['service', 'grant', '--modify', '--read-only', 'F:\\Neu']),
          ).rejects.toThrow('process.exit called');
          expect(grants()).toEqual([]);
        });

        it('never uses /grant:r — an RX grant cannot strip an existing Modify', async () => {
          await dbWithBackupJob();
          await runCommand(['service', 'grant', 'E:\\T2medBackup', 'M:\\NAS']);
          expect(grants().map((a) => a[1])).toEqual(['/grant', '/grant']);
        });

        it('a database without job types (older schema) means Modify', async () => {
          await dbWithBackupJob(false);
          await runCommand(['service', 'grant', 'E:\\T2medBackup']);
          expect(grants()[0]?.[2]).toBe(`*${SID}:(OI)(CI)M`);
        });

        // An RX grant on a folder every job only reads is ready for the
        // switch; before, only Modify counted and it blocked (exit 3).
        it('reconfigure accepts an RX grant on a backup source as ready', async () => {
          await dbWithBackupJob();
          const ace = (rights: number): string =>
            `OWNER S-1-5-32-544\r\nPROTECTED False\r\nACE ${SID} Allow ${rights} 0 3\r\n`;
          mockExecFileSync.mockImplementation(
            fakeWindowsTools('Running', {
              acl: (target) =>
                target === 'E:\\T2medBackup'
                  ? ace(0x1200a9)
                  : target === 'M:\\NAS'
                    ? ace(0x1301bf)
                    : undefined,
            }),
          );
          await runCommand(['service', 'reconfigure']);
          expect(mockExit).not.toHaveBeenCalledWith(3);
          const switched = mockExecFileSync.mock.calls.some(
            ([, args]) => Array.isArray(args) && args.includes('obj='),
          );
          expect(switched).toBe(true);
        });
      });

      // Review 2026-11-12 #115: the uninstaller's copy of the databases goes
      // to an admin-only ProgramData folder, scrubbed (uninstall-backup.spec
      // covers the copy itself). The uninstaller reads only the exit code.
      describe('service uninstall-backup (#115)', () => {
        const ENV_KEYS = [
          'SV_UNINSTALL_BACKUP_DIR',
          'SV_UNINSTALL_APP_DIR',
          'SV_UNINSTALL_LEGACY_DIR',
          'SV_UNINSTALL_MACHINE_DIR',
          'SV_UNINSTALL_VERSION',
        ];
        afterEach(() => {
          for (const key of ENV_KEYS) delete process.env[key];
        });
        const powerShellCalls = (): number =>
          execCalls().filter((c) => /powershell\.exe$/i.test(c.file)).length;

        it('exits 4 and creates nothing when there is no database', async () => {
          process.env['SV_UNINSTALL_APP_DIR'] = join(tmp, 'user', 'app');
          process.env['SV_UNINSTALL_MACHINE_DIR'] = join(tmp, 'pd');
          process.env['SV_UNINSTALL_BACKUP_DIR'] = join(tmp, 'pd', 'SyncVault-backup', 'x');
          mockExecFileSync.mockClear();

          await expect(runCommand(['service', 'uninstall-backup'])).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(EXIT_UNINSTALL_BACKUP_NOTHING);
          expect(powerShellCalls()).toBe(0);
          expect(existsSync(join(tmp, 'pd'))).toBe(false);
        });

        it('exits 1 and writes nothing when the uninstaller named no valid folder', async () => {
          const user = join(tmp, 'user', 'app');
          mkdirSync(user, { recursive: true });
          writeFileSync(join(user, 'syncvault.db'), 'db');
          process.env['SV_UNINSTALL_APP_DIR'] = user;
          process.env['SV_UNINSTALL_BACKUP_DIR'] = join(tmp, 'Desktop', 'SyncVault-Backup-x');
          mockExecFileSync.mockClear();

          await expect(runCommand(['service', 'uninstall-backup'])).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(1);
          expect(powerShellCalls()).toBe(0);
          expect(existsSync(join(tmp, 'Desktop'))).toBe(false);
        });
      });

      // Review 2026-11-12 #92: after "Dienst härten" every packed Sicherung
      // with a custom work folder failed — reconfigure did not know the work
      // folder, and its locked `SyncVault` folder (created as LocalSystem,
      // inheritance removed) admitted only SYSTEM and Administrators.
      describe('work folder for archives (#92)', () => {
        async function dbWithStaging(value: string | null): Promise<string> {
          const dataDir = await emptyServiceDb();
          const { default: Database } = await import('better-sqlite3');
          const db = new Database(join(dataDir, 'syncvault.db'));
          if (value !== null) {
            db.prepare('INSERT INTO settings VALUES (?, ?)').run('backup_staging_dir', value);
          }
          db.close();
          return dataDir;
        }

        it('treats the stored work folder like a job folder', async () => {
          await dbWithStaging('D:\\SyncVault-Temp');
          mockExecFileSync.mockClear();

          await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(3);
          expect(consoleErrors.join('\n')).toContain('D:\\SyncVault-Temp');
          expect(execCalls().some((c) => c.args.includes('obj='))).toBe(false);
        });

        it('leaves an unset work folder (the data dir default) alone', async () => {
          await dbWithStaging('');
          let running = true;
          mockExecFileSync.mockImplementation(
            fakeWindowsTools(() => (running ? 'Running' : 'Stopped'), {
              onNet: (args) => {
                running = args[0] === 'start';
              },
            }),
          );

          await runCommand(['service', 'reconfigure']);

          expect(mockExit).not.toHaveBeenCalled();
        });

        afterEach(() => {
          vetHook.verdict = null;
        });

        it('grants the service account the existing locked SyncVault folder, /L and never /T', async () => {
          const work = join(tmp, 'work');
          const lock = join(work, 'SyncVault');
          mkdirSync(lock, { recursive: true });
          await dbWithStaging(work);
          vetHook.verdict = () => null;
          let granted = false;
          const sid = serviceSid();
          mockExecFileSync.mockImplementation(
            (file: string, args?: readonly string[], o?: { env?: Record<string, string> }) => {
              const list = (args ?? []).map(String);
              if (/icacls\.exe$/i.test(file) && list[0] === lock && list[1] === '/grant')
                granted = true;
              return fakeWindowsTools('Running', {
                acl: (target) =>
                  target === lock
                    ? 'OWNER S-1-5-18\r\nPROTECTED True\r\nACE S-1-5-18 Allow 2032127 0 3\r\n' +
                      'ACE S-1-5-32-544 Allow 2032127 0 3\r\n' +
                      (granted ? 'ACE ' + sid + ' Allow 1245631 0 3\r\n' : '')
                    : undefined,
              })(file, args, o);
            },
          );
          mockExecFileSync.mockClear();

          await runCommand(['service', 'reconfigure']).catch(() => undefined);

          const grant = execCalls().find(
            (c) => /icacls\.exe$/i.test(c.file) && c.args[0] === lock && c.args[1] === '/grant',
          );
          expect(grant, 'no grant on the locked folder').toBeDefined();
          expect(grant?.args).toContain('/L');
          expect(grant?.args).not.toContain('/T');
          expect(grant?.args.some((a) => /^\*S-1-5-80-[\d-]+:\(OI\)\(CI\)M$/.test(a))).toBe(true);
          // Granted and verified: the locked folder does not block the switch.
          expect(consoleErrors.join('\n')).not.toContain(
            `needs a grant by its owner (SyncVault app): ${lock}`,
          );
        });

        // A user who owns the work folder swaps it for a junction to an
        // admin-owned folder (e.g. C:\\Program Files): the lock folder then
        // passes the owner check. The whole chain must be vetted first.
        it('never grants a locked folder whose path fails the grant vet', async () => {
          const work = join(tmp, 'work');
          const lock = join(work, 'SyncVault');
          mkdirSync(lock, { recursive: true });
          await dbWithStaging(work);
          vetHook.verdict = (folder) => (folder === lock ? 'user-owned' : null);
          mockExecFileSync.mockImplementation(
            fakeWindowsTools('Running', {
              acl: (target) =>
                target === lock
                  ? 'OWNER S-1-5-32-544\r\nPROTECTED True\r\nACE S-1-5-32-544 Allow 2032127 0 3\r\n'
                  : undefined,
            }),
          );
          mockExecFileSync.mockClear();

          await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(3);
          expect(consoleErrors.join('\n')).toContain(lock);
          expect(execCalls().some((c) => /icacls\.exe$/i.test(c.file) && c.args[0] === lock)).toBe(
            false,
          );
        });

        it('takes the grant back when the ACL is not private to the service afterwards', async () => {
          const work = join(tmp, 'work');
          const lock = join(work, 'SyncVault');
          mkdirSync(lock, { recursive: true });
          await dbWithStaging(work);
          vetHook.verdict = () => null;
          let granted = false;
          const sid = serviceSid();
          mockExecFileSync.mockImplementation(
            (file: string, args?: readonly string[], o?: { env?: Record<string, string> }) => {
              const list = (args ?? []).map(String);
              if (/icacls\.exe$/i.test(file) && list[0] === lock && list[1] === '/grant')
                granted = true;
              return fakeWindowsTools('Running', {
                // Clean before the grant; a foreign ACE shows up with it
                // (an inherited one, say) — the check afterwards fails.
                acl: (target) =>
                  target === lock
                    ? 'OWNER S-1-5-18\r\nPROTECTED True\r\nACE S-1-5-18 Allow 2032127 0 3\r\n' +
                      (granted
                        ? 'ACE S-1-5-32-545 Allow 1179817 0 3\r\nACE ' +
                          sid +
                          ' Allow 1245631 0 3\r\n'
                        : '')
                    : undefined,
              })(file, args, o);
            },
          );
          mockExecFileSync.mockClear();

          await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(3);
          const revoke = execCalls().find(
            (c) => /icacls\.exe$/i.test(c.file) && c.args[0] === lock && c.args[1] === '/remove:g',
          );
          expect(revoke, 'the grant was not taken back').toBeDefined();
          expect(revoke?.args).toContain('/L');
        });

        // Security follow-up to #92: the work folder itself is vetted too,
        // a relative stored value is refused, and the ACL is read BEFORE the
        // grant — nothing is granted unless only SYSTEM, Administrators and
        // the service account are in it.
        const cleanLockAcl =
          'OWNER S-1-5-18\r\nPROTECTED True\r\nACE S-1-5-18 Allow 2032127 0 3\r\n' +
          'ACE S-1-5-32-544 Allow 2032127 0 3\r\n';
        function icaclsOn(target: string): boolean {
          return execCalls().some((c) => /icacls\.exe$/i.test(c.file) && c.args[0] === target);
        }

        it.each([
          ['user-owned', 'a work folder owned by a standard user'],
          ['link', 'a work folder that is a link'],
          ['link-in-path', 'a link on the path to the work folder'],
        ] as const)('refuses %s (%s) with no icacls call', async (verdict, _label) => {
          const work = join(tmp, 'work');
          const lock = join(work, 'SyncVault');
          mkdirSync(lock, { recursive: true });
          await dbWithStaging(work);
          vetHook.verdict = (folder) => (folder === work ? verdict : null);
          mockExecFileSync.mockImplementation(
            fakeWindowsTools('Running', {
              acl: (target) => (target === lock ? cleanLockAcl : undefined),
            }),
          );
          mockExecFileSync.mockClear();

          await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(3);
          expect(consoleErrors.join('\n')).toContain(work);
          expect(icaclsOn(lock)).toBe(false);
          expect(icaclsOn(work)).toBe(false);
        });

        it('refuses a relative stored work folder with no icacls call', async () => {
          await dbWithStaging('archive-temp');
          vetHook.verdict = () => null;
          mockExecFileSync.mockImplementation(fakeWindowsTools('Running'));
          mockExecFileSync.mockClear();

          await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(3);
          expect(consoleErrors.join('\n')).toContain('archive-temp');
          expect(
            execCalls().some(
              (c) => /icacls\.exe$/i.test(c.file) && String(c.args[0]).includes('archive-temp'),
            ),
          ).toBe(false);
        });

        it('never grants a locked folder whose ACL already lets someone else in', async () => {
          const work = join(tmp, 'work');
          const lock = join(work, 'SyncVault');
          mkdirSync(lock, { recursive: true });
          await dbWithStaging(work);
          vetHook.verdict = () => null;
          mockExecFileSync.mockImplementation(
            fakeWindowsTools('Running', {
              acl: (target) =>
                target === lock
                  ? cleanLockAcl + 'ACE S-1-5-21-1-2-3-1001 Allow 1245631 0 3\r\n'
                  : undefined,
            }),
          );
          mockExecFileSync.mockClear();

          await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(3);
          expect(consoleErrors.join('\n')).toContain(lock);
          expect(icaclsOn(lock)).toBe(false);
        });

        it("blocks the switch when the locked folder is not SyncVault's own", async () => {
          const work = join(tmp, 'work');
          const lock = join(work, 'SyncVault');
          mkdirSync(lock, { recursive: true });
          await dbWithStaging(work);
          // The work folder passes its vet; the lock folder's owner blocks.
          vetHook.verdict = () => null;
          mockExecFileSync.mockImplementation(
            fakeWindowsTools('Running', {
              acl: (target) =>
                target === lock ? 'OWNER S-1-5-21-1-2-3-1001\r\nPROTECTED True\r\n' : undefined,
            }),
          );
          mockExecFileSync.mockClear();

          await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(3);
          expect(consoleErrors.join('\n')).toContain(lock);
          expect(execCalls().some((c) => /icacls\.exe$/i.test(c.file) && c.args[0] === lock)).toBe(
            false,
          );
        });
      });

      // Review 2026-11-12 #189: the remedy for a user-owned data dir is pasted
      // into an elevated prompt — its recursive walk must not follow links.
      it('reconfigure prints an ownership remedy that does not follow junctions', async () => {
        const dataDir = await emptyServiceDb();
        // Only the data dir itself: its parents pass the #62 ancestor vet.
        mockExecFileSync.mockImplementation(
          fakeWindowsTools('Running', {
            acl: (target) =>
              target === dataDir ? 'OWNER S-1-5-21-1-2-3-1001\r\nPROTECTED True\r\n' : undefined,
          }),
        );

        await expect(runCommand(['service', 'reconfigure'])).rejects.toThrow('process.exit');

        expect(mockExit).toHaveBeenCalledWith(1);
        const text = consoleErrors.join('\n');
        expect(text).toContain(`icacls "${dataDir}" /setowner *S-1-5-32-544 /T /C /L`);
      });

      // F2: the registration names <data>\logs\winsw as winsw's logpath; on
      // the not-ready path nothing created it and winsw refused to start
      // (VM-proven DirectoryNotFoundException).
      it('install on the not-ready path creates the winsw log folder before starting', async () => {
        const { default: Database } = await import('better-sqlite3');
        const dataDir = join(tmp, 'data');
        mkdirSync(dataDir, { recursive: true });
        const db = new Database(join(dataDir, 'syncvault.db'));
        db.exec(
          'CREATE TABLE jobs (source TEXT, destination TEXT); ' +
            'CREATE TABLE workflows (steps_json TEXT); ' +
            'CREATE TABLE settings (key TEXT, value TEXT);',
        );
        db.prepare('INSERT INTO jobs VALUES (?, ?)').run(
          JSON.stringify({ type: 'local', path: 'C:\\Users\\m\\Docs' }),
          JSON.stringify({ type: 'local', path: 'E:\\Backup' }),
        );
        db.close();
        nodeWindowsLifecycle.length = 0;
        let logsAtStart: boolean | null = null;
        const origStart = nodeWindowsLifecycle.push.bind(nodeWindowsLifecycle);
        nodeWindowsLifecycle.push = (...items: string[]): number => {
          if (items.includes('start')) logsAtStart = existsSync(join(dataDir, 'logs', 'winsw'));
          return origStart(...items);
        };
        try {
          await runCommand(['service', 'install']);
        } finally {
          // An own `push` property would make later toEqual() checks fail.
          Reflect.deleteProperty(nodeWindowsLifecycle, 'push');
        }
        expect(logsAtStart).toBe(true);
        expect(mockExit).not.toHaveBeenCalled();
        // And it does not claim the virtual account when it started as LocalSystem.
        expect(consoleErrors.join('\n')).toMatch(/as LocalSystem for now/);
      });

      it('install names the account it really used when the start fails', async () => {
        const { default: Database } = await import('better-sqlite3');
        const dataDir = join(tmp, 'data');
        mkdirSync(dataDir, { recursive: true });
        const db = new Database(join(dataDir, 'syncvault.db'));
        db.exec(
          'CREATE TABLE jobs (source TEXT, destination TEXT); ' +
            'CREATE TABLE workflows (steps_json TEXT); ' +
            'CREATE TABLE settings (key TEXT, value TEXT);',
        );
        db.prepare('INSERT INTO jobs VALUES (?, ?)').run(
          JSON.stringify({ type: 'local', path: 'C:\\Users\\m\\Docs' }),
          JSON.stringify({ type: 'local', path: 'E:\\Backup' }),
        );
        db.close();
        healthAnswers(false);

        await expect(runCommand(['service', 'install'])).rejects.toThrow('process.exit');

        expect(mockExit).toHaveBeenCalledWith(EXIT_INSTALL_NOT_RUNNING);
        expect(consoleErrors.join('\n')).toMatch(/did not start as LocalSystem/);
        expect(consoleErrors.join('\n')).not.toMatch(/NT SERVICE/);
      });

      // F6: `service install` over a service that already runs as the virtual
      // account re-registers it (as LocalSystem) — and must switch it back even
      // when a job folder is not ready, instead of downgrading it.
      it('install keeps an existing virtual service virtual, even with folders not ready', async () => {
        const { default: Database } = await import('better-sqlite3');
        const dataDir = join(tmp, 'data');
        mkdirSync(dataDir, { recursive: true });
        const db = new Database(join(dataDir, 'syncvault.db'));
        db.exec(
          'CREATE TABLE jobs (source TEXT, destination TEXT); ' +
            'CREATE TABLE workflows (steps_json TEXT); ' +
            'CREATE TABLE settings (key TEXT, value TEXT);',
        );
        db.prepare('INSERT INTO jobs VALUES (?, ?)').run(
          JSON.stringify({ type: 'local', path: 'C:\\Users\\m\\Docs' }),
          JSON.stringify({ type: 'local', path: 'E:\\Backup' }),
        );
        db.close();
        mockExecFileSync.mockImplementation(
          fakeWindowsTools('Running', { account: 'NT SERVICE\\syncvault.exe' }),
        );
        nodeWindowsInstallEvents.length = 0;
        nodeWindowsInstallEvents.push('alreadyinstalled', 'install');
        mockExecFileSync.mockClear();

        await runCommand(['service', 'install']);

        expect(mockExit).not.toHaveBeenCalled();
        const accountCalls = execCalls().filter((c) => c.args.includes('obj='));
        expect(accountCalls.at(-1)?.args).toContain('NT SERVICE\\syncvault.exe');
        expect(consoleErrors.join('\n')).not.toMatch(/as LocalSystem for now/);
      });

      // SEC-6: never one start as LocalSystem.
      it('switches the service to NT SERVICE\\syncvault.exe before starting it', async () => {
        mockExecFileSync.mockClear();
        await runCommand(['service', 'install']);
        expect(mockExit).not.toHaveBeenCalled();
        const scConfig = mockExecFileSync.mock.calls.findIndex(
          ([, args]) => Array.isArray(args) && args[0] === 'config' && args.includes('obj='),
        );
        expect(scConfig, 'no sc config obj= call').toBeGreaterThan(-1);
        expect(mockExecFileSync.mock.calls[scConfig]?.[1]).toContain('NT SERVICE\\syncvault.exe');
        // Found in the Windows 11 VM: sc.exe refused `password= ""` for the
        // virtual account. The documented form (no password argument) goes first.
        expect(mockExecFileSync.mock.calls[scConfig]?.[1]).not.toContain('password=');
        const start = nodeWindowsLifecycle.indexOf('start');
        expect(start).toBeGreaterThan(-1);
      });

      it('passes windowsServiceOptions(scriptPath) — including the resources env entry — to new nw.Service', async () => {
        await runCommand(['service', 'install']);

        expect(nodeWindowsServiceCalls).toHaveLength(1);
        // The whole point of S5: an operator who never touches an
        // environment variable still gets a working default-format
        // Sicherung in service mode.
        expect(nodeWindowsServiceCalls[0]?.env).toEqual([
          { name: 'SYNCVAULT_RESOURCES_DIR', value: resourcesDir },
          // F11: the data dir this install prepared is the one the service uses.
          { name: 'SYNCVAULT_DATA_DIR', value: join(tmp, 'data') },
        ]);
        // And not JUST the env entry — the whole options object has to be
        // what `windowsServiceOptions` computes, not a hand-rolled subset
        // that happens to also carry an `env` field.
        expect(nodeWindowsServiceCalls[0]).toEqual(windowsServiceOptions(scriptPath));
      });

      // Review 2026-11-12 #61: a script in a folder a standard user can change
      // is not registered — the bundled one is, and the admin is told.
      it('registers the bundled service-main when the override folder is not trusted', async () => {
        serviceMainOverride.trust = () => false;
        try {
          await runCommand(['service', 'install']).catch(() => undefined);
        } finally {
          serviceMainOverride.trust = () => true;
        }
        expect(nodeWindowsServiceCalls[0]?.script).not.toBe(scriptPath);
        expect(nodeWindowsServiceCalls[0]?.script).toMatch(/service-main\.js$/);
        expect(consoleErrors.join('\n')).toMatch(/Ignoring SYNCVAULT_SERVICE_MAIN/);
      });

      // DEFECT 2 — found by running the signed 0.9.0 installer in a Windows 11
      // VM, not by any test in this repo. `svc.install()` crashed with
      // `ENOTDIR, not a directory` because node-windows creates its `daemon`
      // folder next to the service script, and in a packaged install that
      // script is inside `app.asar` — a file. Reverting the
      // `service.directory(...)` call in `createWindowsService` puts the mode
      // back to "cannot work in ANY packaged install".
      it('redirects the node-windows daemon directory out of app.asar', async () => {
        const asarScript = join(
          tmp,
          'resources',
          'app.asar',
          'node_modules',
          '@syncvault',
          'service',
          'dist',
          'service-main.js',
        );
        process.env['SYNCVAULT_SERVICE_MAIN'] = asarScript;

        await runCommand(['service', 'install']);

        expect(nodeWindowsDirectoryCalls).toEqual([resourcesDir]);
        // …and the winsw working directory travels with it, instead of
        // pointing at whatever cwd the admin happened to install from.
        expect(nodeWindowsServiceCalls[0]?.workingDirectory).toBe(resourcesDir);
      });

      it('leaves node-windows alone for a dev checkout, where the script is a real file', async () => {
        await runCommand(['service', 'install']);

        expect(nodeWindowsDirectoryCalls).toEqual([]);
        // WP9: never the installing cwd — the service's own data dir.
        expect(nodeWindowsServiceCalls[0]?.workingDirectory).toBe(join(tmp, 'data'));
      });

      // The install would otherwise report success over a machine with no
      // service: node-windows registers the service by shelling out to
      // `bin/elevate/elevate.cmd`, which (a) cannot be executed from inside
      // app.asar by cmd.exe and (b) is fire-and-forget, so its own callback
      // ignores the failure. Patching the CJS exports object is what makes
      // that command run — and its errors visible — at all.
      // SVC-12 (review 2026-10-03): `svc.start()` is fire-and-forget, so an
      // install whose service then failed to start exited 0 with "installed".
      describe('start confirmation and refresh (SVC-12)', () => {
        function scmSays(state: string): void {
          mockExecFileSync.mockImplementation(fakeWindowsTools(state));
        }

        beforeEach(() => {
          nodeWindowsInstallEvents.length = 0;
          nodeWindowsLifecycle.length = 0;
        });

        afterEach(() => {
          mockExecFileSync.mockReset();
        });

        it('reports success only once the SCM says the service is running', async () => {
          scmSays('Running');
          await runCommand(['service', 'install']);
          expect(consoleLogs.join('\n')).toMatch(/running/i);
          expect(mockExit).not.toHaveBeenCalled();
        });

        it('exits non-zero when the service is not there after start', async () => {
          scmSays('');
          await expect(runCommand(['service', 'install'])).rejects.toThrow('process.exit');
          // Review B3: registered, not running — its own code.
          expect(mockExit).toHaveBeenCalledWith(EXIT_INSTALL_NOT_RUNNING);
          expect(consoleErrors.join('\n')).toMatch(/did not start/i);
        });

        it('re-registers an already installed service so its paths are current', async () => {
          scmSays('Running');
          nodeWindowsInstallEvents.push('alreadyinstalled', 'install');
          await runCommand(['service', 'install']);
          // The LocalSystem service it replaced is started (and confirmed) by
          // reconfigure, where a failed start still rolls back (#5).
          expect(nodeWindowsLifecycle).toEqual(['install', 'uninstall', 'install']);
          expect(execCalls().some((c) => /net\.exe$/i.test(c.file) && c.args[0] === 'start')).toBe(
            true,
          );
          expect(consoleLogs.join('\n')).toMatch(/Service is running/);
        });
      });

      // SEC-21: never resolve system tools through the current directory.
      it('queries the SCM through absolute System32 paths', async () => {
        await runCommand(['service', 'install']);
        const files = mockExecFileSync.mock.calls.map((c) => String(c[0]));
        expect(files.length).toBeGreaterThan(0);
        for (const f of files) {
          expect(f).toMatch(/^[A-Za-z]:\\.*\\System32\\/i);
        }
      });

      it('replaces node-windows own fire-and-forget elevate before installing', async () => {
        await runCommand(['service', 'install']);

        expect(nodeWindowsCjs.elevate).not.toBe(originalElevate);
        expect(typeof nodeWindowsCjs.elevate).toBe('function');
      });

      // Field feedback 2026-12 (WP7): the desktop app holds 7432 and keeps
      // its own jobs; `service install` refuses while it runs, takes its jobs
      // over on request and pairs the user who installed.
      describe('desktop app hand-over (WP7)', () => {
        const SID = 'S-1-5-21-11-22-33-1001';
        const TOKEN = 'wp7-install-token';
        const savedSteps = { ...installSteps };
        const savedPrompt = { ...cliPrompt };
        let pairCalls: Array<{ sid: string; name?: string }>;
        let migrated: DesktopConfig[];
        let pairResult: number;
        let appDbFile: string;
        let migrateNotAllowed: string[];
        let migrateErrors: string[];

        /** /health as `mode`; the identity challenge answered with the service token. */
        function listener(mode: 'app' | 'service'): void {
          mockFetch.mockImplementation((input: string) => {
            const url = new URL(String(input));
            if (url.pathname === '/health') {
              return Promise.resolve(jsonResponse(200, { status: 'ok', mode, uptime: 0 }));
            }
            if (url.pathname === '/auth/challenge') {
              const nonce = url.searchParams.get('nonce') ?? '';
              return Promise.resolve(jsonResponse(200, { mac: challengeMac(TOKEN, nonce) }));
            }
            return Promise.reject(new TypeError('fetch failed'));
          });
        }

        /** The desktop app's database of the installing user, with one job. */
        function desktopAppWithJob(): void {
          const appDir = join(tmp, 'appdata', '@syncvault', 'app');
          mkdirSync(appDir, { recursive: true });
          appDbFile = join(appDir, 'syncvault.db');
          const db = createDatabase(appDbFile);
          new JobRepository(db).create({
            name: 'Praxisdaten',
            description: '',
            type: JobType.Backup,
            source: { type: 'local', path: 'D:\\praxisdaten' },
            destination: { type: 'local', path: 'M:\\' },
            triggers: [],
            filters: {},
            options: { conflictStrategy: ConflictStrategy.NewerWins, deleteOrphans: false },
            enabled: true,
          });
          db.close();
        }

        beforeEach(() => {
          process.env['SYNCVAULT_TOKEN'] = TOKEN;
          process.env['APPDATA'] = join(tmp, 'appdata');
          listener('service');
          const base = fakeWindowsTools('Running');
          mockExecFileSync.mockImplementation(
            (
              file: string,
              args?: readonly string[],
              opts?: { env?: Record<string, string | undefined> },
            ) =>
              /whoami\.exe$/i.test(String(file))
                ? `"PRAXIS\\admin","${SID}"\r\n`
                : base(file, args, opts),
          );
          nodeWindowsLifecycle.length = 0;
          pairCalls = [];
          migrated = [];
          pairResult = 0;
          migrateNotAllowed = [];
          migrateErrors = [];
          installSteps.pair = (sid, name) => {
            pairCalls.push({ sid, ...(name !== undefined ? { name } : {}) });
            return Promise.resolve(pairResult);
          };
          installSteps.migrate = (config) => {
            migrated.push(config);
            return Promise.resolve({
              jobs: { imported: config.jobs.length, skipped: 0, failed: 0 },
              workflows: { imported: 0, skipped: 0, failed: 0 },
              allowlistAdded: [],
              allowlistRefused: [],
              foldersAdded: [],
              notAllowed: migrateNotAllowed,
              errors: migrateErrors,
            } satisfies MigrationResult);
          };
          cliPrompt.interactive = () => false;
          cliPrompt.ask = () => Promise.reject(new Error('no prompt expected'));
        });

        afterEach(() => {
          delete process.env['SYNCVAULT_TOKEN'];
          delete process.env['APPDATA'];
          Object.assign(installSteps, savedSteps);
          Object.assign(cliPrompt, savedPrompt);
        });

        it('refuses while the desktop app answers on 7432 — also with --force', async () => {
          listener('app');

          await expect(runCommand(['service', 'install', '--force'])).rejects.toThrow(
            'process.exit',
          );

          expect(mockExit).toHaveBeenCalledWith(1);
          expect(nodeWindowsLifecycle).toEqual([]);
          expect(consoleErrors.join('\n')).toMatch(/desktop app.*Beenden/s);
        });

        it('asks on a console when the app has jobs, and takes them over on "y"', async () => {
          desktopAppWithJob();
          const questions: string[] = [];
          cliPrompt.interactive = () => true;
          cliPrompt.ask = (q) => {
            questions.push(q);
            return Promise.resolve('y');
          };

          await runCommand(['service', 'install']);

          expect(questions).toHaveLength(1);
          expect(questions[0]).toMatch(/1 job/);
          expect(migrated.map((c) => c.jobs.map((j) => j.name))).toEqual([['Praxisdaten']]);
          const out = consoleLogs.join('\n');
          expect(out).toMatch(/Migrated:\s+1 job\(s\)/);
          expect(mockExit).not.toHaveBeenCalled();
        });

        // Review B3/B4: a migrated job whose folder the service may not use
        // fails silently — the install is running but INCOMPLETE, said by its
        // own exit code after the summary and the pairing.
        it('ends "running but incomplete" when a migrated folder is not allowed', async () => {
          desktopAppWithJob();
          migrateNotAllowed = ['D:\\praxisdaten'];

          await expect(
            runCommand(['service', 'install', '--migrate-desktop-jobs']),
          ).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(EXIT_INSTALL_INCOMPLETE);
          const out = consoleLogs.join('\n');
          expect(out).toContain('syncvault allow "D:\\praxisdaten"');
          expect(out).toMatch(/Summary/);
          expect(pairCalls).toHaveLength(1);
        });

        // Review B5: a failed migration step is reported; pairing and the
        // summary still happen.
        it('pairs and prints the summary when a migration step failed', async () => {
          desktopAppWithJob();
          migrateErrors = ["taking the app's folder list over: boom"];

          await expect(
            runCommand(['service', 'install', '--migrate-desktop-jobs']),
          ).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(EXIT_INSTALL_INCOMPLETE);
          expect(pairCalls).toHaveLength(1);
          expect(consoleLogs.join('\n')).toMatch(/Failed:.*boom/);
        });

        it('pairs and prints the summary when the migration throws', async () => {
          desktopAppWithJob();
          installSteps.migrate = () => Promise.reject(new Error('kaputt'));

          await expect(
            runCommand(['service', 'install', '--migrate-desktop-jobs']),
          ).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(EXIT_INSTALL_INCOMPLETE);
          expect(pairCalls).toHaveLength(1);
          expect(consoleLogs.join('\n')).toMatch(/Failed:.*kaputt/);
        });

        it("names the folders the migration allowed from the app's list", async () => {
          desktopAppWithJob();
          installSteps.migrate = (config) =>
            Promise.resolve({
              jobs: { imported: config.jobs.length, skipped: 0, failed: 0 },
              workflows: { imported: 0, skipped: 0, failed: 0 },
              allowlistAdded: [],
              allowlistRefused: [],
              foldersAdded: ['C:\\Users\\m\\Documents\\Praxis'],
              notAllowed: [],
              errors: [],
            });

          await runCommand(['service', 'install', '--migrate-desktop-jobs']);

          expect(mockExit).not.toHaveBeenCalled();
          expect(consoleLogs.join('\n')).toContain('C:\\Users\\m\\Documents\\Praxis');
        });

        it('takes nothing over on "n" (the default)', async () => {
          desktopAppWithJob();
          cliPrompt.interactive = () => true;
          cliPrompt.ask = () => Promise.resolve('');

          await runCommand(['service', 'install']);

          expect(migrated).toEqual([]);
        });

        it('never asks without a console — it says how to take the jobs over', async () => {
          desktopAppWithJob();

          await runCommand(['service', 'install']);

          expect(migrated).toEqual([]);
          expect(consoleLogs.join('\n')).toContain('--migrate-desktop-jobs');
        });

        it('--migrate-desktop-jobs takes them over without asking', async () => {
          desktopAppWithJob();

          await runCommand(['service', 'install', '--migrate-desktop-jobs']);

          expect(migrated).toHaveLength(1);
          expect(migrated[0]?.dbPath).toBe(appDbFile);
        });

        it('--migrate-desktop-jobs=<path> reads that file', async () => {
          desktopAppWithJob();
          // A foreign database is read only from the import folder (T3).
          const saved = { ...foreignDbImport };
          Object.assign(foreignDbImport, {
            programData: () => join(tmp, 'programdata'),
            prepare: (d: string) => mkdirSync(d, { recursive: true }),
            facts: async () => ({ adminOwned: true, reparsePoint: false }),
            win32: false,
          });
          const other = join(tmp, 'programdata', 'SyncVault-import', 'elsewhere.db');
          try {
            mkdirSync(join(other, '..'), { recursive: true });
            renameSync(appDbFile, other);
            await runCommand(['service', 'install', `--migrate-desktop-jobs=${other}`]);
          } finally {
            Object.assign(foreignDbImport, saved);
          }

          expect(migrated[0]?.dbPath).toBe(other);
        });

        it('refuses an unreadable app database before anything is installed', async () => {
          await expect(
            runCommand(['service', 'install', `--migrate-desktop-jobs=${join(tmp, 'none.db')}`]),
          ).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(1);
          expect(nodeWindowsLifecycle).toEqual([]);
        });

        it('pairs the user who ran the elevated prompt (whoami SID)', async () => {
          await runCommand(['service', 'install']);

          expect(pairCalls).toEqual([{ sid: SID, name: 'PRAXIS\\admin' }]);
          expect(consoleLogs.join('\n')).toMatch(/Paired:\s+PRAXIS\\admin/);
        });

        it('--no-pair pairs nobody', async () => {
          await runCommand(['service', 'install', '--no-pair']);

          expect(pairCalls).toEqual([]);
        });

        it('a failed pairing leaves the install successful and prints the command', async () => {
          pairResult = 1;

          await runCommand(['service', 'install']);

          expect(mockExit).not.toHaveBeenCalled();
          expect(consoleLogs.join('\n')).toContain(`syncvault service pair --user-sid ${SID}`);
        });

        it('pairs nobody and migrates nothing when the service cannot prove its identity', async () => {
          desktopAppWithJob();
          // Health answers as the service, the challenge does not.
          mockFetch.mockImplementation((input: string) =>
            String(input).endsWith('/health')
              ? Promise.resolve(jsonResponse(200, { status: 'ok', mode: 'service', uptime: 0 }))
              : Promise.resolve(jsonResponse(200, { mac: 'wrong' })),
          );

          await expect(
            runCommand(['service', 'install', '--migrate-desktop-jobs']),
          ).rejects.toThrow('process.exit');

          expect(mockExit).toHaveBeenCalledWith(EXIT_INSTALL_INCOMPLETE);
          expect(pairCalls).toEqual([]);
          expect(migrated).toEqual([]);
          expect(consoleLogs.join('\n')).toContain('--migrate-desktop-jobs');
        });
      });
    });
  });

  // ── export ─────────────────────────────────────────────────────

  // ── import ─────────────────────────────────────────────────────

  describe('import', () => {
    it('should handle non-existent file', async () => {
      await expect(runCommand(['import', '/nonexistent/file.json'])).rejects.toThrow(
        'process.exit',
      );

      const output = consoleErrors.join('\n');
      expect(output).toContain('Could not read file');
    });
  });

  // ── completion ─────────────────────────────────────────────────

  describe('completion', () => {
    it('should output a bash completion script', async () => {
      await runCommand(['completion', 'bash']);
      const output = consoleLogs.join('\n');
      expect(output).toContain('_syncvault()');
      expect(output).toContain('complete -F _syncvault syncvault');
    });

    it('should output a zsh completion script', async () => {
      await runCommand(['completion', 'zsh']);
      const output = consoleLogs.join('\n');
      expect(output).toContain('compdef _syncvault syncvault');
    });

    it('should output a PowerShell completion script', async () => {
      await runCommand(['completion', 'powershell']);
      const output = consoleLogs.join('\n');
      expect(output).toContain('Register-ArgumentCompleter');
    });

    it('should exit with error for unknown shell', async () => {
      await expect(runCommand(['completion', 'fish'])).rejects.toThrow('process.exit');
      const output = consoleErrors.join('\n');
      expect(output).toContain('Unsupported shell');
    });
  });

  // ── connection errors ──────────────────────────────────────────

  describe('connection errors', () => {
    it('should exit with code 2 when service is unreachable', async () => {
      const connError = new TypeError('fetch failed');
      mockFetch.mockRejectedValueOnce(connError);

      await expect(runCommand(['status'])).rejects.toThrow('process.exit');

      expect(mockExit).toHaveBeenCalledWith(2);
    });

    it('should exit with code 2 for ECONNREFUSED errors', async () => {
      mockFetch.mockRejectedValueOnce(new Error('ECONNREFUSED 127.0.0.1:7432'));

      await expect(runCommand(['status'])).rejects.toThrow('process.exit');

      expect(mockExit).toHaveBeenCalledWith(2);
    });

    it('should exit with code 2 when error cause contains ECONNREFUSED', async () => {
      const err = Object.assign(new Error('fetch failed'), {
        cause: new Error('ECONNREFUSED 127.0.0.1:7432'),
      });
      mockFetch.mockRejectedValueOnce(err);

      await expect(runCommand(['status'])).rejects.toThrow('process.exit');

      expect(mockExit).toHaveBeenCalledWith(2);
    });

    it('should return error message for non-connection errors from fetch', async () => {
      // A generic error that is NOT a connection error → apiFetch returns { error }
      // and the command calls process.exit(1)
      mockFetch.mockRejectedValueOnce(new Error('some generic error'));

      await expect(runCommand(['list'])).rejects.toThrow('process.exit');
    });
  });

  // ── list (non-local / disabled jobs) ──────────────────────────

  describe('list (non-local and disabled)', () => {
    // A job stored with a removed location type (FTP / SFTP) comes from the
    // API as `{ type: 'unsupported', adapter }`: the list names it as such.
    it('labels a stored ftp location as unsupported, naming the old type', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          data: [
            {
              id: 'ftp-job-1234-5678-0000',
              name: 'FTP Backup',
              type: 'backup',
              enabled: true,
              source: { type: 'unsupported', adapter: 'ftp' },
              destination: { type: 'local', path: 'D:\\backup' },
              createdAt: Date.now(),
            },
          ],
        }),
      );

      await runCommand(['list']);

      const output = consoleLogs.join('\n');
      expect(output).toContain('FTP Backup');
      expect(output).toContain('unsupported (ftp)');
    });

    it('should display fallback type when host is missing', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          data: [
            {
              id: 's3-job-1234-5678-0000',
              name: 'S3 Backup',
              type: 'backup',
              enabled: false,
              source: { type: 's3' },
              destination: { type: 's3' },
              createdAt: Date.now(),
            },
          ],
        }),
      );

      await runCommand(['list']);

      const output = consoleLogs.join('\n');
      expect(output).toContain('S3 Backup');
      // enabled=false should show 'no'
      expect(output).toContain('no');
    });
  });

  // ── export (--output) ──────────────────────────────────────────

  // Review 2026-11-12 #101: export left out every workflow (every Sicherung)
  // and said "Exported 2 job(s)"; a second import created every job again.
  describe('export / import of jobs and workflows (#101)', () => {
    let tmpFile: string;
    const posts: Array<{ url: string; body: unknown }> = [];

    const job = {
      id: 'j1',
      name: 'My Job',
      type: 'mirror',
      enabled: true,
      source: { type: 'local', path: '/src' },
      destination: { type: 'local', path: '/dst' },
    };
    const workflow = {
      id: 'w1',
      name: 'Nightly Sicherung',
      description: '',
      steps: [{ id: 's1', type: 'source', config: { paths: ['/src'] } }],
      edges: [],
      triggers: [],
      enabled: true,
      createdAt: '2026-01-01',
      updatedAt: '2026-01-02',
      legacyStepTypes: [],
    };

    /** Answers GET /api/jobs and /api/workflows; records every POST. */
    function api(opts: {
      jobs?: unknown[];
      workflows?: unknown[] | 'fail';
      postFails?: (url: string) => boolean;
    }): void {
      mockFetch.mockImplementation((input: string, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') {
          const body: unknown = JSON.parse(typeof init.body === 'string' ? init.body : 'null');
          posts.push({ url, body });
          return Promise.resolve(
            opts.postFails?.(url) === true
              ? jsonResponse(400, { error: 'Validation failed' })
              : jsonResponse(201, { data: { id: 'new' } }),
          );
        }
        if (url.endsWith('/api/jobs')) {
          return Promise.resolve(jsonResponse(200, { data: opts.jobs ?? [] }));
        }
        if (url.endsWith('/api/workflows')) {
          return Promise.resolve(
            opts.workflows === 'fail'
              ? jsonResponse(500, { error: 'boom' })
              : jsonResponse(200, { data: opts.workflows ?? [] }),
          );
        }
        return Promise.reject(new TypeError('fetch failed'));
      });
    }

    beforeEach(() => {
      tmpFile = join(tmpdir(), `syncvault-export-${Date.now()}-${Math.random()}.json`);
      posts.length = 0;
    });

    afterEach(() => {
      try {
        unlinkSync(tmpFile);
      } catch {
        /* may already be gone */
      }
    });

    it('writes jobs AND workflows in a versioned file and counts both', async () => {
      api({ jobs: [job], workflows: [workflow] });

      await runCommand(['export', '--output', tmpFile]);

      const parsed = JSON.parse(readFileSync(tmpFile, 'utf8')) as {
        formatVersion: number;
        jobs: unknown[];
        workflows: unknown[];
      };
      expect(parsed.formatVersion).toBe(1);
      expect(parsed.jobs).toHaveLength(1);
      expect(parsed.workflows).toHaveLength(1);
      const out = consoleLogs.join('\n');
      expect(out).toContain('Exported 1 job(s) and 1 workflow(s) to');
      expect(out).toContain(tmpFile);
    });

    it('prints the same file to stdout without --output', async () => {
      api({ jobs: [job], workflows: [workflow] });

      await runCommand(['export']);

      const parsed = JSON.parse(consoleLogs.join('\n')) as { jobs: Array<{ name: string }> };
      expect(parsed.jobs[0]?.name).toBe('My Job');
    });

    it('never reports a partial export as success', async () => {
      api({ jobs: [job], workflows: 'fail' });

      await expect(runCommand(['export', '--output', tmpFile])).rejects.toThrow('process.exit');

      expect(mockExit).toHaveBeenCalledWith(1);
      expect(consoleLogs.join('\n')).not.toContain('Exported');
      expect(existsSync(tmpFile)).toBe(false);
    });

    it('imports workflows with only the fields the server creates them from', async () => {
      writeFileSync(
        tmpFile,
        JSON.stringify({ formatVersion: 1, jobs: [job], workflows: [workflow] }),
        'utf-8',
      );
      api({});

      await runCommand(['import', tmpFile]);

      const wf = posts.find((p) => p.url.endsWith('/api/workflows'));
      expect(wf?.body).toEqual({
        name: 'Nightly Sicherung',
        description: '',
        steps: workflow.steps,
        edges: [],
        triggers: [],
        enabled: true,
      });
      expect(posts.some((p) => p.url.endsWith('/api/jobs'))).toBe(true);
      expect(consoleLogs.join('\n')).toContain('Imported 1 job(s) and 1 workflow(s)');
    });

    it('skips what already exists by name, so a second import creates no duplicates', async () => {
      writeFileSync(
        tmpFile,
        JSON.stringify({ formatVersion: 1, jobs: [job], workflows: [workflow] }),
        'utf-8',
      );
      api({ jobs: [job], workflows: [workflow] });

      await runCommand(['import', tmpFile]);

      expect(posts).toHaveLength(0);
      expect(mockExit).not.toHaveBeenCalled();
      expect(consoleLogs.join('\n')).toContain('skipped (exists): "My Job"');
      expect(consoleLogs.join('\n')).toContain('skipped (exists): "Nightly Sicherung"');
    });

    it('--allow-duplicates imports them anyway', async () => {
      writeFileSync(tmpFile, JSON.stringify([job]), 'utf-8');
      api({ jobs: [job] });

      await runCommand(['import', tmpFile, '--allow-duplicates']);

      expect(posts).toHaveLength(1);
    });

    it('still reads a file from an older version (a bare array of jobs)', async () => {
      writeFileSync(tmpFile, JSON.stringify([{ name: 'Job A' }, { name: 'Job B' }]), 'utf-8');
      api({});

      await runCommand(['import', tmpFile]);

      expect(posts.filter((p) => p.url.endsWith('/api/jobs'))).toHaveLength(2);
      expect(consoleLogs.join('\n')).toContain('Imported 2 job(s) and 0 workflow(s)');
    });

    it('reports failures and exits with code 1', async () => {
      writeFileSync(tmpFile, JSON.stringify([{ name: 'Job A' }, { name: 'Job B' }]), 'utf-8');
      api({ postFails: () => true });

      await expect(runCommand(['import', tmpFile])).rejects.toThrow('process.exit');

      expect(consoleErrors.join('\n')).toContain('Validation failed');
      expect(consoleLogs.join('\n')).toContain('2 failed');
    });

    // Field feedback 2026-12: an export from before the FTP / SFTP removal.
    // The service refuses that entry with a sentence naming the type (see
    // job-routes.spec "exported FTP job entry"); the CLI prints it for that
    // entry, imports the others, and exits 1.
    it('imports the other entries when the service refuses an ftp job', async () => {
      const refusal =
        'The source type "ftp" is not supported (FTP and SFTP were removed). ' +
        'Choose a local folder or a mapped network drive.';
      const ftpJob = {
        name: 'Old FTP',
        type: 'backup',
        source: { type: 'ftp', host: 'h', port: 21, username: 'u', password: '***', path: '/' },
        destination: { type: 'local', path: '/dst' },
      };
      writeFileSync(
        tmpFile,
        JSON.stringify({ formatVersion: 1, jobs: [ftpJob, job], workflows: [workflow] }),
        'utf-8',
      );
      mockFetch.mockImplementation((input: string, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') {
          const body = JSON.parse(typeof init.body === 'string' ? init.body : 'null') as {
            source?: { type?: string };
          };
          posts.push({ url, body });
          return Promise.resolve(
            body.source?.type === 'ftp'
              ? jsonResponse(400, { error: refusal, code: 'adapter-not-wired', field: 'source' })
              : jsonResponse(201, { data: { id: 'new' } }),
          );
        }
        return Promise.resolve(jsonResponse(200, { data: [] }));
      });

      await expect(runCommand(['import', tmpFile])).rejects.toThrow('process.exit');

      expect(mockExit).toHaveBeenCalledWith(1);
      expect(consoleErrors.join('\n')).toContain(`Failed to import "Old FTP": ${refusal}`);
      expect(posts.filter((p) => p.url.endsWith('/api/jobs'))).toHaveLength(2);
      expect(posts.some((p) => p.url.endsWith('/api/workflows'))).toBe(true);
      const out = consoleLogs.join('\n');
      expect(out).toContain('Imported 1 job(s) and 1 workflow(s)');
      expect(out).toContain('1 failed');
    });

    it('rejects a file that is neither an export nor a job list', async () => {
      writeFileSync(tmpFile, JSON.stringify({ not: 'an export' }), 'utf-8');

      await expect(runCommand(['import', tmpFile])).rejects.toThrow('process.exit');

      expect(consoleErrors.join('\n')).toContain('not a SyncVault export');
    });

    it('rejects invalid JSON with exit code 1', async () => {
      writeFileSync(tmpFile, 'this is not json at all!!!', 'utf-8');

      await expect(runCommand(['import', tmpFile])).rejects.toThrow('process.exit');

      expect(consoleErrors.join('\n')).toContain('invalid JSON');
    });
  });

  // ── backup / restore ──────────────────────────────────────────

  describe('backup/restore commands', () => {
    it('registers backup and restore commands', () => {
      const program = createProgram();
      const names = program.commands.map((c) => c.name());
      expect(names).toContain('backup');
      expect(names).toContain('restore');
    });
  });

  // ── SVC-13: restore targets ───────────────────────────────────
  // `restore` always wrote the SERVICE database. Run unelevated it could
  // create `ProgramData\SyncVault` owned by the user — which the service then
  // refuses to adopt (S4). The target is now explicit and its directory must
  // already exist; the CLI never creates it.
  describe('restore target (SVC-13)', () => {
    let tmp: string;
    let snapshot: string;

    beforeEach(async () => {
      tmp = mkdtempSync(join(tmpdir(), 'sv-cli-restore-'));
      snapshot = join(tmp, 'snapshot.db');
      // A real SyncVault snapshot: the restore rebuilds the DB from its own
      // schema and migrates the snapshot first, so a hand-made minimal
      // schema is refused (security follow-up to #45/#97).
      const { createDatabase } = await import('@syncvault/core');
      const db = createDatabase(snapshot);
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('theme', 'dark');
      db.pragma('journal_mode = DELETE');
      db.close();
      mockFetch.mockRejectedValue(new TypeError('fetch failed')); // nothing running
    });

    // Review 2026-11-12 #45 / #97.
    it('says that the token and paired apps were not taken from the backup', async () => {
      const svcDir = join(tmp, 'service-data');
      mkdirSync(svcDir);
      process.env['SYNCVAULT_DATA_DIR'] = svcDir;

      await runCommand(['restore', snapshot, '--service']);

      const out = consoleLogs.join('\n');
      expect(out).toMatch(/token and paired apps were not taken from the backup/);
      // Review 2026-11-12 #164: the command as printed must run.
      expect(out).toContain('syncvault service pair --user-sid');
      expect(out).toContain('whoami /user');
    });

    it('refuses a file that is not a SyncVault database and changes nothing', async () => {
      const svcDir = join(tmp, 'service-data');
      mkdirSync(svcDir);
      process.env['SYNCVAULT_DATA_DIR'] = svcDir;
      const { default: Database } = await import('better-sqlite3');
      const foreign = join(tmp, 'foreign.db');
      const db = new Database(foreign);
      db.exec('CREATE TABLE foo (x)');
      db.close();

      await expect(runCommand(['restore', foreign, '--service'])).rejects.toThrow('process.exit');

      expect(consoleErrors.join('\n')).toMatch(/not a SyncVault configuration database/);
      expect(existsSync(join(svcDir, 'syncvault.db'))).toBe(false);
    });

    afterEach(() => {
      delete process.env['XDG_CONFIG_HOME'];
      delete process.env['APPDATA'];
      delete process.env['SYNCVAULT_DATA_DIR'];
      rmSync(tmp, { recursive: true, force: true });
    });

    it('defaults to the per-user app database', async () => {
      const appDir = join(tmp, 'appdata');
      process.env['XDG_CONFIG_HOME'] = appDir;
      process.env['APPDATA'] = appDir;
      const userDir = join(appDir, 'SyncVault');
      mkdirSync(userDir, { recursive: true });
      process.env['SYNCVAULT_DATA_DIR'] = join(tmp, 'service-data-must-stay-untouched');

      await runCommand(['restore', snapshot]);

      expect(existsSync(join(userDir, 'syncvault.db'))).toBe(true);
      expect(existsSync(join(tmp, 'service-data-must-stay-untouched'))).toBe(false);
    });

    // Review 2026-11-12 #100: the packaged app keeps its database where
    // Electron's userData points — `@syncvault/app` (package.json's name).
    it('restores into the folder the packaged app really uses', async () => {
      const appDir = join(tmp, 'appdata');
      process.env['XDG_CONFIG_HOME'] = appDir;
      process.env['APPDATA'] = appDir;
      const userDir = join(appDir, '@syncvault', 'app');
      mkdirSync(userDir, { recursive: true });

      await runCommand(['restore', snapshot]);

      expect(existsSync(join(userDir, 'syncvault.db'))).toBe(true);
      expect(existsSync(join(appDir, 'SyncVault'))).toBe(false);
    });

    it('--service targets the service database', async () => {
      const svcDir = join(tmp, 'service-data');
      mkdirSync(svcDir);
      process.env['SYNCVAULT_DATA_DIR'] = svcDir;

      await runCommand(['restore', snapshot, '--service']);

      expect(existsSync(join(svcDir, 'syncvault.db'))).toBe(true);
    });

    it('never creates a missing target directory', async () => {
      const svcDir = join(tmp, 'never-created');
      process.env['SYNCVAULT_DATA_DIR'] = svcDir;

      await expect(runCommand(['restore', snapshot, '--service'])).rejects.toThrow('process.exit');

      expect(existsSync(svcDir)).toBe(false);
      expect(consoleErrors.join('\n')).toMatch(/does not exist/i);
    });
  });

  // ── service start / stop ───────────────────────────────────────

  describe('service status (not responding)', () => {
    it('should print not responding when health returns no data', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, {}));

      await expect(runCommand(['service', 'status'])).rejects.toThrow('process.exit');

      const output = consoleLogs.join('\n');
      expect(output).toContain('not responding');
    });
  });

  // ── status (no data) ──────────────────────────────────────────

  describe('status (no data)', () => {
    it('should exit with code 1 when health does not identify as SyncVault', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, {}));

      await expect(runCommand(['status'])).rejects.toThrow('process.exit');

      expect(mockExit).toHaveBeenCalledWith(1);
      const output = consoleErrors.join('\n');
      expect(output).toContain('did not identify itself as SyncVault');
    });
  });

  // ── logs (edge cases) ─────────────────────────────────────────

  describe('logs (edge cases)', () => {
    it('should show message when --job flag yields no runs', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: [] }));

      await runCommand(['logs', '--job', 'job-xyz']);

      const output = consoleLogs.join('\n');
      expect(output).toContain('No runs found');
    });

    it('should handle API error when fetching job runs', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(500, { error: 'DB error' }));

      await expect(runCommand(['logs', '--job', 'job-1'])).rejects.toThrow('process.exit');

      const output = consoleErrors.join('\n');
      expect(output).toContain('DB error');
    });

    it('should handle API error when fetching all runs', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(500, { error: 'Server error' }));

      await expect(runCommand(['logs'])).rejects.toThrow('process.exit');

      const output = consoleErrors.join('\n');
      expect(output).toContain('Server error');
    });

    it('should show no-log-entries message when run has empty logs', async () => {
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse(200, {
            data: [{ id: 'run-1', jobId: 'j1', status: 'success', startedAt: Date.now() }],
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse(200, {
            data: { id: 'run-1', jobId: 'j1', status: 'success', logs: [] },
          }),
        );

      await runCommand(['logs']);

      const output = consoleLogs.join('\n');
      expect(output).toContain('No log entries found');
    });

    it('should colorize warn and debug log levels', async () => {
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse(200, {
            data: [{ id: 'run-1', jobId: 'j1', status: 'success', startedAt: Date.now() }],
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse(200, {
            data: {
              id: 'run-1',
              jobId: 'j1',
              status: 'success',
              logs: [
                {
                  id: 'l1',
                  runId: 'run-1',
                  level: 'warn',
                  message: 'A warning',
                  filePath: null,
                  timestamp: Date.now(),
                },
                {
                  id: 'l2',
                  runId: 'run-1',
                  level: 'debug',
                  message: 'A debug msg',
                  filePath: null,
                  timestamp: Date.now(),
                },
                {
                  id: 'l3',
                  runId: 'run-1',
                  level: 'unknown',
                  message: 'Unknown level',
                  filePath: null,
                  timestamp: Date.now(),
                },
              ],
            },
          }),
        );

      await runCommand(['logs']);

      const output = consoleLogs.join('\n');
      expect(output).toContain('A warning');
      expect(output).toContain('A debug msg');
      expect(output).toContain('Unknown level');
    });

    it('should handle error on run detail fetch for --job flag', async () => {
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse(200, {
            data: [{ id: 'run-1', jobId: 'j1', status: 'success', startedAt: Date.now() }],
          }),
        )
        .mockResolvedValueOnce(jsonResponse(500, { error: 'Run detail error' }));

      await expect(runCommand(['logs', '--job', 'j1'])).rejects.toThrow('process.exit');

      const output = consoleErrors.join('\n');
      expect(output).toContain('Run detail error');
    });

    it('should accept custom --limit option', async () => {
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse(200, {
            data: [{ id: 'run-1', jobId: 'j1', status: 'success', startedAt: Date.now() }],
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse(200, {
            data: {
              id: 'run-1',
              jobId: 'j1',
              status: 'success',
              logs: [
                {
                  id: 'l1',
                  runId: 'run-1',
                  level: 'info',
                  message: 'Entry 1',
                  filePath: null,
                  timestamp: Date.now(),
                },
              ],
            },
          }),
        );

      await runCommand(['logs', '--limit', '5']);

      const output = consoleLogs.join('\n');
      expect(output).toContain('Entry 1');
    });
  });
});

describe('waitForServiceRunning (SVC-12)', () => {
  it('keeps polling through Start Pending until Running', async () => {
    const { waitForServiceRunning } = await import('./cli.js');
    const states = ['stopped', 'stopped', 'running'] as const;
    let i = 0;
    const result = await waitForServiceRunning(async () => states[i++] ?? 'running', {
      sleep: async () => undefined,
    });
    expect(result).toBe('running');
    expect(i).toBe(3);
  });

  it('gives up with the last state after the timeout', async () => {
    const { waitForServiceRunning } = await import('./cli.js');
    let calls = 0;
    const result = await waitForServiceRunning(
      async () => {
        calls++;
        return 'stopped';
      },
      { timeoutMs: 3_000, intervalMs: 1_000, sleep: async () => undefined },
    );
    expect(result).toBe('stopped');
    expect(calls).toBe(4);
  });
});

// SEC-6: `service grant` runs elevated — it must refuse anything that is not
// an existing, real local folder before it reaches icacls.
describe('service grant (virtual service account)', () => {
  beforeEach(() => {
    consoleErrors.length = 0;
    console.error = (...args: unknown[]) => consoleErrors.push(args.map(String).join(' '));
  });
  afterEach(() => {
    console.error = originalError;
  });

  it('needs at least one folder', async () => {
    await expect(runCommand(['service', 'grant'])).rejects.toThrow('process.exit called');
    expect(consoleErrors.join('\n')).toMatch(/Usage: syncvault service grant/);
  });

  it('refuses relative and UNC paths', async () => {
    await expect(runCommand(['service', 'grant', 'relative\\x', '\\\\nas\\share'])).rejects.toThrow(
      'process.exit called',
    );
    expect(consoleErrors.join('\n')).toMatch(/relative\\x: not an absolute local path/);
    // WP10 10d: a share is never granted from here — it is registered.
    expect(consoleErrors.join('\n')).toMatch(/nas\\share: .*network share.*register/i);
  });
});

// Found in the Windows 11 VM: winsw's stop aborted half-way (it took csrss
// for a child after a PID reuse and failed to kill it) and left the old
// service-main running, still holding the port. Every new start failed with
// PortInUse, yet /health kept answering 200 "as the service" — the orphan.
// Only a process started AFTER our start command counts.
describe('isFreshServiceHealth', () => {
  it('accepts the service started after the command', async () => {
    const { isFreshServiceHealth } = await import('./cli.js');
    const startedAt = 1_000_000;
    const now = startedAt + 20_000;
    expect(
      isFreshServiceHealth({ status: 'ok', mode: 'service', uptime: 15 }, startedAt, now),
    ).toBe(true);
  });

  it('refuses an older process still answering on the port', async () => {
    const { isFreshServiceHealth } = await import('./cli.js');
    const startedAt = 1_000_000;
    const now = startedAt + 20_000;
    expect(
      isFreshServiceHealth({ status: 'ok', mode: 'service', uptime: 300 }, startedAt, now),
    ).toBe(false);
  });

  it('refuses the desktop app, a non-ok status and junk', async () => {
    const { isFreshServiceHealth } = await import('./cli.js');
    expect(isFreshServiceHealth({ status: 'ok', mode: 'app', uptime: 1 }, 0, 5_000)).toBe(false);
    expect(isFreshServiceHealth({ status: 'down', mode: 'service', uptime: 1 }, 0, 5_000)).toBe(
      false,
    );
    expect(isFreshServiceHealth({ status: 'ok', mode: 'service' }, 0, 5_000)).toBe(false);
    expect(isFreshServiceHealth(null, 0, 5_000)).toBe(false);
  });
});

// F1 (review 2026-10-04): SCM "running" is the winsw wrapper, not the service.
describe('confirmServiceHealthy (F1)', () => {
  const fast = { startTimeoutMs: 3, healthTimeoutMs: 3, stabilityMs: 1, intervalMs: 1 };
  const sleep = async (): Promise<void> => undefined;

  it('needs the service to answer, and still answer after the stability window', async () => {
    const { confirmServiceHealthy } = await import('./cli.js');
    const verdict = await confirmServiceHealthy(
      async () => 'running',
      async () => true,
      { ...fast, sleep },
    );
    expect(verdict).toEqual({ ok: true, scm: 'running' });
  });

  it('fails when the wrapper runs but the service never answers', async () => {
    const { confirmServiceHealthy } = await import('./cli.js');
    let probes = 0;
    const verdict = await confirmServiceHealthy(
      async () => 'running',
      async () => {
        probes++;
        return false;
      },
      { ...fast, sleep },
    );
    expect(verdict.ok).toBe(false);
    expect(probes).toBeGreaterThan(1);
  });

  it('fails when the service stops answering within the stability window', async () => {
    const { confirmServiceHealthy } = await import('./cli.js');
    let probes = 0;
    const verdict = await confirmServiceHealthy(
      async () => 'running',
      async () => ++probes === 1,
      { ...fast, sleep },
    );
    expect(verdict).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/stopped answering/),
    });
  });

  it('fails when the SCM reports it stopped after first saying running', async () => {
    const { confirmServiceHealthy } = await import('./cli.js');
    let reads = 0;
    const verdict = await confirmServiceHealthy(
      async () => (++reads === 1 ? 'running' : 'stopped'),
      async () => true,
      { ...fast, sleep },
    );
    expect(verdict.ok).toBe(false);
  });

  it('accepts an unreadable SCM when the service answers', async () => {
    const { confirmServiceHealthy } = await import('./cli.js');
    const verdict = await confirmServiceHealthy(
      async () => 'unknown',
      async () => true,
      { ...fast, sleep },
    );
    expect(verdict).toEqual({ ok: true, scm: 'unknown' });
  });
});

// F5: `net stop`'s exit code proves nothing; only `Stopped` counts.
describe('waitForServiceStopped (F5)', () => {
  it('waits through Stop Pending until Stopped', async () => {
    const { waitForServiceStopped } = await import('./cli.js');
    const states = ['Running', 'Stop Pending', 'Stopped'];
    let i = 0;
    expect(
      await waitForServiceStopped(() => states[i++] ?? 'Stopped', {
        timeoutMs: 10,
        intervalMs: 1,
        sleep: async () => undefined,
      }),
    ).toBe(true);
  });

  it('reports false when it is still running at the timeout, or unreadable', async () => {
    const { waitForServiceStopped } = await import('./cli.js');
    const opts = { timeoutMs: 2, intervalMs: 1, sleep: async () => undefined };
    expect(await waitForServiceStopped(() => 'Running', opts)).toBe(false);
    expect(await waitForServiceStopped(() => null, opts)).toBe(false);
  });
});

describe('Win32_Service queries', () => {
  it('reads the account through StartName and refuses anything but a service key', async () => {
    const { serviceAccountCommand, scmStateCommand } = await import('./cli.js');
    expect(serviceAccountCommand('syncvault.exe').at(-1)).toMatch(/\.StartName$/);
    // Never a quoting scheme: a name that would need one is refused.
    expect(() => scmStateCommand("x' or Name like '%")).toThrow(/Not a service key/);
  });

  it('gives a slow WMI on a loaded host 90 s per account read (VM 0.12.0 smoke)', async () => {
    const { SERVICE_ACCOUNT_READ_TIMEOUT_MS } = await import('./cli.js');
    expect(SERVICE_ACCOUNT_READ_TIMEOUT_MS).toBeGreaterThanOrEqual(90_000);
  });
});

// L-2 (review 2026-10-04): re-pairing must let the service revoke the user's
// earlier client — the CLI names the account it pairs.
describe('service pair', () => {
  const originalPlatform = process.platform;
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env['SYNCVAULT_TOKEN'] = 'pair-token';
    // Earlier fakes create directories for CreateDirectory scripts — on this
    // Linux host `C:\ProgramData\…` would land in the working directory.
    mockExecFileSync.mockReset();
    mockFetch.mockReset();
    mockExit.mockClear();
    console.error = () => undefined;
    console.log = () => undefined;
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    delete process.env['SYNCVAULT_TOKEN'];
    console.error = originalError;
    console.log = originalLog;
    mockExecFileSync.mockReset();
  });

  it('sends the user SID with the client request', async () => {
    const sid = 'S-1-5-21-1-2-3-1001';
    mockFetch.mockImplementation((input: string) => {
      const url = new URL(input);
      if (url.pathname === '/auth/challenge') {
        const nonce = url.searchParams.get('nonce') ?? '';
        return Promise.resolve(jsonResponse(200, { mac: challengeMac('pair-token', nonce) }));
      }
      if (url.pathname === '/api/auth/clients') {
        return Promise.resolve(jsonResponse(201, { data: { id: 'c1', token: 't' } }));
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    mockExecFileSync.mockImplementation((_file: string, args: unknown) =>
      Array.isArray(args) && args.some((a) => String(a).includes('.StartName'))
        ? 'NT SERVICE\\syncvault.exe'
        : '',
    );
    // The hand-over itself fails on this host (no ProgramData) — after the request.
    await runCommand(['service', 'pair', '--user-sid', sid]).catch(() => undefined);
    const post = (mockFetch.mock.calls as Array<[string, RequestInit | undefined]>).find(
      ([u, init]) => u.endsWith('/api/auth/clients') && init?.method === 'POST',
    );
    const body = post?.[1]?.body;
    expect(typeof body).toBe('string');
    expect(JSON.parse(typeof body === 'string' ? body : '{}')).toMatchObject({ userSid: sid });
  });
});

// Review 2026-11-12 #163: a pairing or backup folder another user created
// first has its own exit code, so the app and the uninstaller can say which
// folder it is and what to do.
describe('exit codes for a foreign-owned admin folder (#163)', () => {
  it('pair exits 6 for it, 1 for anything else', async () => {
    const { pairingFailureExit } = await import('./cli.js');
    const { ForeignOwnedAdminDirError } = await import('../pairing.js');
    expect(pairingFailureExit(new ForeignOwnedAdminDirError('C:\\ProgramData\\x', null))).toBe(6);
    expect(pairingFailureExit(new Error('icacls failed'))).toBe(1);
  });

  it('uninstall-backup exits 6 for a foreign backup root', async () => {
    const { uninstallBackupExitCode } = await import('./cli.js');
    expect(uninstallBackupExitCode('target-foreign')).toBe(6);
    expect(uninstallBackupExitCode('done')).toBe(0);
    expect(uninstallBackupExitCode('nothing')).toBe(4);
    expect(uninstallBackupExitCode('partial')).toBe(5);
    expect(uninstallBackupExitCode('failed')).toBe(1);
  });
});

// Review 2026-11-12 #164: `syncvault --version` answered 0.1.0 on 0.10.8.
describe('CLI version', () => {
  it('reports the version of the service package', async () => {
    const { readFileSync: read } = await import('node:fs');
    const pkg = JSON.parse(read(join(import.meta.dirname, '..', '..', 'package.json'), 'utf8')) as {
      version: string;
    };
    expect(createProgram().version()).toBe(pkg.version);
  });
});

// Review 2026-11-12 #1 (owner decision R3 #1): pairing hands the user the
// whole service — as LocalSystem that is SYSTEM on the machine. The CLI
// refuses before it mints anything, and an unreadable account is no
// permission.
describe('service pair refuses an unhardened service (#1)', () => {
  const originalPlatform = process.platform;
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env['SYNCVAULT_TOKEN'] = 'pair-token';
    mockExecFileSync.mockReset();
    mockFetch.mockReset();
    mockExit.mockClear();
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    delete process.env['SYNCVAULT_TOKEN'];
    console.error = originalError;
    console.log = originalLog;
    mockExecFileSync.mockReset();
  });

  async function pairAs(startName: string | Error): Promise<string> {
    const errors: string[] = [];
    console.error = (...a: unknown[]) => errors.push(a.map(String).join(' '));
    console.log = () => undefined;
    mockExecFileSync.mockImplementation((_file: string, args: unknown) => {
      if (Array.isArray(args) && args.some((a) => String(a).includes('.StartName'))) {
        if (startName instanceof Error) throw startName;
        return startName;
      }
      return '';
    });
    mockFetch.mockResolvedValue(jsonResponse(201, { data: { id: 'c1', token: 't' } }));
    await runCommand(['service', 'pair', '--user-sid', 'S-1-5-21-1-2-3-1001']).catch(
      () => undefined,
    );
    return errors.join('\n');
  }

  it('exits 7 as LocalSystem, names the hardening, and mints no token', async () => {
    const out = await pairAs('LocalSystem');
    expect(mockExit).toHaveBeenCalledWith(7);
    expect(out).toMatch(/service reconfigure/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("maps the service's own 409 harden-first to exit 7", async () => {
    mockFetch.mockImplementation((input: string) => {
      const url = new URL(input);
      if (url.pathname === '/auth/challenge') {
        const nonce = url.searchParams.get('nonce') ?? '';
        return Promise.resolve(jsonResponse(200, { mac: challengeMac('pair-token', nonce) }));
      }
      return Promise.resolve(jsonResponse(409, { error: 'harden', code: 'harden-first' }));
    });
    console.error = () => undefined;
    mockExecFileSync.mockImplementation((_file: string, args: unknown) =>
      Array.isArray(args) && args.some((a) => String(a).includes('.StartName'))
        ? 'NT SERVICE\\syncvault.exe'
        : '',
    );
    await runCommand(['service', 'pair', '--user-sid', 'S-1-5-21-1-2-3-1001']).catch(
      () => undefined,
    );
    expect(mockExit).toHaveBeenCalledWith(7);
  });

  it('refuses when the account cannot be read', async () => {
    await pairAs(new Error('WMI timeout'));
    expect(mockExit).toHaveBeenCalledWith(1);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

// Review 2026-11-12 #111 follow-up: the vet of an explicit
// SYNCVAULT_RESOURCES_DIR asks who can change the folder. The path policy's
// OS denylist refused C:\Program Files — the natural admin-only place.
describe('resourcesDirVetDeps', () => {
  it('does not apply the path policy denylist', () => {
    expect(resourcesDirVetDeps().policyAllows('C:\\Program Files\\7-Zip')).toBe(true);
  });
});

// 0.12.0 VM smoke: under load the Get-Acl of a folder above the data dir timed
// out, and `service install` said a standard user could re-permission it.
describe('dataDirAncestorRefusalText', () => {
  it('says the permissions could not be read, with the cause, and to try again', () => {
    const text = dataDirAncestorRefusalText('C:\\ProgramData\\SyncVault', {
      refusal: 'security-unreadable',
      folder: 'C:\\ProgramData',
      cause: 'timeout',
    });
    expect(text).toContain('could not read the permissions of C:\\ProgramData (timeout)');
    expect(text).toMatch(/try again/);
    expect(text).not.toMatch(/standard user/);
  });

  it('keeps the standard-user text for a folder users may re-permission, naming it', () => {
    const text = dataDirAncestorRefusalText('D:\\Daten\\SyncVault', {
      refusal: 'user-owned',
      folder: 'D:\\Daten',
    });
    expect(text).toContain('D:\\Daten');
    expect(text).toMatch(/can be renamed or re-permissioned by a standard user/);
  });
});
