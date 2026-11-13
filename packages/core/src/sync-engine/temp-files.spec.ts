// ---------------------------------------------------------------------------
// Review 2026-11-12 #198 — the staging name stays within the 255-unit /
// 255-byte name limit of NTFS and SMB shares.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { basename, dirname, join } from 'node:path';
import { executorTempPath, isExecutorTempName } from './temp-files.js';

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
