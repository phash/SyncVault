// ---------------------------------------------------------------------------
// SyncVault — options every cron task is scheduled with
// ---------------------------------------------------------------------------
// Review 2026-11-12 #8. node-cron runs a slot only when its timer fires
// within `missedExecutionTolerance` of the planned time — by default ONE
// second. A timer that fires later (the computer was asleep at 03:00, or the
// process was busy for two seconds) marks the slot "missed" and waits for the
// next one. A nightly backup on a PC that sleeps at night never ran, with no
// run row and no log line.
//
// With a day of tolerance the most recent slot still runs when the timer
// finally fires. node-cron itself keeps a late slot from running once the
// NEXT slot is due, so a job that runs every minute is not replayed sixty
// times after an hour of sleep — it runs once.
//
// Not covered here: a computer that was switched OFF at the planned time.
// Nothing is running then, so there is no timer to fire late.
// ---------------------------------------------------------------------------

/** How late a planned run may still start. */
export const MISSED_RUN_TOLERANCE_MS = 24 * 60 * 60 * 1000;

/** The options object for `cron.schedule` — jobs and workflows alike. */
export function lateRunCronOptions(): { missedExecutionTolerance: number } {
  return { missedExecutionTolerance: MISSED_RUN_TOLERANCE_MS };
}
