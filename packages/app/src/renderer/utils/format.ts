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

/** Singleton time formatter with seconds (HH:MM:SS) — one per live log row (#25). */
const TIME_WITH_SECONDS_FORMAT = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

/** One relative-time formatter per UI language (construction is the cost). */
const RELATIVE_FORMATS = new Map<string, Intl.RelativeTimeFormat>();

/**
 * Review 2026-11-12 #95: "in 5 minutes" / "in 3 Stunden" / "dans 2 jours" in
 * the UI language. Text, so it follows the i18n language (dates follow the
 * OS locale). Minutes below an hour, hours below a day, days beyond; never
 * "in 0".
 */
export function formatRelativeFromNow(diffMs: number, language: string): string {
  let rtf = RELATIVE_FORMATS.get(language);
  if (!rtf) {
    rtf = new Intl.RelativeTimeFormat(language, { numeric: 'always', style: 'long' });
    RELATIVE_FORMATS.set(language, rtf);
  }
  const minutes = Math.max(1, Math.round(diffMs / 60_000));
  if (minutes < 60) return rtf.format(minutes, 'minute');
  if (minutes < 1440) return rtf.format(Math.round(minutes / 60), 'hour');
  return rtf.format(Math.round(minutes / 1440), 'day');
}

/**
 * Review 2026-11-12 #166/#170: how long a run took — "45 s", "12 min 3 s",
 * "1 h 2 min". Units, not a clock, so it never reads as a time of day. The
 * unit symbols are the same in every shipped locale.
 */
export function formatRunDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '\u2014';
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return minutes > 0 ? `${hours} h ${minutes} min` : `${hours} h`;
  if (minutes > 0) return seconds > 0 ? `${minutes} min ${seconds} s` : `${minutes} min`;
  return `${seconds} s`;
}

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
 * Format a timestamp (or Date) as HH:MM:SS in the host locale. The live log
 * calls it per row on every render: `toLocaleTimeString` with options built a
 * fresh ICU formatter each time (Review 2026-11-12 #25).
 */
export function formatTimeWithSeconds(ts: number | Date): string {
  return TIME_WITH_SECONDS_FORMAT.format(ts);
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
