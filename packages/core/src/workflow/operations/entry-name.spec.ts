// ---------------------------------------------------------------------------
// SyncVault — archive entry name tests
// ---------------------------------------------------------------------------
// The pure half of M2 (zip-slip in produced archives) and L7 (silent
// collisions). The end-to-end half — the name that actually lands in a real
// ZIP/TAR/7z — lives in `backup.spec.ts`.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { planEntryNames, sanitiseComponent, sanitiseEntryPath } from './entry-name.js';

const itPosix = process.platform !== 'win32' ? it : it.skip;

describe('sanitiseComponent', () => {
  it('folds both separators into one safe component', () => {
    expect(sanitiseComponent('..\\..\\..\\Startup\\evil.exe')).toBe('.._.._.._Startup_evil.exe');
    expect(sanitiseComponent('a/b')).toBe('a_b');
  });

  it('folds C0 controls and DEL', () => {
    expect(sanitiseComponent('two\nlines.txt')).toBe('two_lines.txt');
    expect(sanitiseComponent('carriage\rreturn')).toBe('carriage_return');
    expect(sanitiseComponent('nul\u0000byte')).toBe('nul_byte');
    expect(sanitiseComponent('del\u007fchar')).toBe('del_char');
  });

  it('defuses a drive-letter prefix but leaves an ordinary colon alone', () => {
    expect(sanitiseComponent('C:evil.exe')).toBe('C_evil.exe');
    expect(sanitiseComponent('c:\\windows\\evil')).toBe('c__windows_evil');
    // A colon that is not a drive prefix is an ordinary POSIX filename
    // character — renaming it would touch legitimate files for no gain.
    expect(sanitiseComponent('meeting:notes.txt')).toBe('meeting:notes.txt');
  });

  it('never returns a traversal step or an empty name', () => {
    expect(sanitiseComponent('..')).toBe('__');
    expect(sanitiseComponent('.')).toBe('_');
    expect(sanitiseComponent('')).toBe('_');
  });

  it('leaves an ordinary name untouched', () => {
    expect(sanitiseComponent('Rechnung 2026-03.pdf')).toBe('Rechnung 2026-03.pdf');
    expect(sanitiseComponent('what?*.txt')).toBe('what?*.txt');
  });
});

describe('sanitiseEntryPath', () => {
  itPosix('keeps POSIX directory levels and folds a backslash inside a name', () => {
    expect(sanitiseEntryPath(path.join('sub', 'one.txt'))).toBe('sub/one.txt');
    expect(sanitiseEntryPath(path.join('fotos', '..\\..\\evil.exe'))).toBe('fotos/.._.._evil.exe');
  });

  it('never produces an absolute or traversing entry name', () => {
    const out = sanitiseEntryPath('..\\..\\..\\Startup\\evil.exe');
    expect(out.startsWith('/')).toBe(false);
    expect(out.split('/')).not.toContain('..');
  });
});

describe('planEntryNames', () => {
  const rel = (f: string) => path.basename(f);

  it('leaves distinct names alone and reports no rewrite', () => {
    const planned = planEntryNames(['/a/one.txt', '/b/two.txt'], rel);
    expect(planned.map((p) => p.entryName)).toEqual(['one.txt', 'two.txt']);
    expect(planned.every((p) => p.reason === null)).toBe(true);
  });

  it('suffixes a duplicate instead of letting one file overwrite the other', () => {
    const planned = planEntryNames(['/x/dup.txt', '/y/dup.txt', '/z/dup.txt'], rel);
    expect(planned.map((p) => p.entryName)).toEqual(['dup.txt', 'dup_2.txt', 'dup_3.txt']);
    expect(planned.map((p) => p.reason)).toEqual([null, 'duplicate', 'duplicate']);
  });

  it('treats a case-only difference as a collision', () => {
    // The artifact may be extracted on Windows, where these are one file.
    const planned = planEntryNames(['/x/Report.pdf', '/y/report.pdf'], rel);
    expect(planned.map((p) => p.entryName)).toEqual(['Report.pdf', 'report_2.pdf']);
  });

  it('keeps a dotfile whole when it has to be suffixed', () => {
    const planned = planEntryNames(['/x/.gitignore', '/y/.gitignore'], rel);
    expect(planned.map((p) => p.entryName)).toEqual(['.gitignore', '.gitignore_2']);
  });

  it('reports a sanitised name as unsafe-characters, not as a duplicate', () => {
    const planned = planEntryNames(['/x/a\\b.txt'], rel);
    expect(planned[0]?.entryName).toBe('a_b.txt');
    expect(planned[0]?.reason).toBe('unsafe-characters');
    // The on-disk path is preserved untouched — the writers still have to be
    // able to READ the file.
    expect(planned[0]?.relative).toBe('a\\b.txt');
  });

  it('de-duplicates two names that only collide AFTER sanitising', () => {
    const planned = planEntryNames(['/x/a\\b.txt', '/y/a_b.txt'], rel);
    expect(planned.map((p) => p.entryName)).toEqual(['a_b.txt', 'a_b_2.txt']);
  });
});
