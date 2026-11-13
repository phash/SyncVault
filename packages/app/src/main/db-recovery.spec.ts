// ---------------------------------------------------------------------------
// Review 2026-11-12 #99 / #194: a start that failed on the database itself
// ---------------------------------------------------------------------------
import { describe, it, expect, vi } from 'vitest';
import {
  offerDatabaseRecovery,
  startFailureFromError,
  type DbRecoveryBoxOptions,
  type DbRecoveryDeps,
} from './db-recovery.js';

interface FakeWindow {
  isDestroyed: () => boolean;
}

function makeDeps(over: Partial<DbRecoveryDeps<FakeWindow>> = {}) {
  const order: string[] = [];
  const window: FakeWindow = { isDestroyed: () => false };
  const deps: DbRecoveryDeps<FakeWindow> = {
    getWindow: () => window,
    revealWindow: vi.fn(() => {
      order.push('reveal');
    }),
    showMessageBox: vi.fn(() => {
      order.push('dialog');
      return Promise.resolve({ response: 0 });
    }),
    translate: (key, vars) => `${key}${vars ? ` ${JSON.stringify(vars)}` : ''}`,
    logPath: 'C:\\Users\\x\\service-error.log',
    logError: vi.fn(),
    findSnapshot: vi.fn(() =>
      Promise.resolve({
        backupDir: 'C:\\Users\\x\\backups\\pre-update-0.10.7-20261101-120000',
        createdAt: '2026-11-01T12:00:00.000Z',
      }),
    ),
    formatDate: (iso) => `date(${iso})`,
    restore: vi.fn(() => {
      order.push('restore');
      return Promise.resolve();
    }),
    onRestored: vi.fn(() => {
      order.push('restored');
    }),
    ...over,
  };
  return { deps, order, window };
}

const corrupt = { success: false, code: 'DB_CORRUPT', error: 'damaged' } as const;

describe('startFailureFromError', () => {
  it('a damaged database gets the DB_CORRUPT code and a text that names the cause', () => {
    const err = Object.assign(new Error('raw sqlite text'), { code: 'DB_CORRUPT' });
    const res = startFailureFromError(err, (key, vars) => `${key}${JSON.stringify(vars ?? {})}`);
    expect(res).toEqual({ success: false, code: 'DB_CORRUPT', error: 'serviceError.dbCorrupt{}' });
  });

  it('a newer schema names both versions and the next step', () => {
    const err = Object.assign(new Error('x'), {
      code: 'DB_SCHEMA_TOO_NEW',
      found: 17,
      supported: 15,
    });
    const res = startFailureFromError(err, (key, vars) => `${key}${JSON.stringify(vars ?? {})}`);
    expect(res).toEqual({
      success: false,
      code: 'DB_SCHEMA_TOO_NEW',
      error: 'serviceError.dbTooNew{"found":17,"supported":15}',
    });
  });

  // Review 2026-11-12 #30 / #170: a locked, missing, full or read-only
  // location is no damage, and the text names the folder and the next step.
  it.each([
    ['DB_UNAVAILABLE', 'serviceError.dbUnavailable'],
    ['DB_DISK_FULL', 'serviceError.dbDiskFull'],
    ['DB_READONLY', 'serviceError.dbReadonly'],
    ['DB_IO', 'serviceError.dbIo'],
  ] as const)('%s gets its own text naming the folder', (code, key) => {
    const err = Object.assign(new Error('database or disk is full'), {
      code,
      dbPath: '/x/data/syncvault.db',
    });
    const res = startFailureFromError(err, (k, vars) => `${k}${JSON.stringify(vars ?? {})}`);
    expect(res).toEqual({ success: false, code, error: `${key}{"folder":"/x/data"}` });
  });

  it('an access error without a path still gets its text', () => {
    const err = Object.assign(new Error('x'), { code: 'DB_DISK_FULL' });
    const res = startFailureFromError(err, (k, vars) => `${k}${JSON.stringify(vars ?? {})}`);
    expect(res).toEqual({
      success: false,
      code: 'DB_DISK_FULL',
      error: 'serviceError.dbDiskFull{"folder":"?"}',
    });
  });

  it('any other error keeps its own message and has no code', () => {
    expect(startFailureFromError(new Error('boom'), (k) => k)).toEqual({
      success: false,
      error: 'boom',
    });
    expect(startFailureFromError('plain', (k) => k)).toEqual({ success: false, error: 'plain' });
  });
});

describe('offerDatabaseRecovery', () => {
  it('is not applicable to a successful start or another failure', async () => {
    const { deps } = makeDeps();
    expect(await offerDatabaseRecovery({ success: true }, deps)).toBe('not-applicable');
    expect(await offerDatabaseRecovery({ success: false, error: 'port' }, deps)).toBe(
      'not-applicable',
    );
    expect(
      await offerDatabaseRecovery({ success: false, code: 'DB_SCHEMA_TOO_NEW', error: 'x' }, deps),
    ).toBe('not-applicable');
    // #30 / #170: a healthy file that could not be opened or written is never
    // replaced by an older snapshot.
    for (const code of ['DB_UNAVAILABLE', 'DB_DISK_FULL', 'DB_READONLY', 'DB_IO'] as const) {
      expect(await offerDatabaseRecovery({ success: false, code, error: 'x' }, deps)).toBe(
        'not-applicable',
      );
    }
    expect(deps.findSnapshot).not.toHaveBeenCalled();
    expect(deps.showMessageBox).not.toHaveBeenCalled();
  });

  it('is not applicable without a snapshot (the plain error box says what is wrong)', async () => {
    const { deps } = makeDeps({ findSnapshot: vi.fn(() => Promise.resolve(null)) });
    expect(await offerDatabaseRecovery(corrupt, deps)).toBe('not-applicable');
    expect(deps.showMessageBox).not.toHaveBeenCalled();
  });

  it('offers the newest snapshot with its date, and restores it on consent', async () => {
    const { deps, order, window } = makeDeps();
    expect(await offerDatabaseRecovery(corrupt, deps)).toBe('restored');
    expect(order).toEqual(['reveal', 'dialog', 'restore', 'dialog', 'restored']);
    const [parent, options] = vi.mocked(deps.showMessageBox).mock.calls[0]!;
    expect(parent).toBe(window);
    expect(options.buttons).toEqual(['dbRecovery.restore', 'dbRecovery.later']);
    expect(options.defaultId).toBe(0);
    expect(options.cancelId).toBe(1);
    expect(options.detail).toContain('date(2026-11-01T12:00:00.000Z)');
    expect(deps.restore).toHaveBeenCalledWith(
      'C:\\Users\\x\\backups\\pre-update-0.10.7-20261101-120000',
    );
  });

  // Follow-up of #96: the damaged live ledger could not be carried over, so
  // archives made after the snapshot are untracked. The done box says so.
  it('the done box says when archives made after the snapshot are no longer tracked', async () => {
    const { deps } = makeDeps({
      restore: vi.fn(() => Promise.resolve({ trackingLost: true })),
    });
    expect(await offerDatabaseRecovery(corrupt, deps)).toBe('restored');
    const [, done] = vi.mocked(deps.showMessageBox).mock.calls[1]!;
    expect(done.detail).toContain('dbRecovery.trackingLost');
    expect(done.detail).toContain('date(2026-11-01T12:00:00.000Z)');
  });

  it('the done box has no such sentence when the ledger was carried over', async () => {
    const { deps } = makeDeps({
      restore: vi.fn(() => Promise.resolve({ trackingLost: false })),
    });
    await offerDatabaseRecovery(corrupt, deps);
    const [, done] = vi.mocked(deps.showMessageBox).mock.calls[1]!;
    expect(done.detail ?? '').not.toContain('dbRecovery.trackingLost');
  });

  it('restores nothing when the user declines', async () => {
    const { deps } = makeDeps({
      showMessageBox: vi.fn(() => Promise.resolve({ response: 1 })),
    });
    expect(await offerDatabaseRecovery(corrupt, deps)).toBe('declined');
    expect(deps.restore).not.toHaveBeenCalled();
    expect(deps.onRestored).not.toHaveBeenCalled();
  });

  it('a failed restore is logged and shown; nothing claims success', async () => {
    const boxes: Array<{ message: string }> = [];
    const { deps } = makeDeps({
      showMessageBox: vi.fn((_p: FakeWindow | null, o: DbRecoveryBoxOptions) => {
        boxes.push(o);
        return Promise.resolve({ response: 0 });
      }),
      restore: vi.fn(() => Promise.reject(new Error('rename failed'))),
    });
    expect(await offerDatabaseRecovery(corrupt, deps)).toBe('failed');
    expect(deps.logError).toHaveBeenCalled();
    expect(deps.onRestored).not.toHaveBeenCalled();
    expect(boxes[1]?.message).toContain('dbRecovery.failed');
    expect(boxes[1]?.message).toContain('rename failed');
  });
});
