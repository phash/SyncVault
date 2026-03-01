// ---------------------------------------------------------------------------
// SyncVault — Cron Utilities
// ---------------------------------------------------------------------------
// Pure utility functions to convert between cron expressions and a
// user-friendly ScheduleConfig object.  No React — fully testable.
// ---------------------------------------------------------------------------

import type { TFunction } from 'i18next';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Frequency = 'daily' | 'weekly' | 'monthly';

export interface ScheduleConfig {
  frequency: Frequency;
  /** "HH:MM" (24 h) */
  time: string;
  /** 0 = Sun … 6 = Sat (only for weekly) */
  dayOfWeek?: number;
  /** 1 – 31 (only for monthly) */
  dayOfMonth?: number;
}

// ---------------------------------------------------------------------------
// parseCron
// ---------------------------------------------------------------------------

const SIMPLE_CRON = /^(\d{1,2})\s+(\d{1,2})\s+(\*|\d{1,2})\s+\*\s+(\*|\d{1,2})$/;

/**
 * Parse a 5-field cron string into a ScheduleConfig.
 * Returns `null` for complex expressions that don't map to our UI
 * (ranges, lists, steps, etc.).
 */
export function parseCron(cron: string): ScheduleConfig | null {
  const trimmed = cron.trim();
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
 * Convert a ScheduleConfig to a 5-field cron string.
 */
export function toCron(config: ScheduleConfig): string {
  const [hourStr, minStr] = config.time.split(':');
  const hour = Number(hourStr);
  const minute = Number(minStr);

  switch (config.frequency) {
    case 'daily':
      return `${minute} ${hour} * * *`;
    case 'weekly':
      return `${minute} ${hour} * * ${config.dayOfWeek ?? 1}`;
    case 'monthly':
      return `${minute} ${hour} ${config.dayOfMonth ?? 1} * *`;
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
  switch (config.frequency) {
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
