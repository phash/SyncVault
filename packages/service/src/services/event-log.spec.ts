// ---------------------------------------------------------------------------
// SyncVault — failed runs in the Windows event log (field feedback 2026-12)
// ---------------------------------------------------------------------------
// A failed nightly backup was only visible in `error-*.log`. Failed runs now
// also go to the Application event log (source `SyncVault`) — monitoring
// tools on a practice's server watch that, nobody reads our log files.
// The PowerShell runner is injected: these tests pin what is handed to it
// (values only through the environment, never in the script), once per run,
// never throwing into the engine.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { RunStatus } from '@syncvault/core';
import type { RunSummaryEvent } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';
import {
  EVENT_ID_JOB_FAILED,
  EVENT_ID_WORKFLOW_FAILED,
  EVENT_SOURCE_REGISTRY_KEY,
  WRITE_EVENT_SCRIPT,
  attachEventLogNotifications,
  createEventLogWriter,
  eventSourceRegistrationCommands,
  failedRunEventMessage,
  type EventLogRunner,
} from './event-log.js';

const fileLoggerMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger.js')>();
  return {
    ...actual,
    getFileLogger: () => fileLoggerMock as unknown as ReturnType<typeof actual.getFileLogger>,
  };
});

const SUMMARY: RunSummaryEvent = {
  runId: 'run-x',
  workflowId: 'wf-1',
  success: false,
  durationMs: 10,
  filesScanned: 0,
  filesCopied: 0,
  bytesTransferred: 0,
  throughputBytes: 0,
  errors: 1,
  skipped: 0,
  stepResults: [],
};

describe('failedRunEventMessage', () => {
  it('names the job, the run, the code and the message', () => {
    const text = failedRunEventMessage({
      kind: 'workflow',
      name: 't2backup',
      runId: 'run-1',
      errorCode: 'BACKUP_DEST_NO_SPACE',
      message: 'Not enough free space on the backup destination "M:\\vaultBackup"',
    });
    expect(text).toContain('"t2backup"');
    expect(text).toContain('run-1');
    expect(text).toContain('BACKUP_DEST_NO_SPACE');
    expect(text).toContain('M:\\vaultBackup');
  });

  it('never carries credentials', () => {
    const text = failedRunEventMessage({
      kind: 'job',
      name: 'x',
      runId: 'r',
      message:
        'connect smb://admin:geheim@nas/share failed; password=hunter2 token: abc123 Bearer eyJhbGci',
    });
    expect(text).not.toMatch(/geheim|hunter2|abc123|eyJhbGci/);
  });

  it('stays far below the event log limit', () => {
    const text = failedRunEventMessage({
      kind: 'job',
      name: 'x',
      runId: 'r',
      message: 'a'.repeat(50_000),
    });
    expect(text.length).toBeLessThan(4_000);
  });
});

describe('WRITE_EVENT_SCRIPT (CLAUDE.md: values only through the environment)', () => {
  it('reads message and id from the environment and skips an unregistered source', () => {
    expect(WRITE_EVENT_SCRIPT).toContain('$env:SV_EVENT_MESSAGE');
    expect(WRITE_EVENT_SCRIPT).toContain('$env:SV_EVENT_ID');
    expect(WRITE_EVENT_SCRIPT).toContain(EVENT_SOURCE_REGISTRY_KEY.replace(/^HKLM\\/, 'HKLM:\\'));
    expect(WRITE_EVENT_SCRIPT).toMatch(/exit 3/);
  });
});

describe('eventSourceRegistrationCommands', () => {
  it('registers the .NET message file as REG_EXPAND_SZ, unexpanded', () => {
    const cmds = eventSourceRegistrationCommands();
    const flat = cmds.map((c) => c.join(' ')).join('\n');
    expect(flat).toContain(EVENT_SOURCE_REGISTRY_KEY);
    expect(flat).toContain('REG_EXPAND_SZ');
    expect(flat).toContain(
      '%SystemRoot%\\Microsoft.NET\\Framework64\\v4.0.30319\\EventLogMessages.dll',
    );
  });
});

describe('createEventLogWriter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('is a no-op off Windows', async () => {
    const run = vi.fn<EventLogRunner>().mockResolvedValue(0);
    const writer = createEventLogWriter({ platform: 'linux', run });
    writer.reportFailedRun({ kind: 'job', name: 'x', runId: 'r1', message: 'boom' });
    await writer.pending();
    expect(run).not.toHaveBeenCalled();
  });

  it('writes one entry per run, values in the environment', async () => {
    const run = vi.fn<EventLogRunner>().mockResolvedValue(0);
    const writer = createEventLogWriter({ platform: 'win32', run });
    const entry = { kind: 'workflow' as const, name: 't2backup', runId: 'r1', message: 'ENOSPC' };
    writer.reportFailedRun(entry);
    writer.reportFailedRun(entry);
    await writer.pending();
    expect(run).toHaveBeenCalledTimes(1);
    const env = run.mock.calls[0]?.[0];
    expect(env?.['SV_EVENT_ID']).toBe(String(EVENT_ID_WORKFLOW_FAILED));
    expect(env?.['SV_EVENT_MESSAGE']).toContain('t2backup');
  });

  it('says once (debug) that the source is not registered, and never throws', async () => {
    const run = vi.fn<EventLogRunner>().mockResolvedValue(3);
    const writer = createEventLogWriter({ platform: 'win32', run });
    writer.reportFailedRun({ kind: 'job', name: 'x', runId: 'r1', message: 'a' });
    writer.reportFailedRun({ kind: 'job', name: 'x', runId: 'r2', message: 'b' });
    await writer.pending();
    expect(fileLoggerMock.debug).toHaveBeenCalledTimes(1);
    expect(fileLoggerMock.warn).not.toHaveBeenCalled();
  });

  it('a runner that rejects is a warning, not an exception', async () => {
    const run = vi.fn<EventLogRunner>().mockRejectedValue(new Error('spawn EACCES'));
    const writer = createEventLogWriter({ platform: 'win32', run });
    expect(() =>
      writer.reportFailedRun({ kind: 'job', name: 'x', runId: 'r1', message: 'a' }),
    ).not.toThrow();
    await writer.pending();
    expect(fileLoggerMock.warn).toHaveBeenCalledTimes(1);
  });

  it('caps a burst of failing runs (a watcher failing every second)', async () => {
    const run = vi.fn<EventLogRunner>().mockResolvedValue(0);
    const writer = createEventLogWriter({ platform: 'win32', run, now: () => 1_000 });
    for (let i = 0; i < 100; i++) {
      writer.reportFailedRun({ kind: 'job', name: 'x', runId: `r${i}`, message: 'a' });
    }
    await writer.pending();
    expect(run.mock.calls.length).toBeLessThanOrEqual(20);
    expect(run.mock.calls.length).toBeGreaterThan(0);
  });
});

describe('attachEventLogNotifications', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await createTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  it('reports a failed job and a failed workflow, not a success or a cancel', async () => {
    const run = vi.fn<EventLogRunner>().mockResolvedValue(0);
    const writer = createEventLogWriter({ platform: 'win32', run });
    attachEventLogNotifications(app.syncEngine, app.repos, writer);

    app.syncEngine.emit('job:error', { jobId: 'job-1', runId: 'run-a', error: 'EACCES' });
    app.syncEngine.emit('workflow:finished', {
      workflowId: 'wf-1',
      runId: 'run-b',
      summary: SUMMARY,
      cancelled: false,
      status: RunStatus.Error,
    });
    app.syncEngine.emit('workflow:finished', {
      workflowId: 'wf-1',
      runId: 'run-c',
      summary: SUMMARY,
      cancelled: false,
      status: RunStatus.Warning,
    });
    app.syncEngine.emit('workflow:finished', {
      workflowId: 'wf-1',
      runId: 'run-d',
      summary: SUMMARY,
      cancelled: true,
      status: RunStatus.Cancelled,
    });
    await writer.pending();

    const ids = run.mock.calls.map((c) => c[0]['SV_EVENT_ID']);
    expect(ids).toEqual([String(EVENT_ID_JOB_FAILED), String(EVENT_ID_WORKFLOW_FAILED)]);
    expect(run.mock.calls[0]?.[0]['SV_EVENT_MESSAGE']).toContain('EACCES');
  });
});
