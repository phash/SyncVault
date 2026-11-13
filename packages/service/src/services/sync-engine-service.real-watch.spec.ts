// ---------------------------------------------------------------------------
// SyncVault — SyncEngineService real-chokidar workflow watcher tests
// (WATCHER-B1)
// ---------------------------------------------------------------------------
// `addWorkflowToScheduler`'s file-watcher trigger watches the upstream
// `source` step's directory with NO `ignored` filter before this fix. Since
// S7 moved the `backup` step's 7z hardlink staging tree INSIDE that same
// source root, a Sicherung workflow with a file-watcher trigger re-triggered
// itself on its own staging churn — unboundedly, because the 30 s debounce is
// re-armed by the run's own output.
//
// This drives REAL chokidar events (no mock) rather than asserting on the
// `watch()` options object, which would pass even if the `ignored` pattern
// never matched anything or matched everything.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { TriggerType, STAGING_MARKER_NAME } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';
import type { SyncEngineService } from './sync-engine-service.js';

const DEBOUNCE_MS = 40;
/** Comfortably past one debounce window, short enough to keep the suite fast. */
const SETTLE_MS = 350;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('SyncEngineService workflow file watcher vs. Sicherung staging (WATCHER-B1)', () => {
  let app: FastifyInstance;
  let syncEngine: SyncEngineService;
  let dir: string;

  beforeEach(async () => {
    app = await createTestServer();
    syncEngine = app.syncEngine;
    dir = mkdtempSync(join(tmpdir(), 'sv-wf-watcher-b1-'));
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not re-trigger runWorkflow on our own staging tree, but does on an ordinary file', async () => {
    // Spied, not mocked: the call itself is the signal a trigger fired.
    // `runWorkflow` is left free to run for real against a workflow id that
    // does not exist in the DB — it rejects with "Workflow not found", which
    // `addWorkflowToScheduler`'s own `.catch(...)` swallows into a log call,
    // exactly like a real cron/file-watcher error would be handled.
    const runWorkflowSpy = vi.spyOn(syncEngine, 'runWorkflow');

    syncEngine.addWorkflowToScheduler({
      id: 'watcher-b1-workflow',
      enabled: true,
      triggers: [{ type: TriggerType.FileWatcher, debounceMs: DEBOUNCE_MS }],
      steps: [{ type: 'source', config: { path: dir } }],
    });
    // Let chokidar finish arming before the real assertions start.
    await wait(SETTLE_MS);

    // Real gaps between steps — see the sibling JobScheduler test for why a
    // synchronous burst is not a reliable proof either way.
    const staging = join(dir, '.sv-stage-abc123');
    mkdirSync(staging);
    await wait(100);
    writeFileSync(
      join(staging, STAGING_MARKER_NAME),
      JSON.stringify({
        tool: 'SyncVault',
        purpose: 'backup-staging',
        version: 1,
        pid: process.pid,
        createdAt: new Date().toISOString(),
      }),
      'utf8',
    );
    await wait(100);
    writeFileSync(join(staging, 'existing.txt'), 'hardlinked content');
    await wait(100);
    // The cleanup `finally`: a further change plus two unlinks.
    writeFileSync(join(staging, 'existing.txt'), 'hardlinked content, bumped');
    await wait(100);
    rmSync(join(staging, 'existing.txt'));
    await wait(100);
    rmSync(join(staging, STAGING_MARKER_NAME));
    await wait(100);
    rmSync(staging, { recursive: true, force: true });

    await wait(SETTLE_MS);
    expect(runWorkflowSpy).not.toHaveBeenCalled();

    // An ordinary file in the same watched directory MUST still fire the
    // trigger — otherwise an over-broad `ignored` silently disabled the
    // watcher entirely, which is the worse bug the re-review called out.
    writeFileSync(join(dir, 'urlaub.jpg'), 'echtes foto');
    await vi.waitFor(() => expect(runWorkflowSpy).toHaveBeenCalledTimes(1), {
      timeout: 5_000,
    });
    expect(runWorkflowSpy).toHaveBeenCalledWith('watcher-b1-workflow', 'watcher');

    syncEngine.removeWorkflowFromScheduler('watcher-b1-workflow');
  });

  // Review 2026-11-12 #31: the backup's destination reaches INTO the watched
  // source through a link (a junction or subst on Windows) — the save check
  // compares spellings and lets it through. Every run's own archive then
  // started the next run, forever.
  it.skipIf(process.platform === 'win32')(
    'does not start itself again for its own archive written into the source through a link',
    async () => {
      const src = join(dir, 'src');
      const archiv = join(src, 'archiv');
      mkdirSync(archiv, { recursive: true });
      const dest = join(dir, 'dest');
      symlinkSync(archiv, dest);
      const runWorkflowSpy = vi.spyOn(syncEngine, 'runWorkflow');

      syncEngine.addWorkflowToScheduler({
        id: 'own-archive-workflow',
        enabled: true,
        triggers: [{ type: TriggerType.FileWatcher, debounceMs: DEBOUNCE_MS }],
        steps: [
          { type: 'source', config: { path: src } },
          { type: 'backup', config: { destDir: dest, nameTemplate: 'sich', packed: true } },
        ],
      });
      await wait(SETTLE_MS);

      writeFileSync(join(dest, 'sich_2026.zip'), 'archive');
      await wait(100);
      rmSync(join(dest, 'sich_2026.zip'));
      await wait(SETTLE_MS);
      expect(runWorkflowSpy).not.toHaveBeenCalled();

      writeFileSync(join(src, 'brief.txt'), 'a real change');
      await vi.waitFor(() => expect(runWorkflowSpy).toHaveBeenCalledTimes(1), { timeout: 5_000 });

      syncEngine.removeWorkflowFromScheduler('own-archive-workflow');
    },
  );

  // Review 2026-11-12 #24: a Sicherung over two folders watched only the
  // first. A change in the second never started a run — real chokidar here,
  // because the point is that the second tree really is being watched.
  it('starts a Sicherung for a change in its SECOND source folder', async () => {
    const first = join(dir, 'praxisdaten');
    const second = join(dir, 'scans');
    mkdirSync(first);
    mkdirSync(second);
    const runWorkflowSpy = vi.spyOn(syncEngine, 'runWorkflow');

    syncEngine.addWorkflowToScheduler({
      id: 'two-sources',
      enabled: true,
      triggers: [
        { type: TriggerType.FileWatcher, debounceMs: DEBOUNCE_MS },
        { type: TriggerType.FileAdded, debounceMs: DEBOUNCE_MS },
      ],
      steps: [
        { type: 'source', config: { path: first } },
        { type: 'source', config: { path: second } },
      ],
    });
    await wait(SETTLE_MS);

    writeFileSync(join(second, 'befund.pdf'), 'nur im zweiten Ordner');

    await vi.waitFor(() => expect(runWorkflowSpy).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    expect(runWorkflowSpy).toHaveBeenCalledWith('two-sources', 'watcher');
    // One watcher for both triggers: one change is one run, not two.
    await wait(SETTLE_MS);
    expect(runWorkflowSpy).toHaveBeenCalledTimes(1);

    // Unscheduled: nothing is watched any more.
    syncEngine.removeWorkflowFromScheduler('two-sources');
    writeFileSync(join(first, 'nach-dem-entfernen.txt'), 'x');
    await wait(SETTLE_MS);
    expect(runWorkflowSpy).toHaveBeenCalledTimes(1);
  });

  // Review 2026-11-12 #33 / #23: the executor's temp files and changes behind
  // a linked folder (the source step does not follow links) start no run.
  it.skipIf(process.platform === 'win32')(
    'ignores temp files and changes behind a link, but not an ordinary file',
    async () => {
      const outside = mkdtempSync(join(tmpdir(), 'sv-wf-watch-link-target-'));
      try {
        writeFileSync(join(outside, 'elsewhere.txt'), 'x');
        symlinkSync(outside, join(dir, 'linked'));
        const runWorkflowSpy = vi.spyOn(syncEngine, 'runWorkflow');
        syncEngine.addWorkflowToScheduler({
          id: 'ignore-own',
          enabled: true,
          triggers: [{ type: TriggerType.FileWatcher, debounceMs: DEBOUNCE_MS }],
          steps: [{ type: 'source', config: { path: dir } }],
        });
        await wait(SETTLE_MS);

        writeFileSync(join(dir, 'x.txt.svtmp-0f8e2c1a-1b2c-4d3e-8f90-123456789abc'), 'half');
        await wait(100);
        writeFileSync(join(outside, 'elsewhere.txt'), 'changed');
        await wait(SETTLE_MS);
        expect(runWorkflowSpy).not.toHaveBeenCalled();

        writeFileSync(join(dir, 'befund.pdf'), 'echt');
        await vi.waitFor(() => expect(runWorkflowSpy).toHaveBeenCalledTimes(1), {
          timeout: 5_000,
        });
        syncEngine.removeWorkflowFromScheduler('ignore-own');
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  // A source step whose folder is itself a link or junction: the source step
  // follows it, so the watcher must watch what it points to.
  it.skipIf(process.platform === 'win32')(
    'starts a Sicherung for a change inside a source folder that is itself a link',
    async () => {
      const outside = mkdtempSync(join(tmpdir(), 'sv-wf-watch-linkroot-target-'));
      try {
        const linkRoot = join(dir, 'praxisdaten');
        symlinkSync(outside, linkRoot);
        const runWorkflowSpy = vi.spyOn(syncEngine, 'runWorkflow');
        syncEngine.addWorkflowToScheduler({
          id: 'link-root',
          enabled: true,
          triggers: [{ type: TriggerType.FileWatcher, debounceMs: DEBOUNCE_MS }],
          steps: [{ type: 'source', config: { path: linkRoot } }],
        });
        await wait(SETTLE_MS);
        expect(runWorkflowSpy).not.toHaveBeenCalled();

        writeFileSync(join(outside, 'befund.pdf'), 'neu');
        await vi.waitFor(() => expect(runWorkflowSpy).toHaveBeenCalledTimes(1), {
          timeout: 5_000,
        });
        syncEngine.removeWorkflowFromScheduler('link-root');
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );
});
