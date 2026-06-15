// ---------------------------------------------------------------------------
// SyncVault — Shared formatting helpers
// ---------------------------------------------------------------------------
// Single source of truth for `formatDate` / `formatBytes`, previously
// copy-pasted across LogsPage, UndoPage, DashboardPage, JobCard and
// CompareViewPage (the "extract when 3×" rule, UI-03).
//
// PERF: `Intl.DateTimeFormat` / `Intl.NumberFormat` *construction* (locale
// resolution) is the expensive part; `.format()` is cheap. Building one per
// list-row render cost 20–200 constructions per render. We hoist a single
// module-level formatter and reuse it for every call so each render only
// pays the cheap `.format()`.
//
// LOCALE: passing `undefined` as the locale lets the runtime resolve the
// host locale once, preserving the previous behaviour (the app does not
// re-localize numeric/date formatting per i18n language — it follows the OS
// locale, same as before this extraction).
// ---------------------------------------------------------------------------

/** Singleton date+time formatter (medium date, short time). */
const DATE_TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

/** Singleton time-only formatter (HH:MM). */
const TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
});

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

/**
 * Format a millisecond timestamp as a medium date + short time.
 * Returns an em dash for null/0/undefined (no run yet).
 */
export function formatDate(ts: number | null | undefined): string {
  if (!ts) return '—';
  return DATE_TIME_FORMAT.format(new Date(ts));
}

/** Format a timestamp (or Date) as HH:MM in the host locale. */
export function formatTime(ts: number | Date): string {
  return TIME_FORMAT.format(typeof ts === 'number' ? new Date(ts) : ts);
}

/**
 * Human-readable byte count (e.g. `1.5 MB`). Whole numbers for bytes,
 * one decimal place for KB and up. Caps at TB.
 */
export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), BYTE_UNITS.length - 1);
  const unit = BYTE_UNITS[i] ?? 'B';
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${unit}`;
}
