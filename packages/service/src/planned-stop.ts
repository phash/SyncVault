// ---------------------------------------------------------------------------
// SyncVault — "this stop is planned": no SystemShutdown jobs
// ---------------------------------------------------------------------------
// Review 2026-11-12 #160: node-windows forwards every `net stop` as the IPC
// message 'shutdown', and service-main ran the "beim Herunterfahren" jobs on
// each — also for an update, a reconfigure or `syncvault service stop`, cut
// off after 13 s. Whoever stops the service on purpose (the elevated CLI,
// the installer through it) leaves this marker in the data dir first; the
// service consumes it on its next stop. Only SYSTEM, Administrators and the
// service account may write the data dir, so no standard user can plant it.
// ---------------------------------------------------------------------------

import { lstatSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const PLANNED_STOP_MARKER = 'planned-stop';

/** A marker older than this is left over from a stop that never came. */
export const PLANNED_STOP_MAX_AGE_MS = 60_000;

/** Mark the next stop as planned. Never writes through an existing entry. */
export function writePlannedStopMarker(dataDir: string): void {
  const marker = path.join(dataDir, PLANNED_STOP_MARKER);
  try {
    // A link is removed itself (unlink never follows it); a folder throws.
    lstatSync(marker);
    unlinkSync(marker);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  // `wx`: O_CREAT | O_EXCL — fails on anything that appeared meanwhile, and
  // does not follow a link at the name.
  writeFileSync(marker, `${new Date().toISOString()}\n`, { flag: 'wx' });
}

/**
 * Whether the stop now under way was planned — true only for a fresh, plain
 * marker file. Any marker (fresh, stale, or a link) is removed.
 */
export function consumePlannedStopMarker(dataDir: string, now: number = Date.now()): boolean {
  const marker = path.join(dataDir, PLANNED_STOP_MARKER);
  let fresh: boolean;
  try {
    const stat = lstatSync(marker);
    fresh = stat.isFile() && now - stat.mtimeMs < PLANNED_STOP_MAX_AGE_MS;
  } catch {
    return false;
  }
  try {
    unlinkSync(marker);
  } catch {
    // Still answered: a marker that cannot be removed is old news next time.
  }
  return fresh;
}
