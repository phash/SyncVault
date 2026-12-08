// ---------------------------------------------------------------------------
// Field feedback 2026-12: who answers on 127.0.0.1:7432?
// ---------------------------------------------------------------------------
// On a Windows Server without the service, an ELEVATED `syncvault list` said
// "Not authorised … run from an elevated prompt": the desktop app (its own
// server, its own database, its own token) was answering on the port. And
// `syncvault status` printed only "No status data received." — /health has no
// `{ data }` envelope.
//
// Its own file: the CLI memoises the token and the identity verdict per
// module instance, so every test imports a fresh one (`vi.resetModules`).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { challengeMac } from '../auth.js';

type Handler = () => Response;

const SERVICE_HEALTH = { status: 'ok', version: '0.11.2', mode: 'service', uptime: 3661 };
const APP_HEALTH = { status: 'ok', version: '0.11.2', mode: 'app', uptime: 42 };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('CLI: who answers on port 7432 (field feedback 2026-12)', () => {
  let tmp: string;
  const saved = { ...process.env };
  const logs: string[] = [];
  const errors: string[] = [];
  /** Every request as [path+query, Authorization header or ''] */
  const requests: Array<[string, string]> = [];
  let exitSpy: ReturnType<typeof vi.spyOn>;

  /**
   * Routes requests by path (+ query). `holding` is the token the listener can
   * prove it holds at /auth/challenge (null: it holds none).
   */
  function listener(table: Record<string, Handler>, holding: string | null = null): void {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string, init?: RequestInit) => {
        const url = new URL(input);
        const key = url.pathname + url.search;
        requests.push([key, new Headers(init?.headers).get('authorization') ?? '']);
        if (url.pathname === '/auth/challenge') {
          const nonce = url.searchParams.get('nonce') ?? '';
          return Promise.resolve(
            holding === null
              ? json(401, { error: 'Unauthorized' })
              : json(200, { mac: challengeMac(holding, nonce) }),
          );
        }
        const handler = table[key] ?? table[url.pathname];
        if (!handler) return Promise.reject(new Error(`unexpected request ${key}`));
        return Promise.resolve(handler());
      }),
    );
  }

  function nobodyListening(): void {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string) => {
        requests.push([new URL(input).pathname, '']);
        return Promise.reject(
          Object.assign(new TypeError('fetch failed'), {
            cause: new Error('connect ECONNREFUSED 127.0.0.1:7432'),
          }),
        );
      }),
    );
  }

  async function run(args: string[]): Promise<void> {
    const { createProgram } = await import('./cli.js');
    const program = createProgram();
    program.exitOverride();
    await program.parseAsync(['node', 'syncvault', ...args]);
  }

  function sentAnyToken(): boolean {
    return requests.some(([, auth]) => auth !== '');
  }

  beforeEach(() => {
    vi.resetModules();
    tmp = mkdtempSync(join(tmpdir(), 'sv-cli-listener-'));
    // An empty data dir: no service database, so no token on disk.
    process.env['SYNCVAULT_DATA_DIR'] = tmp;
    delete process.env['SYNCVAULT_TOKEN'];
    delete process.env['SYNCVAULT_CLIENT_ID'];
    logs.length = 0;
    errors.length = 0;
    requests.length = 0;
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called');
    });
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      errors.push(a.map(String).join(' '));
    });
  });

  afterEach(() => {
    process.env = { ...saved };
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  // ── a command that needs the API, without a token ───────────────────

  describe('list without a readable token', () => {
    it('names the desktop app instead of asking for elevation', async () => {
      listener({
        '/api/jobs': () => json(401, { error: 'Unauthorized' }),
        '/health': () => json(200, APP_HEALTH),
      });

      await expect(run(['list'])).rejects.toThrow('process.exit called');

      const out = errors.join('\n');
      expect(out).toContain('The SyncVault desktop app is answering on port 7432');
      expect(out).toContain('managed in the app');
      expect(out).not.toContain('elevated prompt');
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(sentAnyToken()).toBe(false);
    });

    it('keeps the elevation message when the service itself answers', async () => {
      listener({
        '/api/jobs': () => json(401, { error: 'Unauthorized' }),
        '/health': () => json(200, SERVICE_HEALTH),
      });

      await expect(run(['list'])).rejects.toThrow('process.exit called');

      const { CLI_NEEDS_ELEVATION } = await import('./cli.js');
      expect(errors.join('\n')).toContain(CLI_NEEDS_ELEVATION);
      expect(sentAnyToken()).toBe(false);
    });

    it('says when the listener is not SyncVault at all', async () => {
      listener({
        '/api/jobs': () => json(401, { error: 'Unauthorized' }),
        '/health': () => json(404, { message: 'Not Found' }),
      });

      await expect(run(['list'])).rejects.toThrow('process.exit called');

      const out = errors.join('\n');
      expect(out).toContain('did not identify itself as SyncVault');
      expect(out).not.toContain('elevated prompt');
    });
  });

  // ── a command that has a token, answered by the desktop app ─────────

  it('refuses the token to the desktop app and says that it is the desktop app', async () => {
    process.env['SYNCVAULT_TOKEN'] = 'service-token';
    listener({ '/health': () => json(200, APP_HEALTH) }, 'the-apps-own-token');

    await expect(run(['list'])).rejects.toThrow('process.exit called');

    expect(sentAnyToken()).toBe(false);
    expect(requests.some(([p]) => p.startsWith('/api/'))).toBe(false);
    expect(errors.join('\n')).toContain('The SyncVault desktop app is answering on port 7432');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  // ── status ──────────────────────────────────────────────────────────

  describe('status', () => {
    it('shows who answers, the job and workflow counts and the last run', async () => {
      process.env['SYNCVAULT_TOKEN'] = 'service-token';
      listener(
        {
          '/health': () => json(200, SERVICE_HEALTH),
          '/api/jobs': () =>
            json(200, {
              data: [
                { id: 'job-1', name: 'Daily Documents', enabled: true },
                { id: 'job-2', name: 'Photos', enabled: false },
              ],
            }),
          '/api/workflows': () => json(200, { data: [{ id: 'wf-1', name: 'Nightly Sicherung' }] }),
          '/api/runs?limit=1': () =>
            json(200, {
              data: [
                {
                  id: 'run-1',
                  jobId: 'job-1',
                  kind: 'job',
                  status: 'success',
                  startedAt: Date.UTC(2026, 11, 7, 22, 0),
                  finishedAt: Date.UTC(2026, 11, 7, 22, 5),
                },
              ],
            }),
        },
        'service-token',
      );

      await run(['status']);

      const out = logs.join('\n');
      expect(out).toContain('SyncVault service');
      expect(out).toContain('0.11.2');
      expect(out).toContain('1h 1m 1s');
      expect(out).toMatch(/Jobs.*2 \(1 enabled\)/);
      expect(out).toMatch(/Workflows.*1/);
      expect(out).toContain('Daily Documents');
      expect(out).toContain('success');
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('shows a workflow run under its workflow name', async () => {
      process.env['SYNCVAULT_TOKEN'] = 'service-token';
      listener(
        {
          '/health': () => json(200, SERVICE_HEALTH),
          '/api/jobs': () => json(200, { data: [] }),
          '/api/workflows': () => json(200, { data: [{ id: 'wf-1', name: 'Nightly Sicherung' }] }),
          '/api/runs?limit=1': () =>
            json(200, {
              data: [
                {
                  id: 'run-9',
                  jobId: 'wf-1',
                  kind: 'workflow',
                  status: 'error',
                  startedAt: Date.UTC(2026, 11, 7, 22, 0),
                },
              ],
            }),
        },
        'service-token',
      );

      await run(['status']);

      const out = logs.join('\n');
      expect(out).toContain('Nightly Sicherung');
      expect(out).toContain('error');
    });

    it('says "none yet" when nothing has run', async () => {
      process.env['SYNCVAULT_TOKEN'] = 'service-token';
      listener(
        {
          '/health': () => json(200, SERVICE_HEALTH),
          '/api/jobs': () => json(200, { data: [] }),
          '/api/workflows': () => json(200, { data: [] }),
          '/api/runs?limit=1': () => json(200, { data: [] }),
        },
        'service-token',
      );

      await run(['status']);

      expect(logs.join('\n')).toMatch(/Last run.*none yet/);
    });

    it('still shows the service when the token is unreadable, and says why details are missing', async () => {
      listener({
        '/health': () => json(200, SERVICE_HEALTH),
        '/api/jobs': () => json(401, { error: 'Unauthorized' }),
      });

      await run(['status']);

      expect(logs.join('\n')).toContain('SyncVault service');
      const { CLI_NEEDS_ELEVATION } = await import('./cli.js');
      expect([...logs, ...errors].join('\n')).toContain(CLI_NEEDS_ELEVATION);
      expect(exitSpy).not.toHaveBeenCalled();
      expect(sentAnyToken()).toBe(false);
    });

    it('names the desktop app, asks it for nothing else and exits 1', async () => {
      process.env['SYNCVAULT_TOKEN'] = 'service-token';
      listener({ '/health': () => json(200, APP_HEALTH) }, 'service-token');

      await expect(run(['status'])).rejects.toThrow('process.exit called');

      const out = [...logs, ...errors].join('\n');
      expect(out).toContain('SyncVault desktop app');
      expect(out).toContain('managed in the app');
      expect(out).not.toContain('No status data received');
      expect(requests.map(([p]) => p)).toEqual(['/health']);
      expect(sentAnyToken()).toBe(false);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('says nothing answers and exits 2', async () => {
      nobodyListening();

      await expect(run(['status'])).rejects.toThrow('process.exit called');

      const out = errors.join('\n');
      expect(out).toContain('not reachable');
      expect(out).toContain('Nothing is answering on port 7432');
      expect(exitSpy).toHaveBeenCalledWith(2);
    });

    it('says when the listener is not SyncVault and exits 1', async () => {
      listener({ '/health': () => json(200, {}) });

      await expect(run(['status'])).rejects.toThrow('process.exit called');

      expect(errors.join('\n')).toContain('did not identify itself as SyncVault');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });

  // ── the service hint under "desktop app answers" ────────────────────

  describe('desktopAppAnswersLines', () => {
    it('suggests installing the service when it is not registered (Windows)', async () => {
      const { desktopAppAnswersLines } = await import('./cli.js');
      const text = desktopAppAnswersLines('win32', 'not-installed').join('\n');
      expect(text).toContain('desktop app is answering');
      expect(text).toContain('syncvault service install');
    });

    it('suggests starting the service when it is registered but stopped (Windows)', async () => {
      const { desktopAppAnswersLines } = await import('./cli.js');
      const text = desktopAppAnswersLines('win32', 'stopped').join('\n');
      expect(text).toContain('syncvault service start');
      expect(text).not.toContain('service install');
    });

    it('adds no service hint where the state is not known', async () => {
      const { desktopAppAnswersLines } = await import('./cli.js');
      for (const [platform, scm] of [
        ['linux', null],
        ['win32', 'unknown'],
      ] as const) {
        const text = desktopAppAnswersLines(platform, scm).join('\n');
        expect(text).not.toContain('syncvault service');
      }
    });
  });
});
