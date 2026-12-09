// ---------------------------------------------------------------------------
// SyncVault — free space from `fs.statfs`
// ---------------------------------------------------------------------------
// POSIX statvfs counts `f_bavail` in units of the FRAGMENT size (`f_frsize`),
// not of `f_bsize`; where the two differ, `bavail * bsize` over-reports the
// room. Node exposes `frsize` (same as `bsize` on Windows); a value missing or
// zero falls back to `bsize`.
// ---------------------------------------------------------------------------

export interface FreeSpaceInfo {
  bavail: number;
  bsize: number;
  frsize?: number;
}

/** Bytes an unprivileged writer may still use on the volume. */
export function availableBytes(info: FreeSpaceInfo): number {
  const unit = typeof info.frsize === 'number' && info.frsize > 0 ? info.frsize : info.bsize;
  return info.bavail * unit;
}
