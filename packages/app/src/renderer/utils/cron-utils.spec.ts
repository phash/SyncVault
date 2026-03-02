import { describe, it, expect } from 'vitest';
import { parseCron, toCron, describeSchedule } from './cron-utils.js';
import type { ScheduleConfig } from './cron-utils.js';

// ---------------------------------------------------------------------------
// parseCron
// ---------------------------------------------------------------------------

describe('parseCron', () => {
  it('parses a daily cron expression', () => {
    expect(parseCron('0 2 * * *')).toEqual({
      frequency: 'daily',
      time: '02:00',
    });
  });

  it('parses a weekly cron expression (Friday)', () => {
    expect(parseCron('30 14 * * 5')).toEqual({
      frequency: 'weekly',
      time: '14:30',
      dayOfWeek: 5,
    });
  });

  it('parses a monthly cron expression (day 1)', () => {
    expect(parseCron('0 0 1 * *')).toEqual({
      frequency: 'monthly',
      time: '00:00',
      dayOfMonth: 1,
    });
  });

  it('parses a monthly cron expression (day 15)', () => {
    expect(parseCron('0 2 15 * *')).toEqual({
      frequency: 'monthly',
      time: '02:00',
      dayOfMonth: 15,
    });
  });

  it('parses a weekly Sunday cron', () => {
    expect(parseCron('0 8 * * 0')).toEqual({
      frequency: 'weekly',
      time: '08:00',
      dayOfWeek: 0,
    });
  });

  it('parses minutely step expression', () => {
    expect(parseCron('*/5 * * * *')).toEqual({
      frequency: 'minutely',
      time: '00:00',
      interval: 5,
    });
  });

  it('parses hourly step expression', () => {
    expect(parseCron('0 */2 * * *')).toEqual({
      frequency: 'hourly',
      time: '00:00',
      interval: 2,
    });
  });

  it('returns null for complex expressions (range)', () => {
    expect(parseCron('0 2-4 * * *')).toBeNull();
  });

  it('returns null for complex expressions (list)', () => {
    expect(parseCron('0 2 * * 1,3,5')).toBeNull();
  });

  it('returns null for invalid minute', () => {
    expect(parseCron('60 2 * * *')).toBeNull();
  });

  it('returns null for invalid hour', () => {
    expect(parseCron('0 25 * * *')).toBeNull();
  });

  it('returns null for invalid dayOfMonth', () => {
    expect(parseCron('0 2 0 * *')).toBeNull();
  });

  it('returns null for invalid dayOfMonth > 31', () => {
    expect(parseCron('0 2 32 * *')).toBeNull();
  });

  it('returns null for invalid dayOfWeek > 6', () => {
    expect(parseCron('0 2 * * 7')).toBeNull();
  });

  it('trims whitespace', () => {
    expect(parseCron('  0 2 * * *  ')).toEqual({
      frequency: 'daily',
      time: '02:00',
    });
  });

  it('returns null when both dom and dow are set', () => {
    // e.g. "0 2 15 * 3" — ambiguous, not supported in simple UI
    expect(parseCron('0 2 15 * 3')).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(parseCron('')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// toCron
// ---------------------------------------------------------------------------

describe('toCron', () => {
  it('produces daily cron', () => {
    expect(toCron({ frequency: 'daily', time: '02:00' })).toBe('0 2 * * *');
  });

  it('produces weekly cron', () => {
    expect(toCron({ frequency: 'weekly', time: '14:30', dayOfWeek: 5 })).toBe('30 14 * * 5');
  });

  it('produces monthly cron', () => {
    expect(toCron({ frequency: 'monthly', time: '00:00', dayOfMonth: 1 })).toBe('0 0 1 * *');
  });

  it('defaults dayOfWeek to 1 (Monday) when missing', () => {
    expect(toCron({ frequency: 'weekly', time: '08:00' })).toBe('0 8 * * 1');
  });

  it('defaults dayOfMonth to 1 when missing', () => {
    expect(toCron({ frequency: 'monthly', time: '08:00' })).toBe('0 8 1 * *');
  });
});

// ---------------------------------------------------------------------------
// Round-trip
// ---------------------------------------------------------------------------

describe('round-trip parseCron ↔ toCron', () => {
  const configs: ScheduleConfig[] = [
    { frequency: 'daily', time: '02:00' },
    { frequency: 'weekly', time: '14:30', dayOfWeek: 5 },
    { frequency: 'monthly', time: '00:00', dayOfMonth: 15 },
    { frequency: 'weekly', time: '08:00', dayOfWeek: 0 },
    { frequency: 'monthly', time: '23:59', dayOfMonth: 31 },
  ];

  for (const config of configs) {
    it(`round-trips ${config.frequency} ${config.time}`, () => {
      const cron = toCron(config);
      const parsed = parseCron(cron);
      expect(parsed).toEqual(config);
    });
  }
});

// ---------------------------------------------------------------------------
// describeSchedule
// ---------------------------------------------------------------------------

describe('describeSchedule', () => {
  // Simple mock t function that returns interpolated strings
  const t = ((key: string, opts?: Record<string, unknown>) => {
    if (key.startsWith('schedule.days.')) {
      const dayMap: Record<string, string> = {
        sun: 'So',
        mon: 'Mo',
        tue: 'Di',
        wed: 'Mi',
        thu: 'Do',
        fri: 'Fr',
        sat: 'Sa',
      };
      const dayKey = key.replace('schedule.days.', '');
      return dayMap[dayKey] ?? dayKey;
    }
    if (key === 'schedule.descDaily') return `Täglich um ${String(opts?.time)}`;
    if (key === 'schedule.descWeekly') return `Jeden ${String(opts?.day)} um ${String(opts?.time)}`;
    if (key === 'schedule.descMonthly')
      return `Monatlich am ${String(opts?.day)}. um ${String(opts?.time)}`;
    return key;
  }) as unknown as import('i18next').TFunction;

  it('describes daily schedule', () => {
    expect(describeSchedule({ frequency: 'daily', time: '02:00' }, t)).toBe('Täglich um 02:00');
  });

  it('describes weekly schedule', () => {
    expect(describeSchedule({ frequency: 'weekly', time: '14:30', dayOfWeek: 5 }, t)).toBe(
      'Jeden Fr um 14:30',
    );
  });

  it('describes monthly schedule', () => {
    expect(describeSchedule({ frequency: 'monthly', time: '00:00', dayOfMonth: 15 }, t)).toBe(
      'Monatlich am 15. um 00:00',
    );
  });
});
