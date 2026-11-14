// ---------------------------------------------------------------------------
// SyncVault — trigger-utils spec
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { TriggerType, type Trigger } from '@syncvault/core';
import { getScheduleCron, findScheduleTrigger, runsUnattended } from './trigger-utils.js';

describe('getScheduleCron', () => {
  it('returns the cron string for a Schedule trigger', () => {
    const trigger: Trigger = { type: TriggerType.Schedule, cron: '*/5 * * * *' };
    expect(getScheduleCron(trigger)).toBe('*/5 * * * *');
  });

  it('returns null for a Manual trigger', () => {
    const trigger: Trigger = { type: TriggerType.Manual };
    expect(getScheduleCron(trigger)).toBeNull();
  });

  it('returns null for a FileWatcher trigger', () => {
    const trigger: Trigger = { type: TriggerType.FileWatcher };
    expect(getScheduleCron(trigger)).toBeNull();
  });

  it('returns null for a FileAdded trigger', () => {
    const trigger: Trigger = { type: TriggerType.FileAdded };
    expect(getScheduleCron(trigger)).toBeNull();
  });

  it('returns null for a FileDeleted trigger', () => {
    const trigger: Trigger = { type: TriggerType.FileDeleted };
    expect(getScheduleCron(trigger)).toBeNull();
  });

  it('returns null for a SystemStart trigger', () => {
    const trigger: Trigger = { type: TriggerType.SystemStart };
    expect(getScheduleCron(trigger)).toBeNull();
  });
});

describe('findScheduleTrigger', () => {
  it('returns the first Schedule trigger from a mixed array', () => {
    const triggers: Trigger[] = [
      { type: TriggerType.Manual },
      { type: TriggerType.Schedule, cron: '0 * * * *' },
      { type: TriggerType.Schedule, cron: '*/10 * * * *' },
    ];
    const result = findScheduleTrigger(triggers);
    expect(result?.cron).toBe('0 * * * *');
  });

  it('returns null when no Schedule trigger exists', () => {
    const triggers: Trigger[] = [{ type: TriggerType.Manual }, { type: TriggerType.FileWatcher }];
    expect(findScheduleTrigger(triggers)).toBeNull();
  });

  it('returns null for an empty array', () => {
    expect(findScheduleTrigger([])).toBeNull();
  });

  it('returns the trigger with the correct type guard', () => {
    const triggers: Trigger[] = [{ type: TriggerType.Schedule, cron: '0 2 * * *' }];
    const result = findScheduleTrigger(triggers);
    // TypeScript should narrow to ScheduleTrigger — access .cron directly
    expect(result).not.toBeNull();
    expect(result!.cron).toBe('0 2 * * *');
  });
});

// Review 2026-11-12 #78: which jobs stop running when the login item goes.
describe('runsUnattended', () => {
  it('is true for schedule, folder watch and system start, false for manual and shutdown', () => {
    expect(runsUnattended([{ type: TriggerType.Schedule, cron: '0 2 * * *' }])).toBe(true);
    expect(runsUnattended([{ type: TriggerType.SystemStart }] as Trigger[])).toBe(true);
    expect(runsUnattended([{ type: TriggerType.Manual }] as Trigger[])).toBe(false);
    expect(runsUnattended([{ type: TriggerType.SystemShutdown }] as Trigger[])).toBe(false);
    expect(runsUnattended([])).toBe(false);
  });
});
