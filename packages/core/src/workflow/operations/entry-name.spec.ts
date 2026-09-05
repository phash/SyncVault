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

  // ── S1 ──────────────────────────────────────────────────────────────────
  // Win32 trims trailing dots and spaces off every path component, so a
  // component that merely *normalises* to `..` is the same traversal step as
  // one that already equals it. Folding only the literal `..` let
  // `Fotos/.. /.. /evil2.exe` through — one level above the extraction
  // directory on any Windows extractor.
  it('folds a component that only BECOMES `..` after Win32 normalisation', () => {
    expect(sanitiseComponent('.. ')).toBe('___');
    expect(sanitiseComponent('...')).toBe('___');
    expect(sanitiseComponent('.. .')).toBe('____');
    expect(sanitiseComponent('. ')).toBe('__');
    expect(sanitiseComponent('   ')).toBe('___');
    // Whatever the spelling, nothing that Win32 could read as `.` or `..`
    // survives.
    for (const spelling of ['..', '.. ', '...', '.', '. ', '..  ', '. . ']) {
      const out = sanitiseComponent(spelling);
      expect(out.replace(/[. ]+$/, '')).not.toBe('.');
      expect(out.replace(/[. ]+$/, '')).not.toBe('..');
      expect(out).not.toBe('');
    }
  });

  it('strips a trailing dot so a Windows restore cannot collide silently', () => {
    // `report.pdf.` and `report.pdf` are ONE file on NTFS. They are two
    // distinct strings here, so the L7 de-duplicator could not see the
    // collision until both map to the same name.
    expect(sanitiseComponent('report.pdf.')).toBe('report.pdf');
    expect(sanitiseComponent('notiz ')).toBe('notiz');
    // A dot or space that is not TRAILING is ordinary and stays put.
    expect(sanitiseComponent('a.b.c')).toBe('a.b.c');
    expect(sanitiseComponent('mein bericht.pdf')).toBe('mein bericht.pdf');
    expect(sanitiseComponent(' .hidden')).toBe(' .hidden');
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

  // S1: the collision the de-duplicator could not see, because the two names
  // differ as strings and are the same file on the restore target.
  it('de-duplicates `report.pdf.` against `report.pdf`', () => {
    const planned = planEntryNames(['/x/report.pdf.', '/y/report.pdf'], rel);
    expect(planned.map((p) => p.entryName)).toEqual(['report.pdf', 'report_2.pdf']);
    // The first one WAS renamed, and the user is told so.
    expect(planned[0]?.reason).toBe('unsafe-characters');
    expect(planned[1]?.reason).toBe('duplicate');
  });
});
