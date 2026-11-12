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

  // An 8 GiB + 1 byte SPARSE file makes the tar writer throw PACK_TOO_LARGE in
  // pass 2, after the archive has been opened — deterministic, and it costs no
  // disk. Sparse files are a POSIX/tmpfs property; NTFS would write the zeros.
  test('a pack workflow whose second run fails keeps the previous archive (#12)', async () => {
    test.skip(process.platform === 'win32', 'needs a sparse 8 GiB file');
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

    const big = path.join(dirs.sourceDir, 'riesig.bin');
    fs.closeSync(fs.openSync(big, 'w'));
    fs.truncateSync(big, 8 * 1024 ** 3 + 1);

    const failed = await runBackupWorkflowInUi(page, id);
    expect(failed.status).toBe('error');

    // The archive of the first run is still there, byte for byte, and no
    // half-written temp file was left beside it.
    expect(fs.existsSync(archive)).toBe(true);
    expect(sha256(archive)).toBe(before);
    expect(fs.readdirSync(dirs.destDir)).toEqual(['daten.tar.gz']);
  });
});
