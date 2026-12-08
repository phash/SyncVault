// ---------------------------------------------------------------------------
// SyncVault E2E — Sicherung (backup action)
// ---------------------------------------------------------------------------
// Asserts against the DESTINATION FILESYSTEM, never against a status code.
// The ENGINE-B1 post-mortem is why: a sync path that is only unit-tested can
// report success while copying nothing. This suite immediately earned that
// rule twice over — both defects below reported SUCCESS to the unit tests and
// to the API, and both were found by looking at the disk:
//
//   1. `simple-job-mapping.ts` put `type: 'local'` into the `source` step
//      config. `SourceConfigSchema` is `.strict()`, so every Sicherung the
//      builder produced came back 400 and could not be saved at all.
//   2. The workflow executor started a successor as soon as ANY predecessor
//      finished. A two-folder Sicherung therefore ran the `backup` step
//      TWICE, concurrently — and the archive that won the race held only one
//      of the two source folders. The run was green. Half the user's data
//      was missing.
//
// The retention cases matter twice over as well: this is the only place that
// proves the delete guards hold against a real directory containing files
// SyncVault did not create.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  makeRealSyncDirs,
  launchRealApp,
  writeFileRel,
  cleanupRealSync,
  clickStartInUi,
  createBackupWorkflowViaApi,
  getBackupHistoryViaApi,
  listArchiveEntries,
  recordedStepLogs,
  runBackupWorkflowInUi,
  startRunRecorder,
  waitForTerminalRuns,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

// Four serialised runs plus an Electron launch per test. Generous, because a
// timeout here must mean "the feature is broken", never "the box was busy".
const PER_TEST_TIMEOUT_MS = 180_000;

let dirs: RealSyncDirs;
let app: ElectronApplication;
let page: Page;
/** Two source folders, so the archive has to keep the folder level. */
let srcA: string;
let srcB: string;

function pad(value: number, length = 2): string {
  return String(value).padStart(length, '0');
}

/**
 * Deliberately NOT `expandNameTemplate` from core: a test that verifies the
 * artifact's name with the implementation's own expander verifies nothing.
 */
function dateStamp(at: Date): string {
  return `${pad(at.getFullYear(), 4)}${pad(at.getMonth() + 1)}${pad(at.getDate())}`;
}

/**
 * The names a `%YYYY%MM%DD` run could legitimately have produced. Two, not
 * one, when the run straddled midnight — a suite that goes red at 00:00 for
 * no other reason teaches people to re-run rather than to read.
 */
function acceptableDatedNames(base: string, extension: string, startedAt: Date): string[] {
  const stamps = new Set([dateStamp(startedAt), dateStamp(new Date())]);
  return [...stamps].map((stamp) => `${base}_${stamp}${extension}`);
}

/** Destination entries, sorted, so two listings compare directly. */
function destEntries(destDir: string): string[] {
  return fs.readdirSync(destDir).sort();
}

test.describe('Sicherung — real backup runs against a real destination', () => {
  test.setTimeout(PER_TEST_TIMEOUT_MS);

  test.beforeEach(async () => {
    dirs = makeRealSyncDirs('sv-backup');
    srcA = path.join(dirs.root, 'a');
    srcB = path.join(dirs.root, 'b');
    fs.mkdirSync(srcA, { recursive: true });
    fs.mkdirSync(srcB, { recursive: true });
    ({ app, page } = await launchRealApp(dirs.userDataDir));
    // Open before the first Start click: `step:log` is live-only, and the
    // failed-run case reads it. Whether a run finished, and how, comes from
    // its row in `GET /api/runs` (runBackupWorkflowInUi, 0.10.4).
    await startRunRecorder(page);
  });

  test.afterEach(async () => {
    await app.close();
    await cleanupRealSync(dirs);
  });

  // ─────────────────────────────────────────────────────────────────────────
  test('packs both sources into one dated .7z keeping the folder level', async () => {
    writeFileRel(srcA, path.join('sub', 'one.txt'), 'one');
    writeFileRel(srcB, 'two.txt', 'two');

    const startedAt = new Date();
    const id = await createBackupWorkflowViaApi(page, {
      name: 'meinesicherung',
      sources: [srcA, srcB],
      destDir: dirs.destDir,
      format: '7z',
      nameTemplate: 'meinesicherung_%YYYY%MM%DD',
      keepCount: 3,
    });

    const run = await runBackupWorkflowInUi(page, id);
    expect(run.success, 'the Sicherung run reported success').toBe(true);

    // EXACTLY one artifact. Two would mean the `backup` step ran once per
    // source again — the regression that made the archive lose a folder.
    const names = destEntries(dirs.destDir);
    expect(names).toHaveLength(1);
    const archive = names[0] ?? '';
    expect(acceptableDatedNames('meinesicherung', '.7z', startedAt)).toContain(archive);

    // The point of the whole feature: both folders, at their folder level.
    // `a` and `b` are sibling folders, so since review 2026-11-12 #133 they
    // go into the archive in ONE 7-Zip invocation; the names must not change.
    const entries = listArchiveEntries(path.join(dirs.destDir, archive));
    expect(entries).toContain('a/sub/one.txt');
    expect(entries).toContain('b/two.txt');
  });

  // ─────────────────────────────────────────────────────────────────────────
  test('unpacked run produces <dest>/<name>/<source>/… with the real bytes', async () => {
    writeFileRel(srcA, 'one.txt', 'one');
    writeFileRel(srcB, 'two.txt', 'two');

    const startedAt = new Date();
    const id = await createBackupWorkflowViaApi(page, {
      name: 'meinesicherung',
      sources: [srcA, srcB],
      destDir: dirs.destDir,
      format: 'unpacked',
      nameTemplate: 'meinesicherung_%YYYY%MM%DD',
      keepCount: 3,
    });

    const run = await runBackupWorkflowInUi(page, id);
    expect(run.success).toBe(true);

    const names = destEntries(dirs.destDir);
    expect(names).toHaveLength(1);
    const runDir = names[0] ?? '';
    expect(acceptableDatedNames('meinesicherung', '', startedAt)).toContain(runDir);
    expect(fs.statSync(path.join(dirs.destDir, runDir)).isDirectory()).toBe(true);

    // Content, not just presence — a run folder full of empty files would
    // pass an existence check and lose every byte the user asked us to keep.
    expect(fs.readFileSync(path.join(dirs.destDir, runDir, 'a', 'one.txt'), 'utf8')).toBe('one');
    expect(fs.readFileSync(path.join(dirs.destDir, runDir, 'b', 'two.txt'), 'utf8')).toBe('two');
    // Review 2026-11-12 #8: the folder is built as `<name>.tmp` and renamed
    // when complete. What arrives is the user's folders only — no `.tmp`
    // beside it (the length check above) and no staging marker inside it.
    expect(fs.readdirSync(path.join(dirs.destDir, runDir)).sort()).toEqual(['a', 'b']);
  });

  // ─────────────────────────────────────────────────────────────────────────
  test('keeps exactly three backups and removes the oldest', async () => {
    writeFileRel(srcA, 'f.txt', 'x');

    const id = await createBackupWorkflowViaApi(page, {
      name: 'meinesicherung',
      sources: [srcA],
      destDir: dirs.destDir,
      format: 'zip',
      // Seconds in the template so four runs produce four distinct names.
      nameTemplate: 'meinesicherung_%YYYY%MM%DD_%HH%mm%ss',
      keepCount: 3,
    });

    const produced: string[] = [];
    for (let i = 0; i < 4; i++) {
      const run = await runBackupWorkflowInUi(page, id);
      expect(run.success, `run ${i + 1} succeeded`).toBe(true);
      const fresh = destEntries(dirs.destDir).filter((n) => !produced.includes(n));
      expect(fresh, `run ${i + 1} wrote exactly one new artifact`).toHaveLength(1);
      produced.push(fresh[0] ?? '');
      // One second apart, so the %ss token differs between runs.
      if (i < 3) await new Promise((r) => setTimeout(r, 1100));
    }

    const onDisk = destEntries(dirs.destDir);
    expect(onDisk).toHaveLength(3);
    // The OLDEST is the one that went, and the three newest are the ones left.
    expect(onDisk).not.toContain(produced[0]);
    expect(onDisk).toEqual(produced.slice(1).sort());

    // The ledger followed the disk: the pruned row is gone, not orphaned.
    const history = await getBackupHistoryViaApi(page, id);
    expect(history).toHaveLength(3);
    expect(history.every((a) => a.exists)).toBe(true);
    expect(history.some((a) => path.basename(a.path) === produced[0])).toBe(false);
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Field feedback 2026-12 (WP6): a daily run folder kept forever filled a
  // NAS. The card warns, the confirmed fix limits it — and the limit really
  // deletes on disk.
  test('the card warns about unlimited run folders and its fix keeps three', async () => {
    writeFileRel(srcA, 'f.txt', 'x');
    const id = await createBackupWorkflowViaApi(page, {
      name: 't2backup',
      sources: [srcA],
      destDir: dirs.destDir,
      format: 'unpacked',
      nameTemplate: 't2backup_%YYYY%MM%DD_%HH%mm%ss',
      keepCount: 0,
    });

    await page.keyboard.press('Control+2');
    await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });
    await expect(page.getByTestId(`job-unbounded-backup-${id}`)).toBeVisible({ timeout: 15_000 });
    await page.getByTestId(`job-limit-backups-${id}`).click();
    await page.getByRole('alertdialog').getByRole('button', { name: '3 behalten' }).click();
    await expect(page.getByTestId(`job-unbounded-backup-${id}`)).toHaveCount(0, {
      timeout: 15_000,
    });

    const produced: string[] = [];
    for (let i = 0; i < 4; i++) {
      const run = await runBackupWorkflowInUi(page, id);
      expect(run.success, `run ${i + 1} succeeded`).toBe(true);
      const fresh = destEntries(dirs.destDir).filter((n) => !produced.includes(n));
      expect(fresh, `run ${i + 1} wrote exactly one new run folder`).toHaveLength(1);
      produced.push(fresh[0] ?? '');
      if (i < 3) await new Promise((r) => setTimeout(r, 1100));
    }
    expect(destEntries(dirs.destDir)).toEqual(produced.slice(1).sort());
    expect(fs.readFileSync(path.join(dirs.destDir, produced[3] ?? '', 'a', 'f.txt'), 'utf8')).toBe(
      'x',
    );
  });

  // ─────────────────────────────────────────────────────────────────────────
  test('never touches a stranger file in the destination', async () => {
    writeFileRel(srcA, 'f.txt', 'x');
    // One unrelated name, one that deliberately shares the job's prefix — the
    // case a filename-glob retention would happily delete.
    fs.writeFileSync(path.join(dirs.destDir, 'urlaubsfotos.7z'), 'holiday');
    fs.writeFileSync(path.join(dirs.destDir, 'meinesicherung_fremd.zip'), 'not ours');
    // And a folder, because an unpacked artifact is a directory and the
    // guard has to refuse a directory it never recorded just as firmly.
    fs.mkdirSync(path.join(dirs.destDir, 'meinesicherung_altbestand'));
    fs.writeFileSync(path.join(dirs.destDir, 'meinesicherung_altbestand', 'keep.txt'), 'mine');

    const id = await createBackupWorkflowViaApi(page, {
      name: 'meinesicherung',
      sources: [srcA],
      destDir: dirs.destDir,
      format: 'zip',
      nameTemplate: 'meinesicherung_%YYYY%MM%DD_%HH%mm%ss',
      keepCount: 1,
    });

    for (let i = 0; i < 4; i++) {
      const run = await runBackupWorkflowInUi(page, id);
      expect(run.success, `run ${i + 1} succeeded`).toBe(true);
      if (i < 3) await new Promise((r) => setTimeout(r, 1100));
    }

    expect(fs.readFileSync(path.join(dirs.destDir, 'urlaubsfotos.7z'), 'utf8')).toBe('holiday');
    expect(fs.readFileSync(path.join(dirs.destDir, 'meinesicherung_fremd.zip'), 'utf8')).toBe(
      'not ours',
    );
    expect(
      fs.readFileSync(path.join(dirs.destDir, 'meinesicherung_altbestand', 'keep.txt'), 'utf8'),
    ).toBe('mine');

    // Three strangers plus the single kept backup — nothing more, nothing
    // less, after four prunes.
    expect(destEntries(dirs.destDir)).toHaveLength(4);
  });

  // ─────────────────────────────────────────────────────────────────────────
  test('a second run on the same day gets _2 and leaves the first intact', async () => {
    writeFileRel(srcA, 'f.txt', 'x');

    const id = await createBackupWorkflowViaApi(page, {
      name: 'meinesicherung',
      sources: [srcA],
      destDir: dirs.destDir,
      format: 'zip',
      nameTemplate: 'meinesicherung_%YYYY%MM%DD',
      keepCount: 0,
    });

    const first = await runBackupWorkflowInUi(page, id);
    expect(first.success).toBe(true);
    const afterFirst = destEntries(dirs.destDir);
    expect(afterFirst).toHaveLength(1);
    const firstName = afterFirst[0] ?? '';
    const firstBytes = fs.readFileSync(path.join(dirs.destDir, firstName));

    const second = await runBackupWorkflowInUi(page, id);
    expect(second.success).toBe(true);
    const afterSecond = destEntries(dirs.destDir);

    expect(afterSecond).toHaveLength(2);
    expect(afterSecond.some((f) => f.includes('_2'))).toBe(true);
    // Byte-for-byte, not just the size: "nothing is ever overwritten" is the
    // invariant, and a same-size overwrite is exactly what a size check misses.
    expect(fs.readFileSync(path.join(dirs.destDir, firstName)).equals(firstBytes)).toBe(true);
  });

  // ─────────────────────────────────────────────────────────────────────────
  test('a failed run leaves the destination exactly as it was', async () => {
    // The failure is injected portably — no `chmod`, which Windows ignores
    // for directories and root ignores everywhere: before the second run the
    // source folder is REMOVED (an unplugged drive). The source step fails,
    // and the backup step refuses to write an artifact with a failed step in
    // its upstream cone (R38, BACKUP_INCOMPLETE_SOURCES) — on every platform
    // and for every user. (An EMPTY source would not do: that is deliberately
    // a Warning, not an error — see the BackupEmptyError branch in
    // workflow-executor.ts and the test below.)
    writeFileRel(srcA, 'f.txt', 'x');

    const id = await createBackupWorkflowViaApi(page, {
      name: 'meinesicherung',
      sources: [srcA],
      destDir: dirs.destDir,
      format: 'zip',
      nameTemplate: 'meinesicherung_%YYYY%MM%DD_%HH%mm%ss',
      keepCount: 1,
    });

    const ok = await runBackupWorkflowInUi(page, id);
    expect(ok.success).toBe(true);
    const before = destEntries(dirs.destDir);
    expect(before).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 1100));

    // Remove the source so the run fails. The retention step hangs off an
    // on-success edge and must therefore not run at all — with keepCount 1 a
    // retention pass would otherwise be entitled to prune.
    fs.rmSync(srcA, { recursive: true, force: true });
    expect(fs.existsSync(srcA)).toBe(false);
    const failed = await runBackupWorkflowInUi(page, id);

    // The run really ran, and really failed — not "nothing happened" — and
    // its row in the history says why (0.10.4).
    expect(failed.status, 'the blocked run is recorded as failed').toBe('error');
    expect(failed.errorMessage ?? '').toMatch(/Source folder is not available/);

    // Nothing written, nothing deleted, and no partial `.tmp` left behind.
    expect(destEntries(dirs.destDir)).toEqual(before);
    expect(destEntries(dirs.destDir).some((n) => n.endsWith('.tmp'))).toBe(false);

    // Retention never spoke, because the on-success edge was never followed.
    const logs = await recordedStepLogs(page, failed.runId);
    expect(logs.some((l) => l.stepId === 'retention-1')).toBe(false);

    // And the ledger still holds the one backup that does exist.
    const history = await getBackupHistoryViaApi(page, id);
    expect(history).toHaveLength(1);
    expect(path.basename(history[0]?.path ?? '')).toBe(before[0]);
  });

  // ─────────────────────────────────────────────────────────────────────────
  test('an empty source is reported as a warning and writes nothing (review 2026-11-12 #65)', async () => {
    writeFileRel(srcA, 'f.txt', 'x');

    const id = await createBackupWorkflowViaApi(page, {
      name: 'meinesicherung',
      sources: [srcA],
      destDir: dirs.destDir,
      format: 'zip',
      nameTemplate: 'meinesicherung_%YYYY%MM%DD_%HH%mm%ss',
      keepCount: 1,
    });
    const ok = await runBackupWorkflowInUi(page, id);
    expect(ok.success).toBe(true);
    const before = destEntries(dirs.destDir);
    expect(before).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 1100));

    // The folder is still there, but empty: data moved away by another tool.
    fs.rmSync(path.join(srcA, 'f.txt'));
    const empty = await runBackupWorkflowInUi(page, id);

    // Not green — a nightly run that backed up nothing must not look like one
    // that did — and the history says why.
    expect(empty.status).toBe('warning');
    expect(empty.errorMessage ?? '').toMatch(/Found no files to back up/);
    // Nothing written, and the one real backup is neither replaced nor pruned.
    expect(destEntries(dirs.destDir)).toEqual(before);
    const history = await getBackupHistoryViaApi(page, id);
    expect(history).toHaveLength(1);
    expect(path.basename(history[0]?.path ?? '')).toBe(before[0]);
  });

  // ─────────────────────────────────────────────────────────────────────────
  test('Stop during a tar.gz Sicherung writes nothing and frees the next start (review 2026-11-12 #63)', async () => {
    // Random bytes do not compress: enough to keep gzip busy for a few seconds.
    for (let i = 0; i < 40; i++) {
      writeFileRel(srcA, `f${String(i).padStart(2, '0')}.bin`, randomBytes(2_000_000));
    }
    const id = await createBackupWorkflowViaApi(page, {
      name: 'stopcheck',
      sources: [srcA],
      destDir: dirs.destDir,
      format: 'tar.gz',
      nameTemplate: 'stopcheck_%YYYY%MM%DD_%HH%mm%ss',
      keepCount: 3,
    });

    await clickStartInUi(page, id);
    const stop = page.getByTestId(`job-stop-${id}`);
    await expect(stop).toBeVisible({ timeout: 30_000 });
    await stop.click();

    const rows = await waitForTerminalRuns(page, id, { minRuns: 1, timeoutMs: 60_000 });
    expect(rows.find((r) => r.status !== 'skipped')?.status).toBe('cancelled');
    // The row says "cancelled" at once; the run lets go of the workflow (and
    // cleans up its staging) when the writer has seen the Stop. Start shows
    // again only then.
    await expect(page.getByTestId(`job-start-${id}`)).toBeVisible({ timeout: 30_000 });
    // Nothing published, nothing half-written, nothing recorded.
    await expect.poll(() => destEntries(dirs.destDir), { timeout: 10_000 }).toEqual([]);
    expect(await getBackupHistoryViaApi(page, id)).toEqual([]);

    // The next start is accepted (not "already running") and really writes.
    const next = await runBackupWorkflowInUi(page, id);
    expect(next.success, next.errorMessage ?? '').toBe(true);
    const names = destEntries(dirs.destDir);
    expect(names).toHaveLength(1);
    expect(names[0]?.endsWith('.tar.gz')).toBe(true);
  });

  // ─────────────────────────────────────────────────────────────────────────
  test('the history list matches what is on disk', async () => {
    writeFileRel(srcA, 'f.txt', 'x');

    const id = await createBackupWorkflowViaApi(page, {
      name: 'meinesicherung',
      sources: [srcA],
      destDir: dirs.destDir,
      format: 'zip',
      nameTemplate: 'meinesicherung_%YYYY%MM%DD_%HH%mm%ss',
      keepCount: 3,
    });

    for (let i = 0; i < 4; i++) {
      const run = await runBackupWorkflowInUi(page, id);
      expect(run.success, `run ${i + 1} succeeded`).toBe(true);
      if (i < 3) await new Promise((r) => setTimeout(r, 1100));
    }
    const onDisk = destEntries(dirs.destDir);
    expect(onDisk).toHaveLength(3);

    const shown = await getBackupHistoryViaApi(page, id);
    expect(shown).toHaveLength(3);
    expect(shown.map((a) => path.basename(a.path)).sort()).toEqual(onDisk);
    expect(shown.every((a) => a.exists)).toBe(true);
    // The recorded size is the artifact's real size, not a placeholder.
    for (const artifact of shown) {
      expect(artifact.size).toBe(fs.statSync(artifact.path).size);
      expect(artifact.kind).toBe('archive');
    }

    // A backup the user deleted by hand shows as gone rather than as a
    // phantom entry — the reason `exists` is resolved per request.
    fs.rmSync(path.join(dirs.destDir, onDisk[0] ?? ''));
    const afterManualDelete = await getBackupHistoryViaApi(page, id);
    expect(afterManualDelete.filter((a) => a.exists)).toHaveLength(2);
    expect(afterManualDelete.filter((a) => !a.exists)).toHaveLength(1);
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Review 2026-11-12 #98: an archive damaged on the destination after the
  // run must not keep looking intact. Truncation shows in the list on its
  // own; a changed byte at the same size only the "Prüfen" re-hash finds.
  test('Letzte Sicherungen flags a damaged archive, and Prüfen finds a changed byte (#98)', async () => {
    writeFileRel(srcA, 'f.txt', randomBytes(4096).toString('hex'));
    const id = await createBackupWorkflowViaApi(page, {
      name: 'pruefsicherung',
      sources: [srcA],
      destDir: dirs.destDir,
      format: 'zip',
      nameTemplate: 'pruefsicherung_%YYYY%MM%DD_%HH%mm%ss',
      keepCount: 3,
    });
    const run = await runBackupWorkflowInUi(page, id);
    expect(run.success).toBe(true);
    const [artifact] = await getBackupHistoryViaApi(page, id);
    if (artifact === undefined) throw new Error('no ledger row after a green run');
    expect(artifact.sha256).toMatch(/^[0-9a-f]{64}$/);

    // Flip one byte in the middle: same size, different content.
    const bytes = fs.readFileSync(artifact.path);
    const middle = Math.floor(bytes.length / 2);
    bytes[middle] = (bytes[middle] ?? 0) ^ 0xff;
    fs.writeFileSync(artifact.path, bytes);

    const card = page.getByRole('listitem', { name: 'pruefsicherung' });
    await card.locator('button[aria-expanded]').first().click();
    const verify = page.getByTestId(`verify-${artifact.id}`);
    await verify.waitFor({ timeout: 15_000 });
    await verify.click();
    await expect(page.getByTestId(`verify-result-${artifact.id}`)).toContainText(/Abweichung/, {
      timeout: 30_000,
    });
    // The file the user sees on disk is untouched by the check.
    expect(fs.readFileSync(artifact.path).equals(bytes)).toBe(true);

    // Truncated: the list itself says so, before anyone clicks.
    fs.truncateSync(artifact.path, Math.floor(bytes.length / 2));
    const [after] = await getBackupHistoryViaApi(page, id);
    expect(after).toMatchObject({ exists: true, sizeMismatch: true });
  });
});
