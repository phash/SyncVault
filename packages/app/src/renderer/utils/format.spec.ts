// ---------------------------------------------------------------------------
// SyncVault — shared format helpers tests
// ---------------------------------------------------------------------------

import { describe, it, expect, afterEach } from 'vitest';
import {
  formatBytes,
  formatCount,
  formatDate,
  formatRelativeFromNow,
  formatRunDuration,
  formatTime,
  formatTimeWithSeconds,
} from './format.js';

describe('formatBytes', () => {
  afterEach(() => {
    document.documentElement.lang = '';
  });

  it('returns "0 B" for zero', () => {
    expect(formatBytes(0)).toBe('0 B');
  });

  it('formats bytes without decimals', () => {
    expect(formatBytes(512)).toBe('512 B');
  });

  it('formats kilobytes with one decimal', () => {
    expect(formatBytes(204800)).toBe('200,0 KB');
  });

  it('formats megabytes with one decimal', () => {
    expect(formatBytes(3145728)).toBe('3,0 MB');
  });

  it('caps at TB for very large values', () => {
    const result = formatBytes(1024 ** 5); // 1 PB worth of bytes
    expect(result.endsWith(' TB')).toBe(true);
  });

  // Review 2026-11-12 #121: "1.5 GB" in a German UI reads as grouped digits.
  it('writes the decimal separator of the UI language', () => {
    document.documentElement.lang = 'de';
    expect(formatBytes(1610612736)).toBe('1,5 GB');
    document.documentElement.lang = 'en';
    expect(formatBytes(1610612736)).toBe('1.5 GB');
    document.documentElement.lang = 'fr';
    expect(formatBytes(1610612736)).toBe('1,5 GB');
  });

  it('falls back to German before the language is known', () => {
    document.documentElement.lang = '';
    expect(formatBytes(1610612736)).toBe('1,5 GB');
  });

  it('never groups digits', () => {
    document.documentElement.lang = 'de';
    expect(formatBytes(1023)).toBe('1023 B');
  });
});

describe('formatDate', () => {
  it('returns an em dash for null/0/undefined', () => {
    expect(formatDate(null)).toBe('—');
    expect(formatDate(0)).toBe('—');
    expect(formatDate(undefined)).toBe('—');
  });

  it('formats a real timestamp to a non-empty string', () => {
    const out = formatDate(1709300000000);
    expect(out).not.toBe('—');
    expect(out.length).toBeGreaterThan(0);
  });

  it('is stable across calls (singleton formatter reuse)', () => {
    const ts = 1709300000000;
    expect(formatDate(ts)).toBe(formatDate(ts));
  });
});

describe('formatTime', () => {
  it('accepts both a number and a Date', () => {
    const ts = 1709300000000;
    expect(formatTime(ts)).toBe(formatTime(new Date(ts)));
  });
});

// Review 2026-11-12 #95: "in 5 Min" / "in 3 Std" / "in 2 Tage" in every
// language, and "in 1 Tage" in German.
describe('formatRelativeFromNow', () => {
  const MIN = 60_000;

  it('says minutes, hours and days in the UI language', () => {
    const en = [5 * MIN, 3 * 60 * MIN, 2 * 1440 * MIN].map((ms) => formatRelativeFromNow(ms, 'en'));
    expect(en[0]).toMatch(/5/);
    for (const text of en) expect(text).not.toMatch(/\bMin\b|\bStd\b|\bTage\b/);
    expect(formatRelativeFromNow(2 * 1440 * MIN, 'fr')).not.toMatch(/Tage/);
  });

  it('uses the singular where the language needs it', () => {
    expect(formatRelativeFromNow(1440 * MIN, 'de')).not.toMatch(/1 Tage\b/);
    expect(formatRelativeFromNow(1440 * MIN, 'de')).toMatch(/1 Tag/);
  });

  it('never says "in 0 minutes"', () => {
    expect(formatRelativeFromNow(10_000, 'en')).toMatch(/1/);
  });
});

// Review 2026-11-12 #25: the live log formats every row with this helper; it
// reuses one formatter instead of building an ICU formatter per row.
describe('formatTimeWithSeconds', () => {
  const ts = 1709300001000;
  const opts = { hour: '2-digit', minute: '2-digit', second: '2-digit' } as const;

  it('gives the same text as toLocaleTimeString with seconds', () => {
    expect(formatTimeWithSeconds(ts)).toBe(new Date(ts).toLocaleTimeString(undefined, opts));
  });

  it('accepts a number and a Date alike', () => {
    expect(formatTimeWithSeconds(new Date(ts))).toBe(formatTimeWithSeconds(ts));
  });
});

// Review 2026-11-12 #166/#170: how long a run took, in units, never as a clock.
describe('formatRunDuration', () => {
  it.each([
    [0, '0 s'],
    [45_000, '45 s'],
    [723_000, '12 min 3 s'],
    [720_000, '12 min'],
    [3_723_000, '1 h 2 min'],
    [7_200_000, '2 h'],
  ])('%i ms reads "%s"', (ms, text) => {
    expect(formatRunDuration(ms)).toBe(text);
  });

  it('a negative or unknown span reads as a dash', () => {
    expect(formatRunDuration(-5)).toBe('\u2014');
    expect(formatRunDuration(Number.NaN)).toBe('\u2014');
  });
});

// Review 2026-11-12 #121: RunSummary and UpdatePage had their own copies,
// with "." decimals and no hour unit.
describe('one formatter for sizes and run durations', () => {
  it('no renderer file but format.ts defines formatBytes or formatDuration', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const root = path.resolve(__dirname, '..');
    const offenders = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.tsx?$/.test(f) && !/\.spec\.tsx?$/.test(f))
      .filter((f) => path.resolve(root, f) !== path.resolve(__dirname, 'format.ts'))
      .filter((f) =>
        /function (formatBytes|formatDuration)\b/.test(readFileSync(path.join(root, f), 'utf8')),
      );
    expect(offenders).toEqual([]);
  });
});

// Review 2026-11-12 #140: counts follow the UI language, not the OS locale —
// "1,234 kopiert" in a German UI on English Windows read as about 1.2.
describe('formatCount', () => {
  afterEach(() => {
    document.documentElement.lang = '';
  });

  it('groups digits for the UI language', () => {
    document.documentElement.lang = 'de';
    expect(formatCount(1234)).toBe('1.234');
    document.documentElement.lang = 'en';
    expect(formatCount(1234)).toBe('1,234');
  });

  it('uses German before the language is set', () => {
    document.documentElement.lang = '';
    expect(formatCount(1234567)).toBe('1.234.567');
  });
});
