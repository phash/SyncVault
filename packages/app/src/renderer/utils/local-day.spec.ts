import { describe, it, expect } from 'vitest';
import { localDayEnd, localDayStart } from './local-day.js';

// Review 2026-11-12 #86: `new Date('2026-06-12')` is UTC midnight, so in
// Germany the "Von" day ran from 02:00 to 02:00 and a run at 01:00 landed on
// the previous day. The filter day is the user's local day.
describe('local filter days', () => {
  it('starts at local midnight', () => {
    expect(localDayStart('2026-06-12')).toBe(new Date(2026, 5, 12).getTime());
  });

  it('ends at the next local midnight, also across a DST change', () => {
    expect(localDayEnd('2026-06-12')).toBe(new Date(2026, 5, 13).getTime());
    expect(localDayEnd('2026-03-29')).toBe(new Date(2026, 2, 30).getTime());
    expect(localDayEnd('2026-12-31')).toBe(new Date(2027, 0, 1).getTime());
  });

  it('a run at 00:30 local belongs to that day', () => {
    const run = new Date(2026, 5, 12, 0, 30).getTime();
    expect(run >= localDayStart('2026-06-12')).toBe(true);
    expect(run < localDayEnd('2026-06-11')).toBe(false);
  });

  it('an unreadable value gives NaN, which the caller ignores', () => {
    expect(Number.isNaN(localDayStart('nonsense'))).toBe(true);
  });
});
