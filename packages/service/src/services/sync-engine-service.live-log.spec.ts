// ---------------------------------------------------------------------------
// SyncEngineService — the live step:log stream of a workflow run is limited,
// its log rows are not (review 2026-11-12 #137)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { RunStatus, WorkflowExecutor } from '@syncvault/core';
import type { Workflow, WorkflowRunResult } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';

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

describe('workflow step:log live stream (review 2026-11-12 #137)', () => {
  let app: FastifyInstance;
  let src: string;

  beforeEach(async () => {
    fileLoggerMock.warn.mockClear();
    app = await createTestServer();
    src = mkdtempSync(join(tmpdir(), 'sv-livelog-src-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    rmSync(src, { recursive: true, force: true });
  });

  it('forwards a bounded number of lines live and keeps every line in the run log', async () => {
    vi.spyOn(WorkflowExecutor.prototype, 'execute').mockImplementation(async function (
      this: WorkflowExecutor,
      workflow: Workflow,
      runId?: string,
    ): Promise<WorkflowRunResult> {
      const id = runId ?? '';
      this.emit('step:started', {
        runId: id,
        workflowId: workflow.id,
        stepId: 'source-1',
        stepType: 'source',
        stepIndex: 0,
        totalSteps: 1,
      });
      for (let i = 0; i < 1000; i++) {
        this.emit('step:log', {
          runId: id,
          stepId: 'source-1',
          level: 'info',
          message: `Skipped ${i}: cannot be read`,
          timestamp: Date.now(),
        });
      }
      this.emit('step:log', {
        runId: id,
        stepId: 'source-1',
        level: 'warn',
        message: '1000 file(s) could not be read',
        timestamp: Date.now(),
      });
      this.emit('step:completed', {
        runId: id,
        stepId: 'source-1',
        status: 'success',
        durationMs: 1,
      });
      this.emit('run:summary', {
        runId: id,
        workflowId: workflow.id,
        success: true,
        durationMs: 1,
        filesScanned: 0,
        filesCopied: 0,
        bytesTransferred: 0,
        throughputBytes: 0,
        errors: 0,
        skipped: 1000,
        stepResults: [],
      });
      return {
        workflowId: workflow.id,
        success: true,
        stepResults: [],
        startedAt: 0,
        finishedAt: 1,
      };
    });
    const workflow = app.repos.workflows.create({
      name: 'Live log',
      description: '',
      steps: [
        { id: 'source-1', type: 'source', config: { path: src }, retryCount: 0, retryDelayMs: 0 },
      ],
      edges: [],
      triggers: [],
      enabled: true,
    });
    const order: string[] = [];
    let live = 0;
    app.syncEngine.on('step:log', (e) => {
      live++;
      order.push(`log:${e.level}`);
    });
    app.syncEngine.on('step:completed', () => order.push('completed'));
    const done = new Promise<RunStatus>((resolve) => {
      app.syncEngine.on('workflow:finished', (e: { status: RunStatus }) => resolve(e.status));
    });

    const runId = await app.syncEngine.runWorkflow(workflow.id);
    await done;

    expect(live).toBeLessThanOrEqual(23);
    expect(order.lastIndexOf('log:info')).toBeLessThan(order.indexOf('completed'));
    expect(order).toContain('log:warn');
    // The warning also reached the daily file log, as before.
    const warned = fileLoggerMock.warn.mock.calls.filter((c) =>
      String(c[0]).includes('1000 file(s) could not be read'),
    );
    expect(warned).toHaveLength(1);
    const rows = app.repos.logs.findByRunId(runId, { limit: 5000 });
    expect(rows.filter((r) => r.message.includes('cannot be read'))).toHaveLength(1000);
  });
});
