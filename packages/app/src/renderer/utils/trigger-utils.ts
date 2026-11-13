// ---------------------------------------------------------------------------
// SyncVault — Trigger utility helpers
// ---------------------------------------------------------------------------
// Type-safe helpers for working with the Trigger discriminated union so that
// renderer code never needs raw `as` casts to access trigger-variant fields.
// ---------------------------------------------------------------------------

import type { Trigger, ScheduleTrigger } from '@syncvault/core';
import { TriggerType } from '@syncvault/core';

/**
 * Extract the cron expression from a trigger if it is a Schedule trigger.
 * Returns null for all other trigger types.
 */
export function getScheduleCron(trigger: Trigger): string | null {
  return trigger.type === TriggerType.Schedule ? trigger.cron : null;
}

/**
 * Find the first Schedule trigger in a trigger array, or null if none exists.
 */
export function findScheduleTrigger(triggers: Trigger[]): ScheduleTrigger | null {
  return triggers.find((t): t is ScheduleTrigger => t.type === TriggerType.Schedule) ?? null;
}

/** Triggers that start a run without anyone clicking (review 2026-11-12 #78). */
const UNATTENDED_TRIGGERS: ReadonlySet<string> = new Set<string>([
  TriggerType.Schedule,
  TriggerType.FileWatcher,
  TriggerType.FileAdded,
  TriggerType.FileDeleted,
  TriggerType.SystemStart,
]);

/** True when any trigger starts a run by itself (schedule, folder watch, system start). */
export function runsUnattended(triggers: readonly Trigger[]): boolean {
  return triggers.some((trigger) => UNATTENDED_TRIGGERS.has(trigger.type));
}
