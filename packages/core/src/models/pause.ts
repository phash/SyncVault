// ---------------------------------------------------------------------------
// SyncVault — how long a pause holds (review 2026-11-12 #15)
// ---------------------------------------------------------------------------
// A paused job holds back every automatic start (#83). A pause the user
// forgot used to do that for good — across restarts, with the tray green and
// no mail. Now it lifts itself 24 h after it began: the next automatic start
// after that runs the job again (the paused run is ended as superseded). No
// imports, so the renderer bundle (which aliases `@syncvault/core` to
// types.ts) can use it too.
// ---------------------------------------------------------------------------

/** How long a pause holds back automatic starts. */
export const PAUSE_AUTO_LIFT_MS = 24 * 60 * 60 * 1000;

/**
 * When the pause of `run` lifts (epoch ms), or null when the run is not
 * paused. A paused run without a recorded start (none can exist after the
 * V16 migration) lifts at once rather than never.
 */
export function pauseEndsAt(run: { status: string; pausedAt?: number | null }): number | null {
  if (run.status !== 'paused') return null;
  return (run.pausedAt ?? 0) + PAUSE_AUTO_LIFT_MS;
}
