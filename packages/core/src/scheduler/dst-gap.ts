// ---------------------------------------------------------------------------
// SyncVault — schedule slots in the spring-forward gap (review 2026-11-12 #71)
// ---------------------------------------------------------------------------
// When the clock jumps forward (Europe/Berlin: last Sunday of March, 02:00 →
// 03:00) a wall time such as 02:00 does not exist. node-cron 4 cannot map it
// to an instant and drops the whole day: the builder default "täglich 02:00"
// did not run that night, and no "missed" row or log line said so — the
// scheduler never saw the slot.
//
// The guard here runs such a slot ONCE, at the instant of the jump (03:00
// CEST), as Vixie cron does. A day whose schedule also has a regular slot at
// that very instant needs no extra run: node-cron fires that one. Times are
// the process's local time, like the cron tasks themselves (no `timezone`
// option is passed to `cron.schedule`).
// ---------------------------------------------------------------------------

import cron from 'node-cron';
import { MISSED_RUN_TOLERANCE_MS } from './cron-options.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** setTimeout holds at most ~24.8 days; longer waits are re-armed in steps. */
const MAX_TIMER_STEP_MS = 24 * DAY_MS;
/** How far ahead a gap slot is looked for (one switch a year, plus slack). */
const DEFAULT_HORIZON_DAYS = 400;

type DayField = ReadonlyArray<number | string>;

function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** node-cron's day-of-month reading: numbers and `L`. */
function matchesDayOfMonth(field: DayField, year: number, month: number, day: number): boolean {
  return field.includes(day) || (field.includes('L') && day === lastDayOfMonth(year, month));
}

/** node-cron's day-of-week reading: numbers, `n#k` and `nL`. */
function matchesDayOfWeek(field: DayField, year: number, month: number, day: number): boolean {
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  for (const value of field) {
    if (value === weekday) return true;
    if (typeof value !== 'string') continue;
    const nth = /^([0-7])#([1-5])$/.exec(value);
    if (nth) {
      if (Number(nth[1]) % 7 === weekday && Math.floor((day - 1) / 7) + 1 === Number(nth[2])) {
        return true;
      }
      continue;
    }
    const last = /^([0-7])L$/i.exec(value);
    if (last && Number(last[1]) % 7 === weekday && day + 7 > lastDayOfMonth(year, month)) {
      return true;
    }
  }
  return false;
}

/** The instant the local UTC offset changes between `lo` and `hi` (ms). */
function transitionInstant(lo: number, hi: number): number {
  const offsetLo = new Date(lo).getTimezoneOffset();
  while (hi - lo > 60_000) {
    const mid = lo + Math.floor((hi - lo) / 2 / 60_000) * 60_000;
    if (new Date(mid).getTimezoneOffset() === offsetLo) lo = mid;
    else hi = mid;
  }
  return hi;
}

/** True when the local wall time does not exist (JS moves it forward). */
function inGap(year: number, month: number, day: number, h: number, m: number, s: number): boolean {
  const d = new Date(year, month - 1, day, h, m, s);
  return d.getDate() !== day || d.getHours() !== h || d.getMinutes() !== m;
}

/**
 * The next instant after `from` at which a slot of `expression` that falls
 * into a spring-forward gap should run (the moment of the jump), or `null`
 * when none lies within `horizonDays`. Invalid expressions give `null`.
 */
export function nextDstGapSlot(
  expression: string,
  from: Date,
  horizonDays = DEFAULT_HORIZON_DAYS,
): Date | null {
  if (!cron.validate(expression)) return null;
  const fields = cron.parse(expression);
  const start = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  for (let i = 0; i <= horizonDays; i++) {
    const year = start.getFullYear();
    const monthIndex = start.getMonth();
    const day = start.getDate() + i;
    const noon = new Date(year, monthIndex, day, 12).getTime();
    const prevNoon = new Date(year, monthIndex, day - 1, 12).getTime();
    // getTimezoneOffset shrinks when the clock jumps forward.
    if (new Date(prevNoon).getTimezoneOffset() <= new Date(noon).getTimezoneOffset()) continue;

    const date = new Date(noon);
    const y = date.getFullYear();
    const mo = date.getMonth() + 1;
    const d = date.getDate();
    if (!fields.month.includes(mo)) continue;
    if (!matchesDayOfMonth(fields.dayOfMonth, y, mo, d)) continue;
    if (!matchesDayOfWeek(fields.dayOfWeek, y, mo, d)) continue;

    const jump = transitionInstant(prevNoon, noon);
    if (jump <= from.getTime()) continue;
    const atJump = new Date(jump);
    const regularAtJump =
      atJump.getDate() === d &&
      fields.hour.includes(atJump.getHours()) &&
      fields.minute.includes(atJump.getMinutes()) &&
      fields.second.includes(atJump.getSeconds());
    if (regularAtJump) continue;

    const hasGapSlot = fields.hour.some((h) =>
      fields.minute.some((m) => fields.second.some((s) => inGap(y, mo, d, h, m, s))),
    );
    if (hasGapSlot) return atJump;
  }
  return null;
}

/** What a {@link startDstGapGuard} reports and asks. */
export interface DstGapGuardHandlers {
  /** The gap slot is due: run it, as the cron task would have. */
  onSlot(slot: Date): void;
  /** The timer fired more than a day late (asleep): report, do not run. */
  onMissed(slot: Date): void;
  /**
   * The cron task's next regular run, e.g. `() => task.getNextRuns(1)[0]`.
   * A gap slot is armed only when it comes BEFORE that run — so a timer
   * exists only in the stretch before a switch night, and the guard is
   * looked at again by {@link DstGapGuard.rearm} on every regular run.
   */
  nextRegularRun(): Date | null | undefined;
}

export interface DstGapGuard {
  /** Look for the next gap slot again (call it from the cron task's runs). */
  rearm(): void;
  stop(): void;
}

/**
 * Watch `expression` for a slot in the spring-forward gap and run it once.
 * Stop it wherever the cron task of the same trigger is destroyed, or it
 * outlives a job edit.
 */
export function startDstGapGuard(expression: string, handlers: DstGapGuardHandlers): DstGapGuard {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const clear = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  const armFor = (slot: Date): void => {
    const wait = Math.min(Math.max(0, slot.getTime() - Date.now()), MAX_TIMER_STEP_MS);
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) return;
      const now = Date.now();
      if (now < slot.getTime()) {
        armFor(slot); // the next step of a wait longer than setTimeout holds
        return;
      }
      if (now - slot.getTime() > MISSED_RUN_TOLERANCE_MS) handlers.onMissed(slot);
      else handlers.onSlot(slot);
      arm(new Date(Math.max(now, slot.getTime() + 1)));
    }, wait);
    // A guard alone must not keep the process alive.
    timer.unref?.();
  };

  const arm = (from: Date): void => {
    clear();
    if (stopped) return;
    const slot = nextDstGapSlot(expression, from);
    if (slot === null) return;
    const regular = handlers.nextRegularRun();
    if (regular && regular.getTime() <= slot.getTime()) return; // re-armed on that run
    armFor(slot);
  };

  arm(new Date());
  return {
    rearm(): void {
      arm(new Date());
    },
    stop(): void {
      stopped = true;
      clear();
    },
  };
}
