// ---------------------------------------------------------------------------
// Review 2026-11-12 #198 — the staging name stays within the 255-unit /
// 255-byte name limit of NTFS and SMB shares.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  ACCESS_PROBE_PREFIX,
  executorTempPath,
  isAccessProbeName,
  isExecutorTempName,
  sweepExecutorTempFiles,
} from './temp-files.js';

const RUN = '0b9d6a3c-1f2e-4c5d-8e7f-1234567890ab';
const fits = (name: string): boolean =>
  name.length <= 255 && Buffer.byteLength(name, 'utf8') <= 255;

describe('executorTempPath (#198)', () => {
  it('leaves a short name as <target>.svtmp-<id>', () => {
    const target = join('/data', 'dst', 'report.pdf');
    expect(executorTempPath(target, RUN)).toBe(`${target}.svtmp-${RUN}`);
  });

  it('trims a 250-character name into the limit and keeps the staging shape', () => {
    const target = join('/data', 'dst', `${'a'.repeat(246)}.pdf`);
    const tmp = executorTempPath(target, RUN);
    expect(dirname(tmp)).toBe(dirname(target));
    expect(fits(basename(tmp))).toBe(true);
    expect(isExecutorTempName(basename(tmp))).toBe(true);
  });

  it('counts UTF-8 bytes and never splits a character', () => {
    const target = join('/nas', `${'ü'.repeat(120)}.txt`);
    const name = basename(executorTempPath(target, RUN));
    expect(fits(name)).toBe(true);
    expect(name).not.toContain('�');
    expect(Buffer.from(name, 'utf8').toString('utf8')).toBe(name);
    expect(isExecutorTempName(name)).toBe(true);
  });

  it('never splits a surrogate pair', () => {
    const target = join('/nas', `${'😀'.repeat(70)}.txt`);
    const name = basename(executorTempPath(target, RUN));
    expect(fits(name)).toBe(true);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(name)).toBe(false);
  });

  it('gives two long names with the same beginning different staging names', () => {
    const a = executorTempPath(join('/d', `${'x'.repeat(240)}-one.txt`), RUN);
    const b = executorTempPath(join('/d', `${'x'.repeat(240)}-two.txt`), RUN);
    expect(a).not.toBe(b);
  });
});

describe('sweepExecutorTempFiles reports what it left (review 2026-11-12 #13)', () => {
  it('counts a staging file spared as too young and one of an active run', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sv-sweep-skip-'));
    try {
      const young = join(root, `big.iso.svtmp-${RUN}`);
      await writeFile(young, 'cut off mid-copy');
      const other = '1b9d6a3c-1f2e-4c5d-8e7f-1234567890ab';
      const active = join(root, `a.txt.svtmp-${other}`);
      await writeFile(active, 'being written');
      const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
      await utimes(active, old, old);
      const result = await sweepExecutorTempFiles(root, { isRunActive: (id) => id === other });
      expect(result.removed).toEqual([]);
      expect(result.skipped).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

// Review 2026-11-12 #29: a folder below the root that cannot be listed
// (`System Volume Information` on a drive root, a share folder the service
// account was not granted) is not a staging file that failed — it will never
// be listable, and as an "error" it kept the job queued for a full walk at
// every start.
describe('sweepExecutorTempFiles and folders it cannot list (#29)', () => {
  const posixUser = process.platform !== 'win32' && process.getuid?.() !== 0;

  it.runIf(posixUser)('reports an unlistable subfolder apart from errors', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sv-sweep-locked-'));
    const locked = join(root, 'System Volume Information');
    try {
      const old = join(root, `a.txt.svtmp-${RUN}`);
      await writeFile(old, 'left by a crash');
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      await utimes(old, twoHoursAgo, twoHoursAgo);
      await mkdir(locked);
      await chmod(locked, 0o000);

      const result = await sweepExecutorTempFiles(root);

      expect(result.removed).toEqual([old]);
      expect(result.errors).toEqual([]);
      expect(result.unreadableDirs.map((d) => d.path)).toEqual([locked]);
    } finally {
      await chmod(locked, 0o755).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it('a root it cannot list stays an error (a share still waking up)', async () => {
    const root = join(tmpdir(), `sv-sweep-missing-${RUN}`);
    const result = await sweepExecutorTempFiles(root);
    expect(result.errors.map((e) => e.path)).toEqual([root]);
    expect(result.unreadableDirs).toEqual([]);
  });
});

// Review 2026-11-12 #115: the folder check's probe file is engine debris, but
// only in the exact shape the check writes — a user's own
// `.syncvault-access-probe-notes` stays user data.
describe('isAccessProbeName (#115)', () => {
  it('matches the shape the folder check writes', () => {
    expect(isAccessProbeName(`${ACCESS_PROBE_PREFIX}${RUN}`)).toBe(true);
  });

  it('never matches a user name that merely starts alike', () => {
    expect(isAccessProbeName(`${ACCESS_PROBE_PREFIX}notes`)).toBe(false);
    expect(isAccessProbeName(`x${ACCESS_PROBE_PREFIX}${RUN}`)).toBe(false);
    expect(isAccessProbeName(`${ACCESS_PROBE_PREFIX}${RUN}.txt`)).toBe(false);
  });
});
