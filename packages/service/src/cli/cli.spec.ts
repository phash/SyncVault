// ---------------------------------------------------------------------------
// SyncVault — CLI Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createProgram } from './cli.js';

// ---------------------------------------------------------------------------
// Mock fetch globally
// ---------------------------------------------------------------------------

const mockFetch = vi.fn();

vi.stubGlobal('fetch', mockFetch);

// Prevent process.exit from killing the test runner
const mockExit = vi.spyOn(process, 'exit').mockImplementation((() => {
  throw new Error('process.exit called');
}) as never);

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
      mockFetch.mockResolvedValueOnce(
        jsonResponse(202, { data: { runId: 'run-abc123' } }),
      );

      await runCommand(['run', 'job-123']);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/jobs/job-123/run'),
        expect.objectContaining({ method: 'POST' }),
      );
      const output = consoleLogs.join('\n');
      expect(output).toContain('run-abc123');
    });

    it('should handle job not found', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(404, { error: 'Job not found' }),
      );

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
          data: [
            { id: 'run-1', jobId: 'job-1', status: 'success', startedAt: Date.now() },
          ],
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
          data: [
            { id: 'run-1', jobId: 'job-abc', status: 'success', startedAt: Date.now() },
          ],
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
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { data: { status: 'ok', version: '0.1.0', uptime: 100 } }),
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
  });
});
