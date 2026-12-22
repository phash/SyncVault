// ---------------------------------------------------------------------------
// What a drive letter maps to (`net use M: \\nas\data`)
// ---------------------------------------------------------------------------
// The overlap guard compares a mapped drive by its UNC target, but one share
// under two SERVER NAMES only meets when the names are resolved — for that the
// alias check (`uncAliasRefusal`) needs the drive's target. The lookup is
// asynchronous and bounded: a synchronous realpath on a sleeping NAS freezes
// the app (embedded) or the service loop.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import { createDriveLimiter, WatchRootLookupTimeoutError } from '@syncvault/core';

/**
 * The UNC target of a drive root (`M:\`); null for a local drive; undefined
 * when the drive did not answer in time.
 */
export type NetworkDriveTarget = (driveRoot: string) => Promise<string | null | undefined>;

export interface NetworkDriveTargetDeps {
  platform?: NodeJS.Platform;
  realpath?: (p: string) => Promise<string>;
  timeoutMs?: number;
}

const DRIVE_TARGET_TIMEOUT_MS = 10_000;

export function createNetworkDriveTarget(deps: NetworkDriveTargetDeps = {}): NetworkDriveTarget {
  const platform = deps.platform ?? process.platform;
  const realpath = deps.realpath ?? ((p: string): Promise<string> => fs.promises.realpath(p));
  const lookups = createDriveLimiter({
    total: 2,
    perDrive: 1,
    timeoutMs: deps.timeoutMs ?? DRIVE_TARGET_TIMEOUT_MS,
  });
  return async (driveRoot) => {
    if (platform !== 'win32') return null;
    try {
      const real = await lookups.run(driveRoot, () => realpath(driveRoot));
      return real.startsWith('\\\\') ? real : null;
    } catch (err) {
      // As in the path policy: a root that cannot be read is no mapped drive
      // (RAM disks fail realpath). Only silence leaves the question open.
      return err instanceof WatchRootLookupTimeoutError ? undefined : null;
    }
  };
}

/** The process-wide lookup (one limiter). */
export const networkDriveTarget: NetworkDriveTarget = createNetworkDriveTarget();
