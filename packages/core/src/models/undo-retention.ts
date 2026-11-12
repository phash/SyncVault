// ---------------------------------------------------------------------------
// SyncVault — Undo retention settings (review 2026-11-12 #13)
// ---------------------------------------------------------------------------
// "Wiederherstellen > Automatische Bereinigung" stored a maximum age and a
// maximum size that nothing read: the engine kept every undo copy exactly 30
// days, with no size limit. These are the two settings as the engine applies
// them. The age keeps the key the page has always written (its old default,
// 30 days, is the engine's default too). The size does NOT: the old page
// started at 1024 MB and saved both keys on every click, so most users who
// ever saved there have `undoSizeLimitMb = 1024` stored without having chosen
// it. That value was never applied; read as a cap after the update it would
// have deleted restore copies above 1 GB at the next start. The cap therefore
// lives under a new key, and the old one is ignored.
// ---------------------------------------------------------------------------

export const UNDO_AGE_LIMIT_KEY = 'undoAgeLimitDays';
export const UNDO_SIZE_LIMIT_KEY = 'undoMaxSizeMb';
/** Written by the Undo page before the cap was applied — never read as one. */
export const LEGACY_UNDO_SIZE_LIMIT_KEY = 'undoSizeLimitMb';

export const DEFAULT_UNDO_AGE_DAYS = 30;
export const MIN_UNDO_AGE_DAYS = 1;
export const MAX_UNDO_AGE_DAYS = 365;
export const MIN_UNDO_SIZE_MB = 1;
export const MAX_UNDO_SIZE_MB = 102_400;

const DAY_MS = 24 * 60 * 60 * 1000;
const MB = 1024 * 1024;

export interface UndoRetention {
  /** How long an undo copy is kept. */
  ageMs: number;
  /**
   * The most bytes all undo copies together may hold, oldest removed first.
   * `null` = no limit — the behaviour before the setting existed, kept while
   * the user has not set one, so an update never starts deleting copies the
   * user did not ask to lose.
   */
  maxBytes: number | null;
}

function parseWhole(value: string | null | undefined): number | null {
  if (value === null || value === undefined || !/^\s*\d+\s*$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * What the settings route accepts: a whole number in range. An empty size
 * means "no size limit" and is accepted too.
 */
export function isValidUndoRetentionValue(key: string, value: string): boolean {
  if (key === UNDO_SIZE_LIMIT_KEY && value.trim() === '') return true;
  const n = parseWhole(value);
  if (n === null) return false;
  if (key === UNDO_AGE_LIMIT_KEY) return n >= MIN_UNDO_AGE_DAYS && n <= MAX_UNDO_AGE_DAYS;
  if (key === UNDO_SIZE_LIMIT_KEY) return n >= MIN_UNDO_SIZE_MB && n <= MAX_UNDO_SIZE_MB;
  return true;
}

/**
 * The retention to apply, read from settings. A missing or unreadable age
 * falls back to 30 days; an out-of-range one is clamped. A missing or
 * unreadable size means "no limit".
 */
export function parseUndoRetention(get: (key: string) => string | null | undefined): UndoRetention {
  const age = parseWhole(get(UNDO_AGE_LIMIT_KEY));
  const ageDays =
    age === null || age === 0
      ? DEFAULT_UNDO_AGE_DAYS
      : Math.min(MAX_UNDO_AGE_DAYS, Math.max(MIN_UNDO_AGE_DAYS, age));
  const size = parseWhole(get(UNDO_SIZE_LIMIT_KEY));
  const maxBytes =
    size === null || size === 0
      ? null
      : Math.min(MAX_UNDO_SIZE_MB, Math.max(MIN_UNDO_SIZE_MB, size)) * MB;
  return { ageMs: ageDays * DAY_MS, maxBytes };
}
