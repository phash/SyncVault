import { describe, it, expect } from 'vitest';
import {
  parseUndoRetention,
  isValidUndoRetentionValue,
  UNDO_AGE_LIMIT_KEY,
  UNDO_SIZE_LIMIT_KEY,
  LEGACY_UNDO_SIZE_LIMIT_KEY,
} from './undo-retention.js';

const DAY = 24 * 60 * 60 * 1000;
const MB = 1024 * 1024;

function settings(values: Record<string, string>): (key: string) => string | null {
  return (key) => values[key] ?? null;
}

describe('parseUndoRetention (review 2026-11-12 #13)', () => {
  it('keeps 30 days and no size limit while nothing is set', () => {
    expect(parseUndoRetention(settings({}))).toEqual({ ageMs: 30 * DAY, maxBytes: null });
  });

  it('applies the stored values', () => {
    expect(
      parseUndoRetention(settings({ [UNDO_AGE_LIMIT_KEY]: '7', [UNDO_SIZE_LIMIT_KEY]: '1024' })),
    ).toEqual({ ageMs: 7 * DAY, maxBytes: 1024 * MB });
  });

  it('falls back on unreadable values and clamps out-of-range ones', () => {
    expect(parseUndoRetention(settings({ [UNDO_AGE_LIMIT_KEY]: 'abc' })).ageMs).toBe(30 * DAY);
    expect(parseUndoRetention(settings({ [UNDO_AGE_LIMIT_KEY]: '0' })).ageMs).toBe(30 * DAY);
    expect(parseUndoRetention(settings({ [UNDO_AGE_LIMIT_KEY]: '9999' })).ageMs).toBe(365 * DAY);
    expect(parseUndoRetention(settings({ [UNDO_SIZE_LIMIT_KEY]: 'NaN' })).maxBytes).toBeNull();
    expect(parseUndoRetention(settings({ [UNDO_SIZE_LIMIT_KEY]: '999999' })).maxBytes).toBe(
      102_400 * MB,
    );
  });
});

describe('isValidUndoRetentionValue', () => {
  it('accepts whole numbers in range only', () => {
    expect(isValidUndoRetentionValue(UNDO_AGE_LIMIT_KEY, '7')).toBe(true);
    expect(isValidUndoRetentionValue(UNDO_AGE_LIMIT_KEY, '0')).toBe(false);
    expect(isValidUndoRetentionValue(UNDO_AGE_LIMIT_KEY, '366')).toBe(false);
    expect(isValidUndoRetentionValue(UNDO_AGE_LIMIT_KEY, '1.5')).toBe(false);
    expect(isValidUndoRetentionValue(UNDO_SIZE_LIMIT_KEY, 'abc')).toBe(false);
    expect(isValidUndoRetentionValue(UNDO_SIZE_LIMIT_KEY, '102400')).toBe(true);
    expect(isValidUndoRetentionValue(UNDO_SIZE_LIMIT_KEY, '102401')).toBe(false);
    // Empty = no size limit; an empty age is not a value.
    expect(isValidUndoRetentionValue(UNDO_SIZE_LIMIT_KEY, '')).toBe(true);
    expect(isValidUndoRetentionValue(UNDO_AGE_LIMIT_KEY, '')).toBe(false);
  });
});

// Review: the old Undo page started with 1024 MB and always saved both keys,
// so anyone who saved only to change the age has `undoSizeLimitMb = 1024`
// stored — a value that was never applied. It must not become a cap that
// deletes restore copies after the update.
describe('the size cap saved by the old Undo page', () => {
  it('is not applied — the cap lives under a new key', () => {
    expect(LEGACY_UNDO_SIZE_LIMIT_KEY).toBe('undoSizeLimitMb');
    expect(UNDO_SIZE_LIMIT_KEY).not.toBe('undoSizeLimitMb');
    expect(parseUndoRetention(settings({ undoSizeLimitMb: '1024' })).maxBytes).toBeNull();
    expect(parseUndoRetention(settings({ [UNDO_SIZE_LIMIT_KEY]: '1024' })).maxBytes).toBe(
      1024 * 1024 * 1024,
    );
  });
});
