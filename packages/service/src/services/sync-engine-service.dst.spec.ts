// ---------------------------------------------------------------------------
// SyncVault — a nightly Sicherung on the spring-forward night (review 2026-11-12 #71)
// ---------------------------------------------------------------------------
// Workflow schedules use node-cron directly. On 2027-03-28 (Europe/Berlin)
// it drops the 02:00 slot with no run and no "missed" row. The engine's
// spring-forward guard runs it once at 03:00 CEST.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';

const previousTz = process.env['TZ'];
process.env['TZ'] = 'Europe/Berlin';

const { TriggerType } = await import('@syncvault/core');
const { createTestServer } = await import('../test-helpers.js');

const berlin = new Date(Date.UTC(2027, 0, 1, 12)).getHours() === 13;

describe.runIf(berlin)('a workflow schedule on the spring-forward night (#71)', () => {
  let app: FastifyInstance;
  let base: string;

  beforeEach(async () => {
    app = await createTestServer();
    base = mkdtempSync(join(tmpdir(), 'sv-dst-'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await app.close();
    rmSync(base, { recursive: true, force: true });
  });

  afterAll(() => {
    if (previousTz === undefined) delete process.env['TZ'];
    else process.env['TZ'] = previousTz;
  });

  it('runs the 02:00 Sicherung once that night, and leaves no timer when removed', async () => {
    const workflow = app.repos.workflows.create({
      name: 'Sicherung',
      description: '',
      steps: [
        { id: 'source-1', type: 'source', config: { path: base }, retryCount: 0, retryDelayMs: 0 },
      ],
      edges: [],
      triggers: [{ type: TriggerType.Schedule, cron: '0 2 * * *' }],
      enabled: true,
    });
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
      now: new Date('2027-03-28T00:30:00Z'),
    });
    const runWorkflow = vi.spyOn(app.syncEngine, 'runWorkflow').mockResolvedValue('run');
    app.syncEngine.addWorkflowToScheduler(workflow);

    await vi.advanceTimersByTimeAsync(90 * 60 * 1000);
    expect(runWorkflow).toHaveBeenCalledTimes(1);
    expect(runWorkflow).toHaveBeenCalledWith(workflow.id, 'schedule');

    // A year later, removed shortly before the gap: its guard goes with it.
    app.syncEngine.removeWorkflowFromScheduler(workflow.id);
    vi.setSystemTime(new Date('2028-03-26T00:30:00Z'));
    app.syncEngine.addWorkflowToScheduler(workflow);
    app.syncEngine.removeWorkflowFromScheduler(workflow.id);
    await vi.advanceTimersByTimeAsync(90 * 60 * 1000);
    expect(runWorkflow).toHaveBeenCalledTimes(1);
  });
});
