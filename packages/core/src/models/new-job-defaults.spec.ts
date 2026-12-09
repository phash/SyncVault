// ---------------------------------------------------------------------------
// Field feedback 2026-12 (WP5): one set of defaults for a NEW job, shared by
// the app's simple job builder and `syncvault job add`.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import {
  ConflictStrategy,
  JobType,
  NEW_JOB_DEFAULTS,
  TriggerType,
  newJobDeleteOrphans,
  newJobFilters,
  triggersForWatchEvents,
} from './types.js';
import { TriggerSchema } from './schemas.js';

describe('new job defaults (field feedback 2026-12, WP5)', () => {
  it('a new job copies (never deletes), newer wins, runs on changed + added files', () => {
    expect(NEW_JOB_DEFAULTS.type).toBe(JobType.Backup);
    expect(NEW_JOB_DEFAULTS.conflictStrategy).toBe(ConflictStrategy.NewerWins);
    expect(NEW_JOB_DEFAULTS.watchEvents).toEqual({ changed: true, added: true, deleted: false });
    expect(TriggerSchema.safeParse({ type: 'schedule', cron: NEW_JOB_DEFAULTS.cron }).success).toBe(
      true,
    );
  });

  it('only a one-way sync (mirror) deletes orphans by default', () => {
    expect(newJobDeleteOrphans(JobType.Backup)).toBe(false);
    expect(newJobDeleteOrphans(JobType.SyncOne)).toBe(true);
    expect(newJobDeleteOrphans(JobType.SyncTwo)).toBe(false);
  });

  it('dot files are copied by a copy job only (#50: mirror / two-way skip them)', () => {
    expect(newJobFilters(JobType.Backup)).toEqual({ includeHidden: true });
    expect(newJobFilters(JobType.SyncOne)).toEqual({});
    expect(newJobFilters(JobType.SyncTwo)).toEqual({});
  });

  it('maps watch events to triggers in changed → added → deleted order', () => {
    expect(triggersForWatchEvents(NEW_JOB_DEFAULTS.watchEvents)).toEqual([
      { type: TriggerType.FileWatcher },
      { type: TriggerType.FileAdded },
    ]);
    expect(triggersForWatchEvents({ changed: false, added: false, deleted: true })).toEqual([
      { type: TriggerType.FileDeleted },
    ]);
    // Nothing selected: start by hand, never a job without any trigger.
    expect(triggersForWatchEvents({ changed: false, added: false, deleted: false })).toEqual([
      { type: TriggerType.Manual },
    ]);
  });
});
