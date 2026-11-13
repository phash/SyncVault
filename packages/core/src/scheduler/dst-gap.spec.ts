// ---------------------------------------------------------------------------
// SyncVault — a schedule slot that falls into the spring-forward gap (review 2026-11-12 #71)
// ---------------------------------------------------------------------------
// On the last Sunday of March (Europe/Berlin) the clock jumps from 02:00 to
// 03:00. node-cron cannot map local 02:00 to an instant and drops the whole
// day: the builder default "täglich 02:00" did not run that night, and no
// "missed" row or log line said so. The slot now runs once, right after the
// jump (03:00 CEST), like Vixie cron.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';

const previousTz = process.env['TZ'];
process.env['TZ'] = 'Europe/Berlin';

const { nextDstGapSlot, startDstGapGuard } = await import('./dst-gap.js');

// The zone must really be in effect (an ICU build without it would make the
// expectations below meaningless).
const berlin = new Date(Date.UTC(2027, 0, 1, 12)).getHours() === 13;

describe.runIf(berlin)('nextDstGapSlot (#71)', () => {
  afterAll(() => {
    if (previousTz === undefined) delete process.env['TZ'];
    else process.env['TZ'] = previousTz;
  });

  it('daily 02:00 falls into the gap on 2027-03-28 and runs at 03:00 CEST', () => {
    const slot = nextDstGapSlot('0 2 * * *', new Date('2027-03-27T12:00:00Z'));
    expect(slot?.toISOString()).toBe('2027-03-28T01:00:00.000Z');
  });

  it('Sunday 02:30 also runs at the end of the gap', () => {
    const slot = nextDstGapSlot('30 2 * * 0', new Date('2027-03-01T00:00:00Z'));
    expect(slot?.toISOString()).toBe('2027-03-28T01:00:00.000Z');
  });

  it('a schedule outside the gap has no gap slot', () => {
    expect(nextDstGapSlot('0 4 * * *', new Date('2027-03-01T00:00:00Z'))).toBeNull();
    expect(nextDstGapSlot('0 1 * * *', new Date('2027-03-01T00:00:00Z'))).toBeNull();
  });

  it('a schedule that also runs at 03:00 on that day needs no extra run', () => {
    expect(nextDstGapSlot('0 2,3 * * *', new Date('2027-03-01T00:00:00Z'))).toBeNull();
  });

  it('a weekday schedule whose day is not the switch day has no gap slot', () => {
    // 2027-03-28 is a Sunday; Mondays at 02:00 never meet the gap in 2027.
    const slot = nextDstGapSlot('0 2 * * 1', new Date('2027-03-01T00:00:00Z'));
    expect(slot === null || slot.getTime() > Date.UTC(2027, 11, 31)).toBe(true);
  });

  it('the autumn night (02:00 twice) has no gap slot', () => {
    const slot = nextDstGapSlot('0 2 * * *', new Date('2027-10-01T00:00:00Z'));
    // The next gap is in spring 2028, not on 2027-10-31.
    expect(slot?.toISOString()).toBe('2028-03-26T01:00:00.000Z');
  });

  it('starts looking after `from`', () => {
    const slot = nextDstGapSlot('0 2 * * *', new Date('2027-03-28T01:00:00Z'));
    expect(slot?.toISOString()).toBe('2028-03-26T01:00:00.000Z');
  });
});

describe.runIf(berlin)('startDstGapGuard (#71)', () => {
  beforeAll(() => {
    process.env['TZ'] = 'Europe/Berlin';
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // What node-cron answers for "0 2 * * *" around that night: it skips the
  // Sunday, so the next regular run is Monday 02:00 CEST.
  const mondayRun = (): Date => new Date('2027-03-29T00:00:00Z');

  it('fires once for the gap slot, then waits for the next regular run', async () => {
    vi.useFakeTimers({ now: new Date('2027-03-28T00:30:00Z') });
    const fired: Date[] = [];
    const guard = startDstGapGuard('0 2 * * *', {
      onSlot: (slot) => fired.push(slot),
      onMissed: () => undefined,
      nextRegularRun: mondayRun,
    });
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(fired.map((d) => d.toISOString())).toEqual(['2027-03-28T01:00:00.000Z']);
    // The next gap is a year away, after the next regular run: no timer
    // until that run re-arms the guard.
    expect(vi.getTimerCount()).toBe(0);
    guard.stop();
  });

  it('arms nothing while a regular run comes before the gap', () => {
    vi.useFakeTimers({ now: new Date('2027-03-20T00:00:00Z') });
    const guard = startDstGapGuard('0 2 * * *', {
      onSlot: () => undefined,
      onMissed: () => undefined,
      nextRegularRun: () => new Date('2027-03-21T01:00:00Z'),
    });
    expect(vi.getTimerCount()).toBe(0);
    guard.stop();
  });

  it('reports a gap slot that is more than a day late as missed', async () => {
    vi.useFakeTimers({ now: new Date('2027-03-28T00:30:00Z') });
    const fired: Date[] = [];
    const missed: Date[] = [];
    const guard = startDstGapGuard('0 2 * * *', {
      onSlot: (slot) => fired.push(slot),
      onMissed: (slot) => missed.push(slot),
      nextRegularRun: mondayRun,
    });
    // Asleep through the night and two more days: the timer fires late.
    vi.setSystemTime(new Date('2027-03-30T12:00:00Z'));
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(fired).toEqual([]);
    expect(missed.map((d) => d.toISOString())).toEqual(['2027-03-28T01:00:00.000Z']);
    guard.stop();
  });

  it('a stopped guard leaves no timer', () => {
    vi.useFakeTimers({ now: new Date('2027-03-28T00:30:00Z') });
    const guard = startDstGapGuard('0 2 * * *', {
      onSlot: () => undefined,
      onMissed: () => undefined,
      nextRegularRun: mondayRun,
    });
    guard.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
