import { describe, it, expect } from 'vitest';
import { stepLogCodeKey } from './step-log-codes.js';

// The locale sweep in LiveLog.spec.tsx checks that each key exists in all
// five languages; this pins the mapping itself.
describe('step-log codes — work folder for archives (0.10.4 §C)', () => {
  it.each([
    ['BACKUP_VERIFY_MISMATCH', 'simpleJob.error.verifyMismatch'],
    ['BACKUP_TRANSFER_FAILED', 'simpleJob.error.transferFailed'],
    ['BACKUP_STAGING_NO_SPACE', 'simpleJob.error.stagingNoSpace'],
    ['BACKUP_DEST_NO_SPACE', 'simpleJob.error.destNoSpace'],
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

// Review 2026-11-12 #40: a plain job's per-file errors showed the raw errno
// text ("EBUSY: resource busy or locked, copyfile …") with no explanation.
describe("step-log codes — a plain job's file errors (review 2026-11-12 #40)", () => {
  it.each([
    ['FILE_ACCESS_DENIED', 'fileError.accessDenied'],
    ['FILE_IN_USE', 'fileError.inUse'],
    ['FILE_DISK_FULL', 'fileError.diskFull'],
    ['FILE_VANISHED', 'fileError.vanished'],
    ['FILE_PATH_TOO_LONG', 'fileError.pathTooLong'],
    ['FILE_CASE_TWIN', 'fileError.caseTwin'],
    ['SOURCE_LINK_SKIPPED', 'fileError.linkSkipped'],
  ])('explains %s', (code, key) => {
    expect(stepLogCodeKey(code)).toBe(key);
  });
});

// Field feedback 2026-12: a job stored with an FTP / SFTP location (removed)
// is refused when it runs; the history says so in the user's language.
describe('step-log codes — a removed location type (field feedback 2026-12)', () => {
  it('explains LOCATION_TYPE_UNSUPPORTED', () => {
    expect(stepLogCodeKey('LOCATION_TYPE_UNSUPPORTED')).toBe('pipeline.errorAdapterNotWired');
  });
});

// WP10: a run whose network share could not be connected says why, in the
// user's language, with the way out (Settings › Folders & access).
describe('step-log codes — network shares (WP10)', () => {
  it.each([
    ['NETWORK_SHARE_AUTH_FAILED', 'runReason.networkShareAuthFailed'],
    ['NETWORK_SHARE_UNREACHABLE', 'runReason.networkShareUnreachable'],
    ['NETWORK_SHARE_SECRET_UNREADABLE', 'runReason.networkSharePassword'],
    ['NETWORK_SHARE_CREDENTIALS_MISSING', 'runReason.networkSharePassword'],
    // Review C1/D1: a stored watch trigger on a share folder, recorded once per start.
    ['WATCH_ON_NETWORK_SHARE', 'runReason.watchOnNetworkShare'],
  ])('explains %s', (code, key) => {
    expect(stepLogCodeKey(code)).toBe(key);
  });
});
