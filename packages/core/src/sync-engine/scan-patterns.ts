// ---------------------------------------------------------------------------
// SyncVault — how a job's include / exclude patterns are read
// ---------------------------------------------------------------------------
// One definition for the scanner and the job's file watcher (review
// 2026-11-12 #33): the watcher may ignore exactly what the scanner skips, so
// the two must never read a pattern differently.
// ---------------------------------------------------------------------------

import { Minimatch } from 'minimatch';

/**
 * A pattern compiled the way the scanner applies it: `dot` always, and
 * `matchBase` (a slash-free pattern matches the basename) for file patterns.
 */
export function compileScanPattern(pattern: string, matchBase: boolean): Minimatch {
  return new Minimatch(pattern, matchBase ? { dot: true, matchBase: true } : { dot: true });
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
