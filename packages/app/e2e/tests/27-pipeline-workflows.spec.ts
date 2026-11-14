// ---------------------------------------------------------------------------
// SyncVault E2E — advanced-editor workflows against a real destination
// (review 2026-11-12 #69 and #12, real service, real filesystem)
// ---------------------------------------------------------------------------
// Both cases are workflows the pipeline editor saves (copy-action and
// pack-action are WORKFLOW_ONLY), run by a click on Start, and asserted on
// the destination's bytes, never on a status alone.
//
//   #69  Source -> Kopieren: a file EDITED in the source since the last run
//        failed every rerun with EEXIST, and the destination kept the old
//        version.
//   #12  Source -> Packen -> Ziel: the writer truncated last run's archive in
//        place and deleted it when the run failed. A failed second run left
//        no archive at all.
//   #4   Two sources with the same file name -> one Ziel: the second file
//        replaced the first in the same run, and the run was green.
//   #104 / #105  A rerun whose destination mtimes are an hour off (FAT32
//        after the DST change) failed every file with EEXIST; a new file is
//        now staged under a temp name and never left torn under its own.
//   #7   A Sicherung whose source holds the app's own data folder failed
//        every run; now that folder is left out and the rest backed up.
//   (3) #10  A filter step that leaves dot names out dropped `.env` but let
//        `.ssh/id_rsa` and `.git/config` through; the editor's default
//        (dot names included) must really land in the destination.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  makeRealSyncDirs,
  launchRealApp,
  writeFileRel,
  setMtimeRel,
  readRel,
  collectRelativePaths,
  cleanupRealSync,
  createWorkflowViaApi,
  runBackupWorkflowInUi,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

let dirs: RealSyncDirs;
let app: ElectronApplication;
let page: Page;

function sha256(p: string): string {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

test.describe('Advanced-editor workflows — real runs against a real destination', () => {
  test.setTimeout(180_000);

  test.beforeEach(async () => {
    dirs = makeRealSyncDirs('sv-pipeline-wf');
    ({ app, page } = await launchRealApp(dirs.userDataDir));
  });

  test.afterEach(async () => {
    await app.close();
    await cleanupRealSync(dirs);
  });

  test('a copy workflow brings a file edited in the source up to date (#69)', async () => {
    writeFileRel(dirs.sourceDir, 'bericht.docx', 'Version 1');
    writeFileRel(dirs.sourceDir, 'unveraendert.txt', 'bleibt');

    const id = await createWorkflowViaApi(page, {
      name: 'Kopieren',
      roots: [dirs.sourceDir, dirs.destDir],
      steps: [
        {
          id: 'source-1',
          type: 'source',
          config: { path: dirs.sourceDir },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'copy-1',
          type: 'copy',
          config: { destPath: dirs.destDir },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' }],
    });

    const first = await runBackupWorkflowInUi(page, id);
    expect(first.success).toBe(true);
    expect(readRel(dirs.destDir, 'bericht.docx')).toBe('Version 1');

    // The user edits the report: new content, clearly newer mtime.
    writeFileRel(dirs.sourceDir, 'bericht.docx', 'Version 2, deutlich länger');
    setMtimeRel(dirs.sourceDir, 'bericht.docx', Date.now() + 10_000);

    const second = await runBackupWorkflowInUi(page, id);
    expect(second.status, second.errorMessage ?? '').toBe('success');
    expect(readRel(dirs.destDir, 'bericht.docx')).toBe('Version 2, deutlich länger');
    expect(readRel(dirs.destDir, 'unveraendert.txt')).toBe('bleibt');
    expect(fs.readdirSync(dirs.destDir).sort()).toEqual(['bericht.docx', 'unveraendert.txt']);
  });

  // Review 2026-11-12 #46: the overwrite above kept no copy of the previous
  // version — a damaged source file replaced the last good one for good. Now
  // the previous version is on the Undo page and comes back from there.
  test('a workflow overwrite can be undone from the Undo page (#46)', async () => {
    writeFileRel(dirs.sourceDir, 'rechnung.xlsx', 'gute Version');

    const id = await createWorkflowViaApi(page, {
      name: 'Kopieren mit Rückweg',
      roots: [dirs.sourceDir, dirs.destDir],
      steps: [
        {
          id: 'source-1',
          type: 'source',
          config: { path: dirs.sourceDir },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'dest-1',
          type: 'destination',
          config: { path: dirs.destDir },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'dest-1', condition: 'always' }],
    });

    expect((await runBackupWorkflowInUi(page, id)).success).toBe(true);
    // The source file is damaged: new bytes, newer mtime.
    writeFileRel(dirs.sourceDir, 'rechnung.xlsx', 'BESCHÄDIGT, verschlüsselt');
    setMtimeRel(dirs.sourceDir, 'rechnung.xlsx', Date.now() + 10_000);
    const second = await runBackupWorkflowInUi(page, id);
    expect(second.status, second.errorMessage ?? '').toBe('success');
    expect(readRel(dirs.destDir, 'rechnung.xlsx')).toBe('BESCHÄDIGT, verschlüsselt');

    // The Undo page lists the previous version, under the workflow's name.
    await page.keyboard.press('Control+5');
    await page.waitForSelector('[data-testid="page-undo"]', { timeout: 10_000 });
    const row = page.locator('tr[data-testid^="undo-row-"]', { hasText: 'rechnung.xlsx' });
    await expect(row).toHaveCount(1, { timeout: 10_000 });
    await expect(row).toContainText('Kopieren mit Rückweg');
    await row.getByRole('button', { name: 'rechnung.xlsx wiederherstellen' }).click();
    const dialog = page.getByRole('alertdialog');
    await dialog.getByRole('button', { name: 'Ersetzen' }).click();

    await expect
      .poll(() => readRel(dirs.destDir, 'rechnung.xlsx'), { timeout: 10_000 })
      .toBe('gute Version');
    await expect(row).toHaveCount(0, { timeout: 10_000 });
  });

  test('two sources with the same file name do not overwrite each other (#4)', async () => {
    const srcA = path.join(dirs.sourceDir, 'ProjektA');
    const srcB = path.join(dirs.sourceDir, 'ProjektB');
    writeFileRel(srcA, 'Notizen.docx', 'Notizen aus A');
    writeFileRel(srcB, 'Notizen.docx', 'Notizen aus B, neuer');
    setMtimeRel(srcB, 'Notizen.docx', Date.now() + 60_000);
    writeFileRel(srcB, 'nur-b.txt', 'b');

    const step = (id: string, type: string, config: Record<string, unknown>) => ({
      id,
      type,
      config,
      retryCount: 0,
      retryDelayMs: 0,
    });
    const id = await createWorkflowViaApi(page, {
      name: 'Zwei Quellen',
      roots: [dirs.sourceDir, dirs.destDir],
      steps: [
        step('source-1', 'source', { path: srcA }),
        step('source-2', 'source', { path: srcB }),
        step('dest-1', 'destination', { path: dirs.destDir }),
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'dest-1', condition: 'always' },
        { id: 'e2', from: 'source-2', to: 'dest-1', condition: 'always' },
      ],
    });

    const run = await runBackupWorkflowInUi(page, id);

    // Never green over a file that is missing from the destination.
    expect(run.status).toBe('error');
    expect(readRel(dirs.destDir, 'Notizen.docx')).toBe('Notizen aus A');
    expect(readRel(dirs.destDir, 'nur-b.txt')).toBe('b');
  });

  test('a rerun with every destination mtime an hour off stays green (#104, #105)', async () => {
    writeFileRel(dirs.sourceDir, 'a.txt', 'Inhalt A');
    writeFileRel(dirs.sourceDir, 'ordner/b.txt', 'Inhalt B');

    const id = await createWorkflowViaApi(page, {
      name: 'Kopie auf Stick',
      roots: [dirs.sourceDir, dirs.destDir],
      steps: [
        {
          id: 'source-1',
          type: 'source',
          config: { path: dirs.sourceDir },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'copy-1',
          type: 'copy',
          config: { destPath: dirs.destDir },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' }],
    });

    const first = await runBackupWorkflowInUi(page, id);
    expect(first.status, first.errorMessage ?? '').toBe('success');
    // FAT32 after the autumn DST change: every file reads one hour newer.
    for (const rel of ['a.txt', 'ordner/b.txt']) {
      const full = path.join(dirs.destDir, rel);
      setMtimeRel(dirs.destDir, rel, fs.statSync(full).mtimeMs + 3_600_000);
    }

    const second = await runBackupWorkflowInUi(page, id);
    expect(second.status, second.errorMessage ?? '').toBe('success');
    expect(readRel(dirs.destDir, 'a.txt')).toBe('Inhalt A');
    expect(readRel(dirs.destDir, 'ordner/b.txt')).toBe('Inhalt B');
    // No staged temp file was left beside the copies.
    expect(fs.readdirSync(dirs.destDir).sort()).toEqual(['a.txt', 'ordner']);
    expect(fs.readdirSync(path.join(dirs.destDir, 'ordner'))).toEqual(['b.txt']);
  });

  // An 8 GiB + 1 byte SPARSE file makes the tar writer throw PACK_TOO_LARGE in
  // pass 2, after the archive has been opened — deterministic, and it costs no
  // disk. Sparse files are a POSIX/tmpfs property; NTFS would write the zeros.
  test('a pack workflow whose second run fails keeps the previous archive (#12)', async () => {
    test.skip(process.platform === 'win32', 'makes the destination read-only with a POSIX mode');
    writeFileRel(dirs.sourceDir, 'a.txt', 'alpha');
    writeFileRel(dirs.sourceDir, 'b.txt', 'beta');

    const id = await createWorkflowViaApi(page, {
      name: 'Packen',
      roots: [dirs.sourceDir, dirs.destDir],
      steps: [
        {
          id: 'source-1',
          type: 'source',
          config: { path: dirs.sourceDir },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'pack-1',
          type: 'pack',
          config: { outputName: 'daten', format: 'tar.gz' },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'dest-1',
          type: 'destination',
          config: { path: dirs.destDir },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'pack-1', condition: 'always' },
        { id: 'e2', from: 'pack-1', to: 'dest-1', condition: 'on-success' },
      ],
    });

    const first = await runBackupWorkflowInUi(page, id);
    expect(first.success, first.errorMessage ?? '').toBe(true);
    const archive = path.join(dirs.destDir, 'daten.tar.gz');
    expect(fs.existsSync(archive)).toBe(true);
    const before = sha256(archive);

    // The second run cannot write into the destination. (It used to fail on
    // an 8 GiB + 1 member; TAR now writes such sizes in base-256, #107.)
    writeFileRel(dirs.sourceDir, 'c.txt', 'gamma');
    fs.chmodSync(dirs.destDir, 0o555);
    let failed: Awaited<ReturnType<typeof runBackupWorkflowInUi>>;
    try {
      failed = await runBackupWorkflowInUi(page, id);
    } finally {
      fs.chmodSync(dirs.destDir, 0o755);
    }
    expect(failed.status).toBe('error');

    // The archive of the first run is still there, byte for byte, and no
    // half-written temp file was left beside it.
    expect(fs.existsSync(archive)).toBe(true);
    expect(sha256(archive)).toBe(before);
    expect(fs.readdirSync(dirs.destDir)).toEqual(['daten.tar.gz']);
  });
});

// #7: the app's own data folder inside a Sicherung's source. The data folder
// is pointed into the source (SYNCVAULT_DATA_DIR), which puts it on the
// always-denied list exactly as %APPDATA%\SyncVault is under C:\Users\Name.
test.describe('A Sicherung over a folder holding the app data (#7)', () => {
  test.setTimeout(180_000);

  test.beforeEach(async () => {
    dirs = makeRealSyncDirs('sv-pipeline-own-data');
    ({ app, page } = await launchRealApp(dirs.userDataDir, {
      SYNCVAULT_DATA_DIR: path.join(dirs.sourceDir, 'appdata'),
    }));
  });

  test.afterEach(async () => {
    await app.close();
    await cleanupRealSync(dirs);
  });

  test('backs up everything else and does not fail', async () => {
    writeFileRel(dirs.sourceDir, 'brief.txt', 'Brief');
    writeFileRel(dirs.sourceDir, 'fotos/urlaub.jpg', 'jpg');
    writeFileRel(dirs.sourceDir, 'appdata/syncvault.db', 'lebende Datenbank');

    const id = await createWorkflowViaApi(page, {
      name: 'Profil',
      roots: [dirs.sourceDir, dirs.destDir],
      steps: [
        {
          id: 'source-1',
          type: 'source',
          config: { path: dirs.sourceDir },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dirs.destDir, nameTemplate: 'profil_%YYYY%MM%DD', packed: false },
          retryCount: 3,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    });

    const run = await runBackupWorkflowInUi(page, id);
    expect(run.status, run.errorMessage ?? '').toBe('success');
    const artifact = fs.readdirSync(dirs.destDir).find((n) => n.startsWith('profil_'));
    expect(artifact).toBeDefined();
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else files.push(path.relative(path.join(dirs.destDir, artifact as string), full));
      }
    };
    walk(path.join(dirs.destDir, artifact as string));
    expect(files.some((f) => f.endsWith('brief.txt'))).toBe(true);
    expect(files.some((f) => f.endsWith('urlaub.jpg'))).toBe(true);
    expect(files.some((f) => f.endsWith('syncvault.db'))).toBe(false);
  });
  for (const includeHidden of [false, true]) {
    test(`a filter step with includeHidden ${String(includeHidden)} treats dot folders like dot files (review 3 #10)`, async () => {
      writeFileRel(dirs.sourceDir, 'docs/a.txt', 'a');
      writeFileRel(dirs.sourceDir, '.env', 'SECRET=1');
      writeFileRel(dirs.sourceDir, '.ssh/id_rsa', 'key');
      writeFileRel(dirs.sourceDir, '.config/a.txt', 'cfg');
      writeFileRel(dirs.sourceDir, 'docs/x.tmp', 'tmp');

      const id = await createWorkflowViaApi(page, {
        name: `Filter ${String(includeHidden)}`,
        roots: [dirs.sourceDir, dirs.destDir],
        steps: [
          {
            id: 'source-1',
            type: 'source',
            config: { path: dirs.sourceDir },
            retryCount: 0,
            retryDelayMs: 0,
          },
          {
            id: 'filter-1',
            type: 'filter',
            config: { exclude: '*.tmp', includeHidden },
            retryCount: 0,
            retryDelayMs: 0,
          },
          {
            id: 'dest-1',
            type: 'destination',
            config: { path: dirs.destDir },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [
          { id: 'e1', from: 'source-1', to: 'filter-1', condition: 'always' },
          { id: 'e2', from: 'filter-1', to: 'dest-1', condition: 'always' },
        ],
      });

      const run = await runBackupWorkflowInUi(page, id);
      expect(run.status, run.errorMessage ?? '').toBe('success');
      const landed = collectRelativePaths(dirs.destDir)
        .map((p) => p.split(path.sep).join('/'))
        .sort();
      expect(landed).toEqual(
        includeHidden ? ['.config/a.txt', '.env', '.ssh/id_rsa', 'docs/a.txt'] : ['docs/a.txt'],
      );
    });
  }
});
