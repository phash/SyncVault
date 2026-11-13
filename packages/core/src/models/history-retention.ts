// ---------------------------------------------------------------------------
// SyncVault — how long the run history is kept (review 2026-11-12 #37)
// ---------------------------------------------------------------------------
// Every run writes one log row per copied or deleted file, and nothing ever
// removed them: an hourly mirror over a busy folder grew the database by tens
// of MB a day, without bound, and deleting such a job blocked the service for
// seconds. Finished runs older than this many days are pruned with their log
// rows (Settings › Verlauf). 0 keeps everything. No imports, so the renderer
// bundle (which aliases `@syncvault/core` to types.ts) can use it too.
// ---------------------------------------------------------------------------

export const HISTORY_RETENTION_DAYS_KEY = 'historyRetentionDays';
export const DEFAULT_HISTORY_RETENTION_DAYS = 90;
/** 0 = keep the history for ever. */
export const MIN_HISTORY_RETENTION_DAYS = 0;
export const MAX_HISTORY_RETENTION_DAYS = 3650;

const DAY_MS = 24 * 60 * 60 * 1000;

function parseWhole(value: string | null | undefined): number | null {
  if (value === null || value === undefined || !/^\s*\d+\s*$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

/** What the settings route accepts: whole days from 0 to 3650. */
export function isValidHistoryRetentionValue(value: string): boolean {
  const n = parseWhole(value);
  return n !== null && n >= MIN_HISTORY_RETENTION_DAYS && n <= MAX_HISTORY_RETENTION_DAYS;
}

/** The days to keep, read from settings: missing or unreadable → 90, too large → 3650. */
export function parseHistoryRetentionDays(get: (key: string) => string | null | undefined): number {
  const n = parseWhole(get(HISTORY_RETENTION_DAYS_KEY));
  if (n === null) return DEFAULT_HISTORY_RETENTION_DAYS;
  return Math.min(MAX_HISTORY_RETENTION_DAYS, n);
}

/** Finished runs that ended before this moment are pruned; null = keep all. */
export function historyCutoff(days: number, now: number): number | null {
  return days <= 0 ? null : now - days * DAY_MS;
}
