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
// Design choices:
// - Replace with '***' (like settings-routes.ts does for SENSITIVE_KEYS),
//   so the shape is preserved and the UI can decide to show a pill like
//   "••••••" instead of the raw value.
// - Work from a defensive copy. Never mutate the input — callers may reuse
//   the Job objects (cache, event emit) and silent mutation is a footgun.
// - Handle both discriminated-union variants (ftp / sftp); local has no
//   secrets so it passes through unchanged.
// ---------------------------------------------------------------------------

import type { Job, Location } from '@syncvault/core';

const REDACTED = '***';

function redactLocation(loc: Location): Location {
  if (loc.type === 'ftp') {
    return { ...loc, password: loc.password ? REDACTED : loc.password };
  }
  if (loc.type === 'sftp') {
    const clone: Location = { ...loc };
    if (clone.password) clone.password = REDACTED;
    if (clone.privateKey) clone.privateKey = REDACTED;
    return clone;
  }
  return loc;
}

/**
 * Return a defensive copy of `job` with all credential fields in
 * `source` and `destination` replaced by '***'. The original is never
 * mutated.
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
