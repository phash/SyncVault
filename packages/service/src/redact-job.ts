// ---------------------------------------------------------------------------
// SyncVault — Job response redaction (H1 audit v0.4.2)
// ---------------------------------------------------------------------------
// Strips credential fields (password, privateKey, passphrase) from Location
// objects before they leave the API. Applied to every response body that
// returns a `Job` or a `Job[]` — regardless of whether the caller is the
// Electron app, a peer export, or a support-bundle dump.
//
// Background: before H1 landed, GET /api/jobs returned source.password and
// destination.privateKey verbatim. Any browser tab that could reach
// http://localhost:7432 (or a compromised renderer) saw the raw FTP/SFTP
// credentials. The credentials also leaked into Pino logs via the response
// body serializer — separate redact paths in logger-config.ts handle that
// side; this module handles the API response itself.
//
// Since the FTP / SFTP location types were removed (field feedback 2026-12)
// `JobRepository` reads a stored FTP / SFTP location as
// `{ type: 'unsupported', adapter }` and no location it returns carries a
// credential. This stays as the second line: whatever a location object
// holds, a `password`, `privateKey` or `passphrase` key never leaves the API.
// Works from a defensive copy — callers may reuse the Job objects.
// ---------------------------------------------------------------------------

import type { Job, Location } from '@syncvault/core';

const CREDENTIAL_KEYS: readonly string[] = ['password', 'privateKey', 'passphrase'];

function redactLocation(loc: Location): Location {
  if (!CREDENTIAL_KEYS.some((key) => key in loc)) return loc;
  const clone: Record<string, unknown> = { ...loc };
  for (const key of CREDENTIAL_KEYS) delete clone[key];
  // Only keys were removed, none that `Location` declares: still a Location.
  return clone as unknown as Location;
}

/**
 * Return a defensive copy of `job` without credential fields in `source`
 * and `destination`. The original is never mutated.
 */
export function redactJobSecrets(job: Job): Job {
  return {
    ...job,
    source: redactLocation(job.source),
    destination: redactLocation(job.destination),
  };
}

export function redactJobListSecrets(jobs: readonly Job[]): Job[] {
  return jobs.map(redactJobSecrets);
}
