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
  /** 0 = Sun … 6 = Sat (only for weekly) */
  dayOfWeek?: number;
  /** 1 – 31 (only for monthly) */
  dayOfMonth?: number;
  /** Repeat interval — e.g. every N seconds/minutes/hours (default 1) */
  interval?: number;
}

// ---------------------------------------------------------------------------
// parseCron
// ---------------------------------------------------------------------------

const SIMPLE_CRON = /^(\d{1,2})\s+(\d{1,2})\s+(\*|\d{1,2})\s+\*\s+(\*|\d{1,2})$/;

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

  // weekly: * * * N → dom is wildcard, dow is a number
  if (dom === '*' && dow !== '*') {
    const dayOfWeek = Number(dow);
    if (dayOfWeek < 0 || dayOfWeek > 6) return null;
    return { frequency: 'weekly', time, dayOfWeek };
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
      return `${Number(minStr)} ${Number(hourStr)} * * ${config.dayOfWeek ?? 1}`;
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

/**
 * Human-readable description of a schedule configuration.
 */
export function describeSchedule(config: ScheduleConfig, t: TFunction): string {
  const n = config.interval ?? 1;
  switch (config.frequency) {
    case 'secondly':
      return t('schedule.descSecondly', { interval: n });
    case 'minutely':
      return t('schedule.descMinutely', { interval: n });
    case 'hourly':
      return t('schedule.descHourly', { interval: n });
    case 'daily':
      return t('schedule.descDaily', { time: config.time });
    case 'weekly': {
      const dayKey = DAY_KEYS[config.dayOfWeek ?? 1] as string;
      const day = t(`schedule.days.${dayKey}`);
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
