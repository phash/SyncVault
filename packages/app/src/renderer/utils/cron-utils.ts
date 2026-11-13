// ---------------------------------------------------------------------------
// SyncVault — Cron Utilities
// ---------------------------------------------------------------------------
// Pure utility functions to convert between cron expressions and a
// user-friendly ScheduleConfig object.  No React — fully testable.
// ---------------------------------------------------------------------------

import type { TFunction } from 'i18next';
import type { Run } from '@syncvault/core';
import { CronExpressionParser } from 'cron-parser';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Frequency = 'secondly' | 'minutely' | 'hourly' | 'daily' | 'weekly' | 'monthly';

export interface ScheduleConfig {
  frequency: Frequency;
  /** "HH:MM" (24 h) — used for daily/weekly/monthly */
  time: string;
  /**
   * 0 = Sun … 6 = Sat, sorted, no duplicates (only for weekly). Several days
   * since review 2026-11-12 (2) #158 — a workday backup needed raw cron.
   */
  daysOfWeek?: number[];
  /** 1 – 31 (only for monthly) */
  dayOfMonth?: number;
  /** Repeat interval — e.g. every N seconds/minutes/hours (default 1) */
  interval?: number;
}

// ---------------------------------------------------------------------------
// parseCron
// ---------------------------------------------------------------------------

const SIMPLE_CRON = /^(\d{1,2})\s+(\d{1,2})\s+(\*|\d{1,2})\s+\*\s+(\*|\d{1,2}(?:,\d{1,2})*|\d-\d)$/;

/** Minute steps that divide the hour evenly (review 2026-11-12 (2) #158). */
export const EVEN_MINUTE_STEPS: readonly number[] = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30];
/** Hour steps that divide the day evenly. */
export const EVEN_HOUR_STEPS: readonly number[] = [1, 2, 3, 4, 6, 8, 12];

/** The weekday field as a sorted list of 0–6, or null when it is not one. */
function parseDaysOfWeek(field: string): number[] | null {
  let days: number[];
  const range = /^(\d)-(\d)$/.exec(field);
  if (range) {
    const from = Number(range[1]);
    const to = Number(range[2]);
    if (from > to) return null;
    days = Array.from({ length: to - from + 1 }, (_, i) => from + i);
  } else {
    days = field.split(',').map(Number);
  }
  if (days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) return null;
  return [...new Set(days)].sort((a, b) => a - b);
}

/** Sorted days as cron: one run of three or more as `a-b`, else a list. */
function formatDaysOfWeek(days: readonly number[]): string {
  const sorted = [...new Set(days)].sort((a, b) => a - b);
  if (sorted.length === 0) return '1';
  const first = sorted[0] ?? 1;
  const last = sorted[sorted.length - 1] ?? first;
  if (sorted.length >= 3 && last - first === sorted.length - 1) return `${first}-${last}`;
  return sorted.join(',');
}

/** Matches secondly patterns: star-slash-N for 6-field node-cron */
const SECONDLY_CRON = /^\*\/(\d{1,2})\s+\*\s+\*\s+\*\s+\*\s+\*$/;

/** Matches minutely patterns: star-slash-N for 5-field cron */
const MINUTELY_CRON = /^\*\/(\d{1,2})\s+\*\s+\*\s+\*\s+\*$/;

/** Matches hourly patterns: 0 star-slash-N for 5-field cron */
const HOURLY_CRON = /^0\s+\*\/(\d{1,2})\s+\*\s+\*\s+\*$/;

/**
 * Parse a cron string into a ScheduleConfig.
 * Supports 5-field (standard) and 6-field (node-cron secondly) expressions.
 * Returns `null` for complex expressions that don't map to our UI.
 */
export function parseCron(cron: string): ScheduleConfig | null {
  const trimmed = cron.trim();

  // Check 6-field secondly pattern first
  const secMatch = SECONDLY_CRON.exec(trimmed);
  if (secMatch) {
    const interval = Number(secMatch[1]);
    if (interval < 1 || interval > 59) return null;
    return { frequency: 'secondly', time: '00:00', interval };
  }

  // Check minutely pattern
  const minMatch = MINUTELY_CRON.exec(trimmed);
  if (minMatch) {
    const interval = Number(minMatch[1]);
    if (interval < 1 || interval > 59) return null;
    return { frequency: 'minutely', time: '00:00', interval };
  }

  // Check hourly pattern
  const hourMatch = HOURLY_CRON.exec(trimmed);
  if (hourMatch) {
    const interval = Number(hourMatch[1]);
    if (interval < 1 || interval > 23) return null;
    return { frequency: 'hourly', time: '00:00', interval };
  }

  // Standard 5-field daily/weekly/monthly
  const m = SIMPLE_CRON.exec(trimmed);
  if (!m) return null;

  const minute = Number(m[1]);
  const hour = Number(m[2]);
  const dom = m[3]; // day-of-month field
  const dow = m[4]; // day-of-week field

  if (minute < 0 || minute > 59 || hour < 0 || hour > 23) return null;

  const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;

  // daily: * * * * → both dom and dow are wildcards
  if (dom === '*' && dow === '*') {
    return { frequency: 'daily', time };
  }

  // weekly: * * * N → dom is wildcard, dow is one day, a list or a range
  if (dom === '*' && dow !== undefined && dow !== '*') {
    const daysOfWeek = parseDaysOfWeek(dow);
    if (!daysOfWeek) return null;
    return { frequency: 'weekly', time, daysOfWeek };
  }

  // monthly: N * * → dom is a number, dow is wildcard
  if (dom !== '*' && dow === '*') {
    const dayOfMonth = Number(dom);
    if (dayOfMonth < 1 || dayOfMonth > 31) return null;
    return { frequency: 'monthly', time, dayOfMonth };
  }

  return null;
}

// ---------------------------------------------------------------------------
// toCron
// ---------------------------------------------------------------------------

/**
 * Convert a ScheduleConfig to a cron string.
 * Returns 5-field for daily/weekly/monthly, or 6-field for secondly (node-cron).
 */
export function toCron(config: ScheduleConfig): string {
  const n = config.interval ?? 1;

  switch (config.frequency) {
    case 'secondly':
      return `*/${n} * * * * *`;
    case 'minutely':
      return `*/${n} * * * *`;
    case 'hourly':
      return `0 */${n} * * *`;
    case 'daily': {
      const [hourStr, minStr] = config.time.split(':');
      return `${Number(minStr)} ${Number(hourStr)} * * *`;
    }
    case 'weekly': {
      const [hourStr, minStr] = config.time.split(':');
      return `${Number(minStr)} ${Number(hourStr)} * * ${formatDaysOfWeek(config.daysOfWeek ?? [1])}`;
    }
    case 'monthly': {
      const [hourStr, minStr] = config.time.split(':');
      return `${Number(minStr)} ${Number(hourStr)} ${config.dayOfMonth ?? 1} * *`;
    }
  }
}

// ---------------------------------------------------------------------------
// describeSchedule
// ---------------------------------------------------------------------------

const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

/** Monday to Friday, as cron weekdays. */
export const WORKDAYS: readonly number[] = [1, 2, 3, 4, 5];

/**
 * Human-readable description of a schedule configuration.
 */
export function describeSchedule(config: ScheduleConfig, t: TFunction): string {
  const n = config.interval ?? 1;
  switch (config.frequency) {
    case 'secondly':
      return t('schedule.descSecondly', { interval: n });
    // (2) #158: a step that does not divide the hour (or day) restarts at
    // the full hour (or midnight); the last gap is shorter, and says so.
    case 'minutely':
      return EVEN_MINUTE_STEPS.includes(n)
        ? t('schedule.descMinutely', { interval: n })
        : t('schedule.descMinutelyUneven', { interval: n });
    case 'hourly':
      return EVEN_HOUR_STEPS.includes(n)
        ? t('schedule.descHourly', { interval: n })
        : t('schedule.descHourlyUneven', { interval: n });
    case 'daily':
      return t('schedule.descDaily', { time: config.time });
    case 'weekly': {
      const days = [...new Set(config.daysOfWeek ?? [1])].sort((a, b) => a - b);
      if (days.join(',') === WORKDAYS.join(',')) {
        return t('schedule.descWeekdays', { time: config.time });
      }
      // Monday first, Sunday last — as the day buttons are laid out.
      const ordered = [...days.filter((d) => d !== 0), ...days.filter((d) => d === 0)];
      const day = ordered.map((d) => t(`schedule.days.${DAY_KEYS[d] ?? 'mon'}`)).join(', ');
      return t('schedule.descWeekly', { day, time: config.time });
    }
    case 'monthly':
      return t('schedule.descMonthly', { day: config.dayOfMonth ?? 1, time: config.time });
  }
}

// ---------------------------------------------------------------------------
// isRunnableCron
// ---------------------------------------------------------------------------

/**
 * Whether the scheduler will be able to arm `cron` (review 2026-11-12 #50).
 *
 * An APPROXIMATION for immediate feedback in the form: five or six fields
 * (the scheduler's rule — the display library also takes four, and macros
 * such as `@daily`) that the display library can compute a next run for. The
 * service has the last word: it validates with the scheduler's own check and
 * answers 400.
 */
export function isRunnableCron(cron: string): boolean {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5 && fields.length !== 6) return false;
  return getNextCronDate(cron) !== null;
}

// ---------------------------------------------------------------------------
// getNextCronDate
// ---------------------------------------------------------------------------

/**
 * Calculate the next occurrence of a cron expression after the given date.
 * Supports 5-field (standard) and 6-field (node-cron secondly) expressions.
 * Returns `null` for invalid expressions.
 */
export function getNextCronDate(cron: string, from?: Date): Date | null {
  const trimmed = cron.trim();
  if (!trimmed) return null;

  // 6-field node-cron (seconds field) → strip to 5-field
  const fields = trimmed.split(/\s+/);
  const expr = fields.length === 6 ? fields.slice(1).join(' ') : trimmed;

  try {
    const interval = CronExpressionParser.parse(expr, {
      currentDate: from ?? new Date(),
    });
    return interval.next().toDate();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// getMedianDuration
// ---------------------------------------------------------------------------

/**
 * Calculate the median duration (in ms) from the last 10 completed runs.
 * Returns `null` if no runs have a finishedAt timestamp.
 */
export function getMedianDuration(runs: Run[]): number | null {
  const sorted = [...runs].sort((a, b) => b.startedAt - a.startedAt).slice(0, 10);
  const durations = sorted
    .filter((r): r is Run & { finishedAt: number } => r.finishedAt !== null)
    .map((r) => r.finishedAt - r.startedAt)
    .sort((a, b) => a - b);

  if (durations.length === 0) return null;
  const mid = Math.floor(durations.length / 2);
  if (durations.length % 2 === 0) {
    return (durations[mid - 1]! + durations[mid]!) / 2;
  }
  return durations[mid]!;
}

// ---------------------------------------------------------------------------
// formatEstimatedDuration
// ---------------------------------------------------------------------------

/**
 * Format a duration in ms into a human-readable string using i18n.
 */
export function formatEstimatedDuration(ms: number, t: TFunction): string {
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0 && minutes > 0) return t('nextJobs.durationHoursMinutes', { hours, minutes });
  if (hours > 0) return t('nextJobs.durationHours', { hours });
  if (minutes > 0 && seconds > 0) return t('nextJobs.durationMinutesSeconds', { minutes, seconds });
  if (minutes > 0) return t('nextJobs.durationMinutes', { minutes });
  return t('nextJobs.durationSeconds', { seconds });
}
