// ---------------------------------------------------------------------------
// SyncVault E2E — workflow engine, review 2026-11-12 round 3 (real service,
// real filesystem). Every case is run by a click on Start and asserted on
// the files on disk, never on a status alone.
//
//   #6    Bedingtes Löschen: the set conditions are ANDed, and a deleted file
//         lands on the Undo page.
//   #7    Packen keeps each file's folder path inside the archive.
//   #11   Packen → Filter → Ziel is refused at save time.
//   #165  Verschieben removes the source folders it emptied, never the root.
//   #5    A Sicherung whose filter excludes an unreadable folder is clean.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeRealSyncDirs,
  launchRealApp,
  writeFileRel,
  setMtimeRel,
  readRel,
  cleanupRealSync,
  createWorkflowViaApi,
  runBackupWorkflowInUi,
  setAllowedRootsViaApi,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

let dirs: RealSyncDirs;
let app: ElectronApplication;
let page: Page;

const DAY = 24 * 60 * 60 * 1000;

function step(id: string, type: string, config: Record<string, unknown>): Record<string, unknown> {
  return { id, type, config, retryCount: 0, retryDelayMs: 0 };
}

function chain(...ids: string[]): Array<Record<string, unknown>> {
  return ids.slice(1).map((to, i) => ({ id: `e${i + 1}`, from: ids[i], to, condition: 'always' }));
}

/** Central-directory names of a ZIP the pack writer produced (names are stored as is). */
function zipNames(archive: string): string[] {
  const buf = fs.readFileSync(archive);
  const names: string[] = [];
  for (let i = 0; i + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(i) !== 0x02014b50) continue;
    const len = buf.readUInt16LE(i + 28);
    names.push(buf.toString('utf8', i + 46, i + 46 + len));
  }
  return names.sort();
}

async function apiGet<T>(p: Page, url: string): Promise<T> {
  return p.evaluate(async (target) => {
    const token = await window.syncvault.service.getAuthToken();
    const res = await fetch(`http://127.0.0.1:7432${target}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    return (await res.json()) as T;
  }, url) as Promise<T>;
}

test.describe('Workflow engine review 3 — real runs against real folders', () => {
  test.setTimeout(180_000);

  test.beforeEach(async () => {
    dirs = makeRealSyncDirs('sv-engine-r3');
    ({ app, page } = await launchRealApp(dirs.userDataDir));
  });

  test.afterEach(async () => {
    await app.close();
    await cleanupRealSync(dirs);
  });

  test('Bedingtes Löschen deletes only files meeting every condition, into the undo trash (#6)', async () => {
    writeFileRel(dirs.sourceDir, 'alt.pdf', 'Rechnung');
    writeFileRel(dirs.sourceDir, 'alt.tmp', 'Müll');
    writeFileRel(dirs.sourceDir, 'neu.tmp', 'frisch');
    setMtimeRel(dirs.sourceDir, 'alt.pdf', Date.now() - 40 * DAY);
    setMtimeRel(dirs.sourceDir, 'alt.tmp', Date.now() - 40 * DAY);

    const id = await createWorkflowViaApi(page, {
      name: 'Aufräumen',
      roots: [dirs.sourceDir],
      steps: [
        step('source-1', 'source', { path: dirs.sourceDir }),
        step('del-1', 'delete-condition', {
          olderThanDays: 30,
          largerThanKb: 0,
          nameRegex: '\\.tmp$',
        }),
      ],
      edges: chain('source-1', 'del-1'),
    });

    const run = await runBackupWorkflowInUi(page, id);
    expect(run.status, run.errorMessage ?? '').toBe('success');
    expect(fs.readdirSync(dirs.sourceDir).sort()).toEqual(['alt.pdf', 'neu.tmp']);

    const undo = await apiGet<{ data: Array<{ originalPath: string; backupPath: string }> }>(
      page,
      `/api/undo?jobId=${encodeURIComponent(id)}`,
    );
    const row = undo.data.find((u) => u.originalPath.endsWith('alt.tmp'));
    expect(row, JSON.stringify(undo)).toBeDefined();
    expect(fs.readFileSync(row?.backupPath ?? '', 'utf8')).toBe('Müll');
  });

  test('Packen keeps the folder path of two same-named files (#7)', async () => {
    writeFileRel(dirs.sourceDir, '2024/Angebot.docx', 'A 2024');
    writeFileRel(dirs.sourceDir, '2025/Angebot.docx', 'B 2025');
    const id = await createWorkflowViaApi(page, {
      name: 'Packen',
      roots: [dirs.sourceDir, dirs.destDir],
      steps: [
        step('source-1', 'source', { path: dirs.sourceDir }),
        step('pack-1', 'pack', { outputName: 'projekte', format: 'zip' }),
        step('dest-1', 'destination', { path: dirs.destDir }),
      ],
      edges: chain('source-1', 'pack-1', 'dest-1'),
    });

    const run = await runBackupWorkflowInUi(page, id);
    expect(run.status, run.errorMessage ?? '').toBe('success');
    expect(zipNames(path.join(dirs.destDir, 'projekte.zip'))).toEqual([
      '2024/Angebot.docx',
      '2025/Angebot.docx',
    ]);
  });

  test('Packen → Filter → Ziel is refused at save time (#11)', async () => {
    await setAllowedRootsViaApi(page, [dirs.sourceDir, dirs.destDir]);
    const status = await page.evaluate(
      async ({ src, dest }) => {
        const token = await window.syncvault.service.getAuthToken();
        const s = (id: string, type: string, config: Record<string, unknown>) => ({
          id,
          type,
          config,
          retryCount: 0,
          retryDelayMs: 0,
        });
        const res = await fetch('http://127.0.0.1:7432/api/workflows', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            name: 'Ohne Ziel',
            description: '',
            steps: [
              s('source-1', 'source', { path: src }),
              s('pack-1', 'pack', { outputName: 'a', format: 'zip' }),
              s('filter-1', 'filter', { exclude: '*.tmp' }),
              s('dest-1', 'destination', { path: dest }),
            ],
            edges: [
              { id: 'e1', from: 'source-1', to: 'pack-1', condition: 'always' },
              { id: 'e2', from: 'pack-1', to: 'filter-1', condition: 'always' },
              { id: 'e3', from: 'filter-1', to: 'dest-1', condition: 'always' },
            ],
            triggers: [{ type: 'manual' }],
            enabled: true,
          }),
        });
        return { status: res.status, body: (await res.json()) as { code?: string } };
      },
      { src: dirs.sourceDir, dest: dirs.destDir },
    );
    expect(status.status).toBe(400);
    expect(status.body.code).toBe('STEP_NO_DESTINATION');
    expect(fs.readdirSync(dirs.destDir)).toEqual([]);
  });

  test('Verschieben removes the emptied source folders, never the source itself (#165)', async () => {
    writeFileRel(dirs.sourceDir, '2024/01/a.txt', 'Januar');
    writeFileRel(dirs.sourceDir, '2024/02/b.txt', 'Februar');
    fs.mkdirSync(path.join(dirs.sourceDir, 'leer'));
    const id = await createWorkflowViaApi(page, {
      name: 'Verschieben',
      roots: [dirs.sourceDir, dirs.destDir],
      steps: [
        step('source-1', 'source', { path: dirs.sourceDir }),
        step('move-1', 'move', { destPath: dirs.destDir }),
      ],
      edges: chain('source-1', 'move-1'),
    });

    const run = await runBackupWorkflowInUi(page, id);
    expect(run.status, run.errorMessage ?? '').toBe('success');
    expect(readRel(dirs.destDir, '2024/01/a.txt')).toBe('Januar');
    expect(readRel(dirs.destDir, '2024/02/b.txt')).toBe('Februar');
    // The folders the move emptied are gone; a folder that was empty before
    // and the configured source folder stay.
    expect(fs.readdirSync(dirs.sourceDir)).toEqual(['leer']);
  });

  test('a Sicherung whose filter excludes an unreadable folder ends clean (#5)', async () => {
    test.skip(
      process.platform === 'win32' || process.getuid?.() === 0,
      'denies the folder with a POSIX mode',
    );
    writeFileRel(dirs.sourceDir, 'a.txt', 'lesbar');
    writeFileRel(dirs.sourceDir, 'gesperrt/x.txt', 'geheim');
    const locked = path.join(dirs.sourceDir, 'gesperrt');
    fs.chmodSync(locked, 0o000);
    try {
      const id = await createWorkflowViaApi(page, {
        name: 'Sicherung ohne gesperrten Ordner',
        roots: [dirs.sourceDir, dirs.destDir],
        steps: [
          step('source-1', 'source', { path: dirs.sourceDir }),
          step('filter-1', 'filter', { exclude: 'gesperrt/**' }),
          step('dest-1', 'destination', { path: dirs.destDir }),
        ],
        edges: chain('source-1', 'filter-1', 'dest-1'),
      });

      const run = await runBackupWorkflowInUi(page, id);
      expect(run.status, run.errorMessage ?? '').toBe('success');
      expect(fs.readdirSync(dirs.destDir)).toEqual(['a.txt']);
      expect(readRel(dirs.destDir, 'a.txt')).toBe('lesbar');
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });
});
