// ---------------------------------------------------------------------------
// SyncVault — NetworkShareRepository (WP10)
// Registered network shares: `\\server\share`, an optional user name and the
// password as a DPAPI blob (protected by the service layer, opaque here).
//
// The blob leaves this repository only through `getSecretBlob` — every list
// and lookup answers `hasPassword` instead, so a route that serialises a
// share can never leak it by accident.
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { SyncVaultError } from '../../models/errors.js';
import { findShareFor, parseUncRoot } from '../../models/unc-path.js';

export interface NetworkShare {
  id: string;
  /** `\\server\share` as registered (display form, no trailing separator). */
  uncRoot: string;
  /** `DOMAIN\user`, `user@domain` or `user`; null = the engine's own identity. */
  username: string | null;
  hasPassword: boolean;
  /**
   * Review A4 / D3+: the account (SID) whose DPAPI scope protected the
   * password — only that account can read it. Null: unknown (a row written
   * before schema 19) or no password. Not a secret.
   */
  secretScope: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface NewNetworkShare {
  uncRoot: string;
  username?: string | null;
  secretBlob?: string | null;
  secretScope?: string | null;
}

export interface NetworkShareUpdate {
  /** Omitted: keep; null: clear. */
  username?: string | null;
  /** Omitted: keep; null: clear. A new blob without a scope makes the scope unknown. */
  secretBlob?: string | null;
  secretScope?: string | null;
}

/** The share is registered already (same server and share, any case). */
export class NetworkShareConflictError extends SyncVaultError {
  constructor(uncRoot: string) {
    super(`Network share already registered: ${uncRoot}`, 'NETWORK_SHARE_EXISTS', { uncRoot });
    this.name = 'NetworkShareConflictError';
  }
}

/** Not a plain `\\server\share` root (see `unc-path.ts`). */
export class InvalidShareRootError extends SyncVaultError {
  constructor(
    uncRoot: string,
    readonly reason: string,
  ) {
    super(`Not a network share root (${reason}): ${uncRoot}`, 'NETWORK_SHARE_INVALID', {
      uncRoot,
      reason,
    });
    this.name = 'InvalidShareRootError';
  }
}

interface NetworkShareRow {
  id: string;
  unc_root: string;
  unc_key: string;
  username: string | null;
  secret_blob: string | null;
  secret_scope: string | null;
  created_at: number;
  updated_at: number;
}

function rowToShare(row: NetworkShareRow): NetworkShare {
  return {
    id: row.id,
    uncRoot: row.unc_root,
    username: row.username,
    hasPassword: row.secret_blob !== null,
    secretScope: row.secret_blob === null ? null : row.secret_scope,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class NetworkShareRepository {
  constructor(private readonly db: Database.Database) {}

  findAll(): NetworkShare[] {
    const rows = this.db
      .prepare('SELECT * FROM network_shares ORDER BY unc_key ASC')
      .all() as NetworkShareRow[];
    return rows.map(rowToShare);
  }

  findById(id: string): NetworkShare | null {
    const row = this.db.prepare('SELECT * FROM network_shares WHERE id = ?').get(id) as
      NetworkShareRow | undefined;
    return row ? rowToShare(row) : null;
  }

  /** The share registered for `uncRoot` (server and share compared case-insensitively). */
  findByRoot(uncRoot: string): NetworkShare | null {
    const parsed = parseUncRoot(uncRoot);
    if (!parsed.ok) return null;
    const row = this.db
      .prepare('SELECT * FROM network_shares WHERE unc_key = ?')
      .get(parsed.value.key) as NetworkShareRow | undefined;
    return row ? rowToShare(row) : null;
  }

  /** The registered share a path lies under — what a run connects before it starts (10b). */
  findShareFor(p: string): NetworkShare | undefined {
    return findShareFor(p, this.findAll());
  }

  /** @throws InvalidShareRootError, NetworkShareConflictError */
  create(data: NewNetworkShare): NetworkShare {
    const parsed = parseUncRoot(data.uncRoot);
    if (!parsed.ok) throw new InvalidShareRootError(data.uncRoot, parsed.reason);
    const { root, key } = parsed.value;
    const now = Date.now();
    const id = randomUUID();
    try {
      this.db
        .prepare(
          `INSERT INTO network_shares (id, unc_root, unc_key, username, secret_blob, secret_scope, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          root,
          key,
          data.username ?? null,
          data.secretBlob ?? null,
          data.secretBlob === undefined || data.secretBlob === null
            ? null
            : (data.secretScope ?? null),
          now,
          now,
        );
    } catch (err) {
      if (err instanceof Error && /UNIQUE/.test(err.message)) {
        throw new NetworkShareConflictError(root);
      }
      throw err;
    }
    const created = this.findById(id);
    if (created === null) throw new Error(`Network share ${id} vanished after insert`);
    return created;
  }

  /** Null when no share has `id`. */
  update(id: string, changes: NetworkShareUpdate): NetworkShare | null {
    const current = this.db.prepare('SELECT * FROM network_shares WHERE id = ?').get(id) as
      NetworkShareRow | undefined;
    if (current === undefined) return null;
    const username = changes.username === undefined ? current.username : changes.username;
    const secretBlob = changes.secretBlob === undefined ? current.secret_blob : changes.secretBlob;
    // The scope belongs to the blob: kept with it, replaced (or unknown) with a new one.
    const secretScope =
      changes.secretBlob === undefined
        ? (changes.secretScope ?? current.secret_scope)
        : secretBlob === null
          ? null
          : (changes.secretScope ?? null);
    this.db
      .prepare(
        'UPDATE network_shares SET username = ?, secret_blob = ?, secret_scope = ?, updated_at = ? WHERE id = ?',
      )
      .run(username, secretBlob, secretScope, Date.now(), id);
    return this.findById(id);
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM network_shares WHERE id = ?').run(id).changes > 0;
  }

  /** The DPAPI blob of a share's password — for the connect step only, never a response. */
  getSecretBlob(id: string): string | null {
    const row = this.db.prepare('SELECT secret_blob FROM network_shares WHERE id = ?').get(id) as
      { secret_blob: string | null } | undefined;
    return row?.secret_blob ?? null;
  }
}
