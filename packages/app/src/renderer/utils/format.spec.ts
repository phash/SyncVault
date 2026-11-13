// ---------------------------------------------------------------------------
// SyncVault — shared format helpers tests
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import {
  formatBytes,
  formatDate,
  formatRelativeFromNow,
  formatTime,
  formatTimeWithSeconds,
} from './format.js';

describe('formatBytes', () => {
  it('returns "0 B" for zero', () => {
    expect(formatBytes(0)).toBe('0 B');
  });

  it('formats bytes without decimals', () => {
    expect(formatBytes(512)).toBe('512 B');
  });

  it('formats kilobytes with one decimal', () => {
    expect(formatBytes(204800)).toBe('200.0 KB');
  });

  it('formats megabytes with one decimal', () => {
    expect(formatBytes(3145728)).toBe('3.0 MB');
  });

  it('caps at TB for very large values', () => {
    const result = formatBytes(1024 ** 5); // 1 PB worth of bytes
    expect(result.endsWith(' TB')).toBe(true);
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
