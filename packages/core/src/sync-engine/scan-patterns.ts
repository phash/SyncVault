// ---------------------------------------------------------------------------
// SyncVault — how a job's include / exclude patterns are read
// ---------------------------------------------------------------------------
// One definition for the scanner and the job's file watcher (review
// 2026-11-12 #33): the watcher may ignore exactly what the scanner skips, so
// the two must never read a pattern differently.
// ---------------------------------------------------------------------------

import { Minimatch } from 'minimatch';

/**
 * A pattern compiled the way the scanner applies it: `dot` and `nocase`
 * always, and `matchBase` (a slash-free pattern matches the basename) for
 * file patterns.
 *
 * Review 2026-11-12 #8: `nocase`, as in the Sicherung filter step. Scanners
 * and cameras write `SCAN0001.PDF` / `IMG_1234.JPG`; include `*.pdf` used to
 * drop them and the run ended green with nothing copied. Both trees of a job
 * are scanned with the same reading, so a wider exclude hides a file on BOTH
 * sides (a mirror does not delete it), and the watcher shares it too.
 */
export function compileScanPattern(pattern: string, matchBase: boolean): Minimatch {
  return new Minimatch(
    pattern,
    matchBase ? { dot: true, nocase: true, matchBase: true } : { dot: true, nocase: true },
  );
}

/**
 * #32: the folder part of an exclude of the form `<dir-pattern>/**` (not
 * negated) — every file below a matching folder is excluded, so the folder is
 * not walked at all. `undefined` for every other pattern.
 */
export function wholeDirectoryExclude(pattern: string): string | undefined {
  if (pattern.startsWith('!') || !pattern.endsWith('/**') || pattern.length <= 3) return undefined;
  return pattern.slice(0, -3);
}
