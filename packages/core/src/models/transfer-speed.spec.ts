import { describe, it, expect } from 'vitest';
import {
  SPEED_WINDOW_MS,
  SpeedMeter,
  CoarseSpeedMeter,
  averageBytesPerSecond,
  formatPhaseSummary,
  BYTE_MOVING_PHASES,
} from './transfer-speed.js';

describe('SpeedMeter', () => {
  it('measures bytes over the window', () => {
    const m = new SpeedMeter();
    m.sample(0, 0);
    m.sample(3_000_000, 1000);
    expect(m.bytesPerSecond(1000)).toBe(3_000_000);
  });

  it('decays to 0 when no sample arrives', () => {
    const m = new SpeedMeter();
    m.sample(0, 0);
    m.sample(3_000_000, 1000);
    expect(m.bytesPerSecond(1000 + SPEED_WINDOW_MS + 1)).toBe(0);
  });

  it('reset starts a fresh window', () => {
    const m = new SpeedMeter();
    m.sample(0, 0);
    m.sample(3_000_000, 1000);
    m.reset();
    m.sample(0, 5000);
    expect(m.bytesPerSecond(5000)).toBe(0);
  });
});

describe('CoarseSpeedMeter', () => {
  it('returns 0 until two different values exist', () => {
    const m = new CoarseSpeedMeter();
    m.sample(0, 0);
    m.sample(0, 1000);
    expect(m.bytesPerSecond()).toBe(0);
  });

  it('holds its value while the percent stands still', () => {
    const m = new CoarseSpeedMeter();
    m.sample(0, 0);
    m.sample(60e6, 1000);
    m.sample(60e6, 10_000);
    expect(m.bytesPerSecond()).toBe(60e6 / 3);
    m.sample(60e6, 60_000);
    expect(m.bytesPerSecond()).toBe(60e6 / 3);
  });

  it('reset forgets earlier values', () => {
    const m = new CoarseSpeedMeter();
    m.sample(0, 0);
    m.sample(60e6, 5000);
    m.reset();
    expect(m.bytesPerSecond()).toBe(0);
  });
});

describe('averageBytesPerSecond', () => {
  it('divides bytes by elapsed time', () => {
    expect(averageBytesPerSecond(30e9, 0, 1_200_000)).toBe(25e6);
  });
  it('is null for zero elapsed time', () => {
    expect(averageBytesPerSecond(5, 10, 10)).toBeNull();
  });
  it('is null for unknown bytes', () => {
    expect(averageBytesPerSecond(null, 0, 1000)).toBeNull();
  });
});

describe('formatPhaseSummary', () => {
  it('carries bytes, duration and average speed', () => {
    expect(formatPhaseSummary(30e9, 1_200_000)).toEqual({
      bytes: 30e9,
      durationMs: 1_200_000,
      bytesPerSecond: 25e6,
    });
  });
  it('has no speed for a zero duration', () => {
    expect(formatPhaseSummary(5, 0).bytesPerSecond).toBeNull();
  });
});

describe('BYTE_MOVING_PHASES', () => {
  it('excludes hash, confirm and scan', () => {
    expect(BYTE_MOVING_PHASES.has('hash')).toBe(false);
    expect(BYTE_MOVING_PHASES.has('confirm')).toBe(false);
    expect(BYTE_MOVING_PHASES.has('scan')).toBe(false);
    expect(BYTE_MOVING_PHASES.has('copy')).toBe(true);
  });
});
