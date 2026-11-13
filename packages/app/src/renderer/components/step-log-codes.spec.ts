import { describe, it, expect } from 'vitest';
import { stepLogCodeKey } from './step-log-codes.js';

// The locale sweep in LiveLog.spec.tsx checks that each key exists in all
// five languages; this pins the mapping itself.
describe('step-log codes — work folder for archives (0.10.4 §C)', () => {
  it.each([
    ['BACKUP_VERIFY_MISMATCH', 'simpleJob.error.verifyMismatch'],
    ['BACKUP_TRANSFER_FAILED', 'simpleJob.error.transferFailed'],
    ['BACKUP_STAGING_NO_SPACE', 'simpleJob.error.stagingNoSpace'],
    ['BACKUP_STAGING_NOT_PRIVATE', 'simpleJob.error.stagingNotPrivate'],
  ])('explains %s', (code, key) => {
    expect(stepLogCodeKey(code)).toBe(key);
  });
});

describe('step-log codes — a drive that does not answer (review 2026-11-12 #0)', () => {
  it('explains root-unreachable', () => {
    expect(stepLogCodeKey('root-unreachable')).toBe('simpleJob.error.rootUnreachable');
  });
});

// Review 2026-11-12 #172: the destination refused modification times, so the
// files are copied again on every run.
describe('step-log codes — modification times not kept (review 2026-11-12 #172)', () => {
  it('explains RUN_TIMESTAMPS_NOT_KEPT', () => {
    expect(stepLogCodeKey('RUN_TIMESTAMPS_NOT_KEPT')).toBe('runReason.timestampsNotKept');
  });
});
