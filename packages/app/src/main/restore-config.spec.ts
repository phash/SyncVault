// ---------------------------------------------------------------------------
// runConfigRestore — a restore the service cannot start on is taken back
// (review 2026-11-12 #73)
// ---------------------------------------------------------------------------
// The app's better-sqlite3 is built for Electron, so this spec cannot open a
// database; the file swap itself (restoreBackup / undoRestore) is checked on
// disk in core's config-backup-service.spec.ts. Here: the order of the steps
// and which database the user ends up with.

import { describe, it, expect, vi } from 'vitest';
import { runConfigRestore, RestoreStartFailedError } from './restore-config.js';
import type { ConfigRestoreDeps } from './restore-config.js';

/** A database file as a value: restore swaps it, undo swaps it back. */
function fakeDeps(starts: Array<{ success: boolean; error?: string }>): ConfigRestoreDeps & {
  calls: string[];
  db: () => string;
} {
  let db = 'WORKING';
  let movedAside: string | null = null;
  const calls: string[] = [];
  return {
    calls,
    db: () => db,
    restore: vi.fn(async () => {
      calls.push('restore');
      movedAside = db;
      db = 'RESTORED';
      return { preRestoreBackup: 'syncvault.db.pre-restore-1' };
    }),
    undoRestore: vi.fn(async (pre: string | null) => {
      calls.push(`undo:${String(pre)}`);
      if (movedAside !== null) db = movedAside;
    }),
    startServer: vi.fn(async () => {
      calls.push(`start:${db}`);
      return starts.shift() ?? { success: true };
    }),
    stopServer: vi.fn(async () => {
      calls.push('stop');
    }),
    logError: vi.fn(),
  };
}

describe('runConfigRestore', () => {
  it('puts the working database back when the service does not start on the restored one', async () => {
    const deps = fakeDeps([{ success: false, error: 'migration failed' }, { success: true }]);

    await expect(runConfigRestore(deps)).rejects.toBeInstanceOf(RestoreStartFailedError);

    expect(deps.calls).toEqual([
      'restore',
      'start:RESTORED',
      'stop',
      'undo:syncvault.db.pre-restore-1',
      'start:WORKING',
    ]);
    expect(deps.db()).toBe('WORKING');
    expect(deps.logError).toHaveBeenCalledWith(expect.any(String), 'migration failed');
  });

  it('keeps the restored database when the service starts on it', async () => {
    const deps = fakeDeps([{ success: true }]);

    await runConfigRestore(deps);

    expect(deps.calls).toEqual(['restore', 'start:RESTORED']);
    expect(deps.undoRestore).not.toHaveBeenCalled();
  });

  it('a failed restore still brings the service back up and passes its error on', async () => {
    const deps = fakeDeps([{ success: true }]);
    deps.restore = vi.fn(async () => {
      deps.calls.push('restore');
      throw new Error('integrity_check failed');
    });

    await expect(runConfigRestore(deps)).rejects.toThrow('integrity_check failed');
    expect(deps.calls).toEqual(['restore', 'start:WORKING']);
    expect(deps.undoRestore).not.toHaveBeenCalled();
  });

  it('still reports the failure, and logs it, when the old database does not start either', async () => {
    const deps = fakeDeps([{ success: false }, { success: false }]);

    await expect(runConfigRestore(deps)).rejects.toBeInstanceOf(RestoreStartFailedError);
    expect(deps.logError).toHaveBeenCalledTimes(2);
  });

  it('starts again on the old data even when putting it back failed', async () => {
    const deps = fakeDeps([{ success: false }, { success: true }]);
    deps.undoRestore = vi.fn(async () => {
      throw new Error('EBUSY');
    });

    await expect(runConfigRestore(deps)).rejects.toBeInstanceOf(RestoreStartFailedError);
    expect(deps.startServer).toHaveBeenCalledTimes(2);
    expect(deps.logError).toHaveBeenCalledWith(expect.any(String), expect.any(Error));
  });

  // Follow-up of #96/#99: when the live database could not be read, the
  // ledger comes from the snapshot — archives made since are untracked. The
  // caller has to be told so it can say so.
  it('reports tracking lost when the snapshot ledger was kept', async () => {
    const deps = fakeDeps([{ success: true }]);
    deps.restore = vi.fn(async () => ({
      preRestoreBackup: 'pre',
      operationalState: 'kept-from-snapshot' as const,
    }));

    await expect(runConfigRestore(deps)).resolves.toEqual({ trackingLost: true });
  });

  it('reports no tracking loss when the live ledger was carried over', async () => {
    const deps = fakeDeps([{ success: true }]);
    deps.restore = vi.fn(async () => ({
      preRestoreBackup: 'pre',
      operationalState: 'carried-over' as const,
    }));

    await expect(runConfigRestore(deps)).resolves.toEqual({ trackingLost: false });
  });
});
