// ---------------------------------------------------------------------------
// SyncVault — a SOURCE inside the backup destination must still be backed up
// ---------------------------------------------------------------------------
// Regression review 2026-10-03: the CORE-20 exclusion ("never pack the
// destination into itself") skipped every input under the destination — and
// so dropped a source that lives INSIDE it (source ~/Documents/Projekt,
// destination ~/Documents). With one source the run hit BackupEmptyError, a
// green step that never wrote a backup; with several, the inner source was
// silently missing from every archive.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBackup } from './backup.js';

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sv-src-in-dest-')));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const ctx = {
  onFileError: (): boolean => true,
  existsInLedger: (): boolean => false,
};

describe('createBackup — source inside the destination', () => {
  it('backs up the inner source together with the other sources', async () => {
    const documents = path.join(tmp, 'Documents');
    const projekt = path.join(documents, 'Projekt');
    const pictures = path.join(tmp, 'Pictures');
    await fsp.mkdir(projekt, { recursive: true });
    await fsp.mkdir(pictures, { recursive: true });
    await fsp.writeFile(path.join(projekt, 'a.txt'), 'A');
    await fsp.writeFile(path.join(pictures, 'b.txt'), 'B');

    const result = await createBackup(
      [path.join(projekt, 'a.txt'), path.join(pictures, 'b.txt')],
      {
        destDir: documents,
        nameTemplate: '%YYYY%MM%DD',
        packed: false,
        format: '7z',
        sourceRoots: [projekt, pictures],
        now: new Date('2026-10-03T12:00:00Z'),
      },
      ctx,
    );

    const all: string[] = [];
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full);
        else all.push(path.relative(result.path, full).split(path.sep).join('/'));
      }
    };
    walk(result.path);
    expect(all.some((f) => f.endsWith('a.txt'))).toBe(true);
    expect(all.some((f) => f.endsWith('b.txt'))).toBe(true);
  });

  it('a single source inside the destination still produces a backup', async () => {
    const documents = path.join(tmp, 'Documents');
    const projekt = path.join(documents, 'Projekt');
    await fsp.mkdir(projekt, { recursive: true });
    await fsp.writeFile(path.join(projekt, 'a.txt'), 'A');

    const result = await createBackup(
      [path.join(projekt, 'a.txt')],
      {
        destDir: documents,
        nameTemplate: 'backup_%YYYY%MM%DD',
        packed: false,
        format: '7z',
        sourceRoots: [projekt],
        now: new Date('2026-10-03T12:00:00Z'),
      },
      ctx,
    );
    expect(fs.existsSync(result.path)).toBe(true);
  });
});
