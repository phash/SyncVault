import { describe, it, expect } from 'vitest';
import {
  parseCron,
  toCron,
  describeSchedule,
  getNextCronDate,
  isRunnableCron,
  getMedianDuration,
  formatEstimatedDuration,
} from './cron-utils.js';
import type { ScheduleConfig } from './cron-utils.js';
import { RunStatus, type Run } from '@syncvault/core';
import { formatRunDuration } from './format.js';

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
      daysOfWeek: [5],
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
      daysOfWeek: [0],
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

  // Review 2026-11-12 (2) #158: several weekdays are a weekly schedule.
  it('parses a weekday range', () => {
    expect(parseCron('0 22 * * 1-5')).toEqual({
      frequency: 'weekly',
      time: '22:00',
      daysOfWeek: [1, 2, 3, 4, 5],
    });
  });

  it('parses a weekday list', () => {
    expect(parseCron('0 2 * * 1,3,5')).toEqual({
      frequency: 'weekly',
      time: '02:00',
      daysOfWeek: [1, 3, 5],
    });
  });

  it('returns null for a backwards weekday range', () => {
    expect(parseCron('0 22 * * 5-1')).toBeNull();
  });

  it('returns null for a list of hours (complex)', () => {
    expect(parseCron('0 2,4 * * *')).toBeNull();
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
    expect(toCron({ frequency: 'weekly', time: '14:30', daysOfWeek: [5] })).toBe('30 14 * * 5');
  });

  it('produces monthly cron', () => {
    expect(toCron({ frequency: 'monthly', time: '00:00', dayOfMonth: 1 })).toBe('0 0 1 * *');
  });

  it('writes several weekdays as a list, a run of three or more as a range', () => {
    expect(toCron({ frequency: 'weekly', time: '22:00', daysOfWeek: [5, 1] })).toBe('0 22 * * 1,5');
    expect(toCron({ frequency: 'weekly', time: '22:00', daysOfWeek: [1, 2, 3, 4, 5] })).toBe(
      '0 22 * * 1-5',
    );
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
    { frequency: 'weekly', time: '14:30', daysOfWeek: [5] },
    { frequency: 'monthly', time: '00:00', dayOfMonth: 15 },
    { frequency: 'weekly', time: '08:00', daysOfWeek: [0] },
    { frequency: 'monthly', time: '23:59', dayOfMonth: 31 },
    { frequency: 'weekly', time: '22:00', daysOfWeek: [1, 2, 3, 4, 5] },
    { frequency: 'weekly', time: '22:00', daysOfWeek: [1, 3, 5] },
  ];

  it.each(['0 22 * * 1-5', '0 22 * * 1,3,5'])('toCron(parseCron(%s)) gives it back', (cron) => {
    const parsed = parseCron(cron);
    expect(parsed).not.toBeNull();
    if (parsed) expect(toCron(parsed)).toBe(cron);
  });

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
    if (key === 'schedule.descWeekdays') return `Montag bis Freitag um ${String(opts?.time)}`;
    if (key === 'schedule.descMinutelyUneven') return `uneven minutes ${String(opts?.interval)}`;
    if (key === 'schedule.descHourlyUneven') return `uneven hours ${String(opts?.interval)}`;
    if (key === 'schedule.descMinutely') return `Alle ${String(opts?.count)} Minuten`;
    if (key === 'schedule.descHourly') return `Alle ${String(opts?.count)} Stunden`;
    return key;
  }) as unknown as import('i18next').TFunction;

  it('describes daily schedule', () => {
    expect(describeSchedule({ frequency: 'daily', time: '02:00' }, t)).toBe('Täglich um 02:00');
  });

  it('describes weekly schedule', () => {
    expect(describeSchedule({ frequency: 'weekly', time: '14:30', daysOfWeek: [5] }, t)).toBe(
      'Jeden Fr um 14:30',
    );
  });

  it('names every chosen weekday, Monday first', () => {
    expect(describeSchedule({ frequency: 'weekly', time: '22:00', daysOfWeek: [0, 1, 3] }, t)).toBe(
      'Jeden Mo, Mi, So um 22:00',
    );
  });

  it('says Monday to Friday for the workdays', () => {
    expect(
      describeSchedule({ frequency: 'weekly', time: '22:00', daysOfWeek: [1, 2, 3, 4, 5] }, t),
    ).toBe('Montag bis Freitag um 22:00');
  });

  it('says when an interval does not divide the hour or the day evenly', () => {
    expect(describeSchedule({ frequency: 'minutely', time: '00:00', interval: 15 }, t)).toBe(
      'Alle 15 Minuten',
    );
    expect(describeSchedule({ frequency: 'minutely', time: '00:00', interval: 7 }, t)).toBe(
      'uneven minutes 7',
    );
    expect(describeSchedule({ frequency: 'hourly', time: '00:00', interval: 5 }, t)).toBe(
      'uneven hours 5',
    );
  });

  it('describes monthly schedule', () => {
    expect(describeSchedule({ frequency: 'monthly', time: '00:00', dayOfMonth: 15 }, t)).toBe(
      'Monatlich am 15. um 00:00',
    );
  });
});

// ---------------------------------------------------------------------------
// getNextCronDate
// ---------------------------------------------------------------------------

describe('getNextCronDate', () => {
  const baseDate = new Date('2026-03-23T10:00:00');

  it('returns next occurrence for minutely cron', () => {
    const next = getNextCronDate('*/5 * * * *', baseDate);
    expect(next).not.toBeNull();
    expect(next!.getTime()).toBeGreaterThan(baseDate.getTime());
    expect(next!.getMinutes() % 5).toBe(0);
  });

  it('returns next occurrence for hourly cron', () => {
    const next = getNextCronDate('0 */2 * * *', baseDate);
    expect(next).not.toBeNull();
    expect(next!.getTime()).toBeGreaterThan(baseDate.getTime());
  });

  it('returns next occurrence for daily cron', () => {
    const next = getNextCronDate('0 14 * * *', baseDate);
    expect(next).not.toBeNull();
    expect(next!.getHours()).toBe(14);
    expect(next!.getMinutes()).toBe(0);
  });

  it('returns next day for daily cron when time has passed', () => {
    const next = getNextCronDate('0 8 * * *', baseDate);
    expect(next).not.toBeNull();
    expect(next!.getDate()).toBe(24);
    expect(next!.getHours()).toBe(8);
  });

  it('returns next occurrence for weekly cron', () => {
    const next = getNextCronDate('0 9 * * 1', baseDate);
    expect(next).not.toBeNull();
    expect(next!.getDay()).toBe(1);
  });

  it('returns next occurrence for monthly cron', () => {
    const next = getNextCronDate('0 0 1 * *', baseDate);
    expect(next).not.toBeNull();
    expect(next!.getDate()).toBe(1);
    expect(next!.getMonth()).toBe(3);
  });

  it('returns null for invalid cron expression', () => {
    expect(getNextCronDate('invalid', baseDate)).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(getNextCronDate('', baseDate)).toBeNull();
  });

  it('uses current date when no base date provided', () => {
    const next = getNextCronDate('*/1 * * * *');
    expect(next).not.toBeNull();
    expect(next!.getTime()).toBeGreaterThan(Date.now());
  });

  it('handles 6-field secondly cron by stripping first field', () => {
    expect(() => getNextCronDate('*/30 * * * * *', baseDate)).not.toThrow();
  });

  it('handles midnight rollover correctly', () => {
    const lateNight = new Date('2026-03-23T23:58:00');
    const next = getNextCronDate('59 23 * * *', lateNight);
    expect(next).not.toBeNull();
    expect(next!.getDate()).toBe(23);
    expect(next!.getHours()).toBe(23);
    expect(next!.getMinutes()).toBe(59);
  });

  it('rolls to next day after midnight cron has passed', () => {
    const afterMidnight = new Date('2026-03-23T00:05:00');
    const next = getNextCronDate('0 0 * * *', afterMidnight);
    expect(next).not.toBeNull();
    expect(next!.getDate()).toBe(24);
  });
});

// ---------------------------------------------------------------------------
// getMedianDuration
// ---------------------------------------------------------------------------

describe('getMedianDuration', () => {
  function makeRun(
    startedAt: number,
    finishedAt: number | null,
    status: Run['status'] = RunStatus.Success,
  ): Run {
    return {
      id: `run-${startedAt}`,
      jobId: 'j1',
      kind: 'job',
      status,
      startedAt,
      finishedAt,
      filesScanned: 0,
      filesCopied: 0,
      filesDeleted: 0,
      filesSkipped: 0,
      bytesTotal: 0,
      errorMessage: null,
      remainingPlan: null,
      throughputBytes: null,
    };
  }

  it('returns null for empty array', () => {
    expect(getMedianDuration([])).toBeNull();
  });

  it('returns null when no runs have finishedAt', () => {
    expect(getMedianDuration([makeRun(1000, null), makeRun(2000, null)])).toBeNull();
  });

  it('returns duration for single completed run', () => {
    expect(getMedianDuration([makeRun(1000, 6000)])).toBe(5000);
  });

  it('returns median for odd number of runs', () => {
    const runs = [makeRun(0, 3000), makeRun(0, 1000), makeRun(0, 5000)];
    expect(getMedianDuration(runs)).toBe(3000);
  });

  it('returns median for even number of runs', () => {
    const runs = [makeRun(0, 2000), makeRun(0, 4000), makeRun(0, 6000), makeRun(0, 8000)];
    expect(getMedianDuration(runs)).toBe(5000);
  });

  it('filters out runs without finishedAt', () => {
    const runs = [makeRun(0, 2000), makeRun(0, null), makeRun(0, 6000)];
    expect(getMedianDuration(runs)).toBe(4000);
  });

  it('only considers last 10 runs', () => {
    const runs: Run[] = [];
    for (let i = 1; i <= 12; i++) {
      runs.push(makeRun(i * 100, i * 100 + i * 1000));
    }
    const result = getMedianDuration(runs);
    expect(result).toBe(7500);
  });

  // Review 2026-11-12 #131: a failed night (NAS off) ends in 100 ms and must
  // not pull a 2 h estimate down to "~0 s".
  it('ignores failed runs when newer ones failed fast', () => {
    const runs: Run[] = [];
    for (let i = 0; i < 3; i++) runs.push(makeRun(i * 10, i * 10 + 7_200_000));
    for (let i = 0; i < 7; i++) {
      runs.push(makeRun(10_000_000 + i, 10_000_000 + i + 100, RunStatus.Error));
    }
    expect(getMedianDuration(runs)).toBe(7_200_000);
  });

  it('returns null when only failed, cancelled or skipped runs exist', () => {
    const runs = [
      makeRun(0, 100, RunStatus.Error),
      makeRun(1, 101, RunStatus.Cancelled),
      makeRun(2, 102, RunStatus.Skipped),
    ];
    expect(getMedianDuration(runs)).toBeNull();
  });

  it('counts a run that ended with warnings', () => {
    expect(getMedianDuration([makeRun(0, 5000, RunStatus.Warning)])).toBe(5000);
  });

  it('filters before taking the newest 10 runs', () => {
    const runs: Run[] = [makeRun(0, 3000), makeRun(1, 5001)];
    for (let i = 0; i < 12; i++) runs.push(makeRun(1000 + i, 1100 + i, RunStatus.Error));
    expect(getMedianDuration(runs)).toBe(4000);
  });
});

// ---------------------------------------------------------------------------
// formatEstimatedDuration
// ---------------------------------------------------------------------------

describe('formatEstimatedDuration', () => {
  // Review 2026-11-12 #137: one duration format across the app — the same
  // words as the job card, the run history and the CSV.
  it.each([
    [45000, '45 s'],
    [180000, '3 min'],
    [135000, '2 min 15 s'],
    [723000, '12 min 3 s'],
    [7200000, '2 h'],
    [3912000, '1 h 5 min'],
  ])('formats %i ms like formatRunDuration (%s)', (ms, text) => {
    expect(formatEstimatedDuration(ms)).toBe(text);
    expect(formatEstimatedDuration(ms)).toBe(formatRunDuration(ms));
  });
});

describe('isRunnableCron (review 2026-11-12 #50)', () => {
  it.each(['0 2 * * *', '*/5 * * * *', '*/10 * * * * *', '30 18 * * 1-5', ' 0 2 * * * '])(
    'accepts %s',
    (cron) => {
      expect(isRunnableCron(cron)).toBe(true);
    },
  );

  // Four fields parse in the display library but are refused by the scheduler.
  it.each(['', '   ', '0 2 * *', '0 25 * * *', 'NaN 0 * * *', '@daily', '0 2 * * * * *'])(
    'refuses %j',
    (cron) => {
      expect(isRunnableCron(cron)).toBe(false);
    },
  );
});
