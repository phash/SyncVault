// ---------------------------------------------------------------------------
// SyncVault — shared format helpers tests
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { formatBytes, formatDate, formatTime } from './format.js';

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
