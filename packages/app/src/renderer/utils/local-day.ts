// ---------------------------------------------------------------------------
// SyncVault — the bounds of a day picked in an <input type="date">
// ---------------------------------------------------------------------------
// Review 2026-11-12 #86: `new Date('YYYY-MM-DD')` parses as UTC midnight, but
// the history shows run times in local time. In Germany the filter day ran
// from 02:00 to 02:00 (summer), so a nightly run at 01:00 was hidden by
// "Von 12.06." and shown by "Bis 11.06.". `+ 86_400_000` for the end was also
// wrong on the 23 h / 25 h days of a DST change.
// ---------------------------------------------------------------------------

function parts(ymd: string): [number, number, number] | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
}

/** Local midnight at the start of the day (ms epoch); NaN for an unreadable value. */
export function localDayStart(ymd: string): number {
  const p = parts(ymd);
  return p ? new Date(p[0], p[1], p[2]).getTime() : Number.NaN;
}

/** Local midnight at the start of the NEXT day (exclusive end); NaN for an unreadable value. */
export function localDayEnd(ymd: string): number {
  const p = parts(ymd);
  return p ? new Date(p[0], p[1], p[2] + 1).getTime() : Number.NaN;
}
