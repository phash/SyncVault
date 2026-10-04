// ---------------------------------------------------------------------------
// SyncVault — CLI Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { writeFileSync, unlinkSync, mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProgram, windowsServiceOptions } from './cli.js';
import { challengeMac } from '../auth.js';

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
    install(): void {
      nodeWindowsLifecycle.push('install');
      const event = nodeWindowsInstallEvents.shift() ?? 'install';
      for (const cb of this.handlers.get(event) ?? []) cb();
    }
    uninstall(): void {
      nodeWindowsLifecycle.push('uninstall');
      for (const cb of this.handlers.get('uninstall') ?? []) cb();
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
    it('should trigger a job and display run ID', async () => {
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
      mockFetch.mockResolvedValueOnce(jsonResponse(404, { error: 'Job not found' }));

      await expect(runCommand(['run', 'bad-id'])).rejects.toThrow('process.exit');

      const output = consoleErrors.join('\n');
      expect(output).toContain('Job not found');
    });
  });

  // ── status ─────────────────────────────────────────────────────

  describe('status', () => {
    it('should display service status', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          data: { status: 'ok', version: '0.1.0', uptime: 3661 },
        }),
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
      function fakeWindowsTools(scmState: string) {
        return (
          file: string,
          args?: readonly string[],
          opts?: { env?: Record<string, string | undefined> },
        ): string | undefined => {
          if (!String(file).toLowerCase().endsWith('powershell.exe')) return undefined;
          // `reconfigure` creates a missing data dir through PowerShell
          // ([IO.Directory]::CreateDirectory with its ACL).
          const dir = opts?.env?.['SV_DIR'];
          if (dir !== undefined && (args ?? []).some((a) => a.includes('CreateDirectory'))) {
            mkdirSync(dir, { recursive: true });
            return '';
          }
          return (args ?? []).some((a) => a.includes('Get-Acl'))
            ? 'OWNER S-1-5-32-544\r\nPROTECTED True\r\n'
            : `${scmState}\r\n`;
        };
      }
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
        nodeWindowsServiceCalls.length = 0;
        nodeWindowsDirectoryCalls.length = 0;
        nodeWindowsCjs.elevate = originalElevate;
      });

      afterEach(() => {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
        delete process.env['SYNCVAULT_SERVICE_MAIN'];
        delete process.env['SYNCVAULT_RESOURCES_DIR'];
        delete process.env['SYNCVAULT_DATA_DIR'];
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

      // Security review: only a process running as the service account could
      // swap the winsw log folder while the elevated CLI creates it. A re-run
      // of reconfigure on a service already running as that account must
      // stop it first.
      it('reconfigure stops a running service before it touches the log folder or the account', async () => {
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
        mockExecFileSync.mockClear();

        await runCommand(['service', 'reconfigure']).catch(() => undefined);

        const calls = mockExecFileSync.mock.calls.map(([file, args]) => ({
          file: String(file),
          args: Array.isArray(args) ? args.map(String) : [],
        }));
        const stop = calls.findIndex((c) => /net\.exe$/i.test(c.file) && c.args[0] === 'stop');
        const account = calls.findIndex((c) => c.args[0] === 'config' && c.args.includes('obj='));
        expect(account, 'no sc config obj= call').toBeGreaterThan(-1);
        expect(stop, 'no net stop call').toBeGreaterThan(-1);
        expect(stop).toBeLessThan(account);
      });

      // SEC-6: never one start as LocalSystem.
      it('switches the service to NT SERVICE\\syncvault.exe before starting it', async () => {
        mockExecFileSync.mockClear();
        await runCommand(['service', 'install']).catch(() => undefined);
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
        ]);
        // And not JUST the env entry — the whole options object has to be
        // what `windowsServiceOptions` computes, not a hand-rolled subset
        // that happens to also carry an `env` field.
        expect(nodeWindowsServiceCalls[0]).toEqual(windowsServiceOptions(scriptPath));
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
        expect(nodeWindowsServiceCalls[0]?.workingdirectory).toBe(resourcesDir);
      });

      it('leaves node-windows alone for a dev checkout, where the script is a real file', async () => {
        await runCommand(['service', 'install']);

        expect(nodeWindowsDirectoryCalls).toEqual([]);
        expect(nodeWindowsServiceCalls[0]?.workingdirectory).toBeUndefined();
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
          expect(mockExit).toHaveBeenCalledWith(1);
          expect(consoleErrors.join('\n')).toMatch(/did not start/i);
        });

        it('re-registers an already installed service so its paths are current', async () => {
          scmSays('Running');
          nodeWindowsInstallEvents.push('alreadyinstalled', 'install');
          await runCommand(['service', 'install']);
          expect(nodeWindowsLifecycle).toEqual(['install', 'uninstall', 'install', 'start']);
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
    });
  });

  // ── export ─────────────────────────────────────────────────────

  describe('export', () => {
    it('should output jobs as JSON to stdout', async () => {
      const jobs = [
        {
          id: 'job-1',
          name: 'My Backup',
          type: 'backup',
          enabled: true,
          source: { type: 'local', path: '/src' },
          destination: { type: 'local', path: '/dst' },
        },
      ];
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: jobs }));

      await runCommand(['export']);

      const output = consoleLogs.join('\n');
      const parsed: unknown = JSON.parse(output);
      expect(Array.isArray(parsed)).toBe(true);
      expect((parsed as Record<string, unknown>[])[0]).toHaveProperty('name', 'My Backup');
    });
  });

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
    it('should display host label for non-local source/destination', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          data: [
            {
              id: 'ftp-job-1234-5678-0000',
              name: 'FTP Backup',
              type: 'backup',
              enabled: true,
              source: { type: 'ftp', host: 'ftp.example.com' },
              destination: { type: 'local', path: 'D:\\backup' },
              createdAt: Date.now(),
            },
          ],
        }),
      );

      await runCommand(['list']);

      const output = consoleLogs.join('\n');
      expect(output).toContain('FTP Backup');
      expect(output).toContain('ftp.example.com');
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

  describe('export --output', () => {
    let tmpFile: string;

    beforeEach(() => {
      tmpFile = join(tmpdir(), `syncvault-test-${Date.now()}.json`);
    });

    afterEach(() => {
      try {
        unlinkSync(tmpFile);
      } catch {
        /* may already be gone */
      }
    });

    it('should write jobs to file and log success', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          data: [{ id: 'j1', name: 'My Job', type: 'backup', enabled: true }],
        }),
      );

      await runCommand(['export', '--output', tmpFile]);

      const output = consoleLogs.join('\n');
      expect(output).toContain('Exported 1 job(s) to');
      expect(output).toContain(tmpFile);
    });
  });

  // ── import (valid / invalid JSON) ─────────────────────────────

  describe('import (valid JSON)', () => {
    let tmpFile: string;

    beforeEach(() => {
      tmpFile = join(tmpdir(), `syncvault-import-${Date.now()}.json`);
    });

    afterEach(() => {
      try {
        unlinkSync(tmpFile);
      } catch {
        /* may already be gone */
      }
    });

    it('should import all jobs successfully', async () => {
      writeFileSync(tmpFile, JSON.stringify([{ name: 'Job A' }, { name: 'Job B' }]), 'utf-8');

      mockFetch
        .mockResolvedValueOnce(jsonResponse(201, { data: { id: 'j1' } }))
        .mockResolvedValueOnce(jsonResponse(201, { data: { id: 'j2' } }));

      await runCommand(['import', tmpFile]);

      const output = consoleLogs.join('\n');
      expect(output).toContain('Imported 2 job(s)');
    });

    it('should report partial failures and exit with code 1', async () => {
      writeFileSync(tmpFile, JSON.stringify([{ name: 'Job A' }, { name: 'Job B' }]), 'utf-8');

      mockFetch
        .mockResolvedValueOnce(jsonResponse(201, { data: { id: 'j1' } }))
        .mockResolvedValueOnce(jsonResponse(400, { error: 'Validation failed' }));

      await expect(runCommand(['import', tmpFile])).rejects.toThrow('process.exit');

      const errOutput = consoleErrors.join('\n');
      expect(errOutput).toContain('Validation failed');
      const output = consoleLogs.join('\n');
      expect(output).toContain('1 failed');
    });

    it('should reject non-array JSON with exit code 1', async () => {
      writeFileSync(tmpFile, JSON.stringify({ not: 'an array' }), 'utf-8');

      await expect(runCommand(['import', tmpFile])).rejects.toThrow('process.exit');

      const output = consoleErrors.join('\n');
      expect(output).toContain('JSON array');
    });

    it('should reject invalid JSON with exit code 1', async () => {
      writeFileSync(tmpFile, 'this is not json at all!!!', 'utf-8');

      await expect(runCommand(['import', tmpFile])).rejects.toThrow('process.exit');

      const output = consoleErrors.join('\n');
      expect(output).toContain('invalid JSON');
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
      const { default: Database } = await import('better-sqlite3');
      const db = new Database(snapshot);
      db.exec(
        "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT); INSERT INTO settings VALUES ('theme','dark');",
      );
      db.close();
      mockFetch.mockRejectedValue(new TypeError('fetch failed')); // nothing running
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

  describe('service start', () => {
    it('should print success when net start succeeds', async () => {
      mockExecFileSync.mockReturnValueOnce(undefined);

      await runCommand(['service', 'start']);

      const output = consoleLogs.join('\n');
      expect(output).toContain('started');
      // SEC-21: `net` from System32, not whatever `net.exe` the CWD holds.
      expect(String(mockExecFileSync.mock.calls.at(-1)?.[0])).toMatch(/System32\\net\.exe$/i);
    });

    it('should exit with code 1 when net start fails', async () => {
      mockExecFileSync.mockImplementationOnce(() => {
        throw new Error('Access denied');
      });

      await expect(runCommand(['service', 'start'])).rejects.toThrow('process.exit');

      const output = consoleErrors.join('\n');
      expect(output).toContain('Failed to start');
    });
  });

  describe('service stop', () => {
    it('should print success when net stop succeeds', async () => {
      mockExecFileSync.mockReturnValueOnce(undefined);

      await runCommand(['service', 'stop']);

      const output = consoleLogs.join('\n');
      expect(output).toContain('stopped');
    });

    it('should exit with code 1 when net stop fails', async () => {
      mockExecFileSync.mockImplementationOnce(() => {
        throw new Error('Service not found');
      });

      await expect(runCommand(['service', 'stop'])).rejects.toThrow('process.exit');

      const output = consoleErrors.join('\n');
      expect(output).toContain('Failed to stop');
    });
  });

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
    it('should exit with code 1 when health returns no data', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, {}));

      await expect(runCommand(['status'])).rejects.toThrow('process.exit');

      const output = consoleErrors.join('\n');
      expect(output).toContain('No status data');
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
    expect(consoleErrors.join('\n')).toMatch(/nas\\share: not an absolute local path/);
  });
});
