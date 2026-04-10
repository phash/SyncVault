// ---------------------------------------------------------------------------
// SyncVault — KnownHostsRepository
// Stores approved SFTP host key fingerprints (TOFU — Trust On First Use).
// SEC-H1 fix: ensures the client never silently accepts unknown host keys.
// ---------------------------------------------------------------------------

import type Database from 'better-sqlite3';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface KnownHost {
  id: number;
  host: string;
  port: number;
  fingerprint: string;
  keyType: string;
  approvedAt: number;
}

// ---------------------------------------------------------------------------
// Internal DB row shape
// ---------------------------------------------------------------------------

interface KnownHostRow {
  id: number;
  host: string;
  port: number;
  fingerprint: string;
  key_type: string;
  approved_at: number;
}

function rowToKnownHost(row: KnownHostRow): KnownHost {
  return {
    id: row.id,
    host: row.host,
    port: row.port,
    fingerprint: row.fingerprint,
    keyType: row.key_type,
    approvedAt: row.approved_at,
  };
}

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------

export class KnownHostsRepository {
  constructor(private readonly db: Database.Database) {}

  /**
   * Look up a previously approved host key.
   * Returns null if the host has never been approved.
   */
  find(host: string, port: number): KnownHost | null {
    const row = this.db
      .prepare('SELECT * FROM known_hosts WHERE host = ? AND port = ?')
      .get(host, port) as KnownHostRow | undefined;
    return row ? rowToKnownHost(row) : null;
  }

  /**
   * Approve (or update) a host key fingerprint.
   * If the host:port already exists the fingerprint and timestamp are updated.
   */
  approve(host: string, port: number, fingerprint: string, keyType: string): void {
    this.db
      .prepare(
        `INSERT INTO known_hosts (host, port, fingerprint, key_type, approved_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(host, port) DO UPDATE SET
           fingerprint = excluded.fingerprint,
           key_type    = excluded.key_type,
           approved_at = excluded.approved_at`,
      )
      .run(host, port, fingerprint, keyType, Date.now());
  }

  /**
   * Remove a previously approved host. After removal the next connection
   * attempt will emit a host-key-unknown event.
   */
  remove(host: string, port: number): void {
    this.db.prepare('DELETE FROM known_hosts WHERE host = ? AND port = ?').run(host, port);
  }

  /**
   * Return all approved hosts, sorted alphabetically by host name.
   */
  findAll(): KnownHost[] {
    const rows = this.db
      .prepare('SELECT * FROM known_hosts ORDER BY host ASC, port ASC')
      .all() as KnownHostRow[];
    return rows.map(rowToKnownHost);
  }
}
