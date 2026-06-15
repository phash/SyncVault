// ---------------------------------------------------------------------------
// SyncVault — SFTP host-key errors + fingerprint helper (SEC-H1)
// ---------------------------------------------------------------------------
// START-01 (v0.5.x): these were defined in sftp-adapter.ts and re-exported by
// the adapters barrel + the core barrel. Because they are VALUE exports (not
// type-only), every importer of the barrel forced `sftp-adapter.js` to
// evaluate eagerly, dragging `import 'ssh2'` (~52 ms) onto cold-start even for
// users who only ever do local sync. Moving them into this dependency-free
// module (only node:crypto + the core error base) lets the barrel re-export
// them without pulling ssh2 — the SFTP adapter itself is still loaded lazily
// via `createAdapter('sftp')`'s dynamic import. sftp-adapter.ts re-exports
// these for backwards compatibility with existing import sites.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { SyncVaultError } from '../models/errors.js';

/**
 * Format a raw SSH host key buffer as an OpenSSH SHA256 fingerprint.
 *
 * Output format matches `ssh-keygen -lf` / `ssh-keyscan | ssh-keygen -lf -`:
 *
 *   SHA256:<base64-without-padding>
 *
 * e.g. `SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s`
 *
 * This lets users verify fingerprints out-of-band with standard SSH tools
 * and paste the result directly into the known-hosts approval endpoint.
 */
export function formatSshFingerprint(rawKey: Buffer): string {
  const b64 = createHash('sha256').update(rawKey).digest('base64');
  return 'SHA256:' + b64.replace(/=+$/, '');
}

/**
 * Thrown when the server's host key has not been approved yet.
 * The `fingerprint` field contains the OpenSSH-format SHA256 fingerprint
 * (`SHA256:<base64-nopad>`) of the raw key data. The caller should prompt
 * the user to verify it out-of-band (e.g. via ssh-keyscan) and approve
 * it via POST /api/known-hosts, then retry the connection.
 */
export class HostKeyUnknownError extends SyncVaultError {
  constructor(
    public readonly host: string,
    public readonly port: number,
    public readonly fingerprint: string,
  ) {
    super(
      `Unknown SSH host key for ${host}:${port} (fingerprint ${fingerprint}). The host must be approved before the first connection.`,
      'HOST_KEY_UNKNOWN',
      { host, port, fingerprint },
    );
    this.name = 'HostKeyUnknownError';
  }
}

/**
 * Thrown when the server presents a host key whose fingerprint differs from
 * the previously approved one — a potential MITM attack.
 */
export class HostKeyChangedError extends SyncVaultError {
  constructor(
    public readonly host: string,
    public readonly port: number,
    public readonly expectedFingerprint: string,
    public readonly actualFingerprint: string,
  ) {
    super(
      `SSH host key for ${host}:${port} has changed. Expected ${expectedFingerprint}, got ${actualFingerprint}. Possible MITM attack.`,
      'HOST_KEY_CHANGED',
      { host, port, expectedFingerprint, actualFingerprint },
    );
    this.name = 'HostKeyChangedError';
  }
}
