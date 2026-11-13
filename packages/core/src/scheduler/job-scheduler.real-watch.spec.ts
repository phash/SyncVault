// ---------------------------------------------------------------------------
// SyncVault — JobScheduler real-chokidar watcher tests (WATCHER-B1)
// ---------------------------------------------------------------------------
// `job-scheduler.spec.ts` mocks `chokidar` entirely, which is the right
// choice for most of that file but is exactly the weak proof the WATCHER-B1
// re-review warned about: an assertion that the `ignored` option merely
// EXISTS in the options object passes even if the pattern never matches
// anything, or matches everything. This file drives a REAL chokidar watcher
// against a real temp directory so the fix is proven on both sides:
//   1. a staging tree (`.sv-stage-*` holding our own marker) never fires the
//      trigger — the loop this exists to close;
//   2. an ordinary file in the SAME watched directory still fires it — so an
//      over-broad `ignored` cannot silently disable the watcher instead,
//      which would be a worse bug than the one being fixed.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobScheduler } from './job-scheduler.js';
import { JobType, ConflictStrategy, TriggerType } from '../models/types.js';
import type { Job } from '../models/types.js';
import { STAGING_MARKER_NAME } from '../workflow/operations/backup.js';

const DEBOUNCE_MS = 40;
/** Comfortably past one debounce window, short enough to keep the suite fast. */
const SETTLE_MS = 350;

function makeJob(watchPath: string, filters: Job['filters'] = {}): Job {
  return {
    id: 'watcher-b1-job',
    name: 'WATCHER-B1 job',
    description: '',
    type: JobType.Backup,
    source: { type: 'local', path: watchPath },
    destination: { type: 'local', path: watchPath },
    triggers: [{ type: TriggerType.FileWatcher, debounceMs: DEBOUNCE_MS }],
    filters,
    options: {
      conflictStrategy: ConflictStrategy.NewerWins,
      deleteOrphans: false,
    },
    enabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('JobScheduler file watcher vs. Sicherung staging (WATCHER-B1)', () => {
  let dir: string;
  let scheduler: JobScheduler | undefined;

  afterEach(() => {
    scheduler?.stop();
    scheduler = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('does not re-trigger on our own staging tree, but does on an ordinary file', async () => {
    dir = mkdtempSync(join(tmpdir(), 'sv-watcher-b1-'));
    scheduler = new JobScheduler();
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    scheduler.start([makeJob(dir)]);
    // Let chokidar finish its initial scan of the (empty) directory before
    // the real assertions start — `ignoreInitial: true` already suppresses
    // events for pre-existing entries, this is only about the watcher being
    // fully armed for what comes next.
    await wait(SETTLE_MS);

    // Simulate exactly what `planGroupForSevenZip` does: create the staging
    // dir, write the marker FIRST, then hardlink files into it, inside the
    // SAME directory the job watches (staging lives inside the source root
    // since S7).
    // Real gaps between each step, not one synchronous burst: a synchronous
    // create-then-delete can vanish before chokidar's inotify watch on the
    // new subdirectory is even set up, which would make "no trigger fired"
    // true for the wrong reason (a missed event, not a filtered one) and
    // pass identically whether or not `ignored` is wired up. Spacing the
    // steps out also matches how `planGroupForSevenZip` actually behaves —
    // real hardlinking and a real 7z invocation are not instantaneous.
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
    expect(triggerHandler).not.toHaveBeenCalled();

    // An ordinary file in the same watched directory MUST still fire the
    // trigger — otherwise an over-broad `ignored` silently disabled the
    // watcher entirely, which is the worse bug the re-review called out.
    writeFileSync(join(dir, 'urlaub.jpg'), 'echtes foto');
    await vi.waitFor(() => expect(triggerHandler).toHaveBeenCalledTimes(1), {
      timeout: 5_000,
    });
    expect(triggerHandler).toHaveBeenCalledWith({
      jobId: 'watcher-b1-job',
      triggerType: TriggerType.FileWatcher,
    });
  });
});

// Review 2026-11-12 #33 / #23: the watcher ignores what the scanner skips —
// hidden folders, excluded files, the engine's own temp files — and does not
// walk or watch through links (the scanner does not follow them either).
describe('JobScheduler file watcher ignores what the scan skips (#33, #23)', () => {
  let dir: string;
  let outside: string | undefined;
  let scheduler: JobScheduler | undefined;

  afterEach(() => {
    scheduler?.stop();
    scheduler = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (outside) rmSync(outside, { recursive: true, force: true });
    outside = undefined;
  });

  it('no trigger for .git, an excluded file or a temp file; one for an ordinary file', async () => {
    dir = mkdtempSync(join(tmpdir(), 'sv-watch-ignore-'));
    mkdirSync(join(dir, '.git'));
    scheduler = new JobScheduler();
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);
    scheduler.start([makeJob(dir, { exclude: ['*.tmp'] })]);
    await wait(SETTLE_MS);

    writeFileSync(join(dir, '.git', 'index'), 'git');
    await wait(100);
    writeFileSync(join(dir, 'a.tmp'), 'scratch');
    await wait(100);
    writeFileSync(join(dir, 'x.txt.svtmp-0f8e2c1a-1b2c-4d3e-8f90-123456789abc'), 'half');
    await wait(SETTLE_MS);
    expect(triggerHandler).not.toHaveBeenCalled();

    writeFileSync(join(dir, 'a.txt'), 'real');
    await vi.waitFor(() => expect(triggerHandler).toHaveBeenCalledTimes(1), { timeout: 5_000 });
  });

  it.skipIf(process.platform === 'win32')(
    'a change behind a linked folder does not trigger',
    async () => {
      dir = mkdtempSync(join(tmpdir(), 'sv-watch-link-'));
      outside = mkdtempSync(join(tmpdir(), 'sv-watch-link-target-'));
      writeFileSync(join(outside, 'elsewhere.txt'), 'x');
      symlinkSync(outside, join(dir, 'linked'));
      scheduler = new JobScheduler();
      const triggerHandler = vi.fn();
      scheduler.on('job:trigger', triggerHandler);
      scheduler.start([makeJob(dir)]);
      await wait(SETTLE_MS);

      writeFileSync(join(outside, 'elsewhere.txt'), 'changed');
      writeFileSync(join(outside, 'new.txt'), 'new');
      await wait(SETTLE_MS);
      expect(triggerHandler).not.toHaveBeenCalled();

      writeFileSync(join(dir, 'a.txt'), 'real');
      await vi.waitFor(() => expect(triggerHandler).toHaveBeenCalledTimes(1), {
        timeout: 5_000,
      });
    },
  );

  // A job whose source folder is ITSELF a link or junction: the sync follows
  // it (resolveSafePath), so the watcher must watch what it points to.
  // `followSymlinks: false` alone watched only the link entry.
  it.skipIf(process.platform === 'win32')(
    'a source folder that is itself a link is watched, without a run at start',
    async () => {
      dir = mkdtempSync(join(tmpdir(), 'sv-watch-linkroot-'));
      outside = mkdtempSync(join(tmpdir(), 'sv-watch-linkroot-target-'));
      const linkRoot = join(dir, 'praxisdaten');
      symlinkSync(outside, linkRoot);
      scheduler = new JobScheduler();
      const triggerHandler = vi.fn();
      scheduler.on('job:trigger', triggerHandler);
      scheduler.start([makeJob(linkRoot)]);
      await wait(SETTLE_MS);
      expect(triggerHandler).not.toHaveBeenCalled();

      writeFileSync(join(outside, 'befund.pdf'), 'neu');
      await vi.waitFor(() => expect(triggerHandler).toHaveBeenCalledTimes(1), {
        timeout: 5_000,
      });
    },
  );
});
