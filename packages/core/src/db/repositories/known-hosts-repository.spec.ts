// ---------------------------------------------------------------------------
// SyncVault — KnownHostsRepository Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import { createDatabase } from '../database.js';
import { KnownHostsRepository } from './known-hosts-repository.js';

describe('KnownHostsRepository', () => {
  let db: BetterSqlite3.Database;
  let repo: KnownHostsRepository;

  beforeEach(() => {
    db = createDatabase(':memory:');
    repo = new KnownHostsRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  // ── find ────────────────────────────────────────────────────────────────

  describe('find()', () => {
    it('returns null for an unknown host', () => {
      expect(repo.find('sftp.example.com', 22)).toBeNull();
    });

    it('returns null for a different port on a known host', () => {
      repo.approve('sftp.example.com', 22, 'aabbcc', 'ssh-rsa');
      expect(repo.find('sftp.example.com', 2222)).toBeNull();
    });

    it('returns the KnownHost after approval', () => {
      repo.approve('sftp.example.com', 22, 'aabbcc', 'ssh-rsa');
      const result = repo.find('sftp.example.com', 22);
      expect(result).not.toBeNull();
      expect(result?.host).toBe('sftp.example.com');
      expect(result?.port).toBe(22);
      expect(result?.fingerprint).toBe('aabbcc');
      expect(result?.keyType).toBe('ssh-rsa');
      expect(typeof result?.approvedAt).toBe('number');
      expect(typeof result?.id).toBe('number');
    });
  });

  // ── approve ─────────────────────────────────────────────────────────────

  describe('approve()', () => {
    it('stores a new entry', () => {
      repo.approve('sftp.example.com', 22, 'fingerprint1', 'ssh-ed25519');
      const host = repo.find('sftp.example.com', 22);
      expect(host).not.toBeNull();
      expect(host?.fingerprint).toBe('fingerprint1');
      expect(host?.keyType).toBe('ssh-ed25519');
    });

    it('updates the fingerprint when called again for the same host:port', () => {
      repo.approve('sftp.example.com', 22, 'fingerprint1', 'ssh-rsa');
      repo.approve('sftp.example.com', 22, 'fingerprint2', 'ssh-ed25519');

      const host = repo.find('sftp.example.com', 22);
      expect(host?.fingerprint).toBe('fingerprint2');
      expect(host?.keyType).toBe('ssh-ed25519');

      // Must not have created a duplicate row
      const count = db
        .prepare(
          "SELECT COUNT(*) AS c FROM known_hosts WHERE host = 'sftp.example.com' AND port = 22",
        )
        .get() as { c: number };
      expect(count.c).toBe(1);
    });

    it('stores different host:port pairs independently', () => {
      repo.approve('host-a.example.com', 22, 'fp-a', 'ssh-rsa');
      repo.approve('host-b.example.com', 22, 'fp-b', 'ssh-ed25519');

      expect(repo.find('host-a.example.com', 22)?.fingerprint).toBe('fp-a');
      expect(repo.find('host-b.example.com', 22)?.fingerprint).toBe('fp-b');
    });

    it('records a recent approvedAt timestamp', () => {
      const before = Date.now();
      repo.approve('sftp.example.com', 22, 'fp', 'ssh-rsa');
      const after = Date.now();

      const host = repo.find('sftp.example.com', 22);
      expect(host?.approvedAt).toBeGreaterThanOrEqual(before);
      expect(host?.approvedAt).toBeLessThanOrEqual(after);
    });
  });

  // ── remove ──────────────────────────────────────────────────────────────

  describe('remove()', () => {
    it('deletes an existing entry', () => {
      repo.approve('sftp.example.com', 22, 'fp', 'ssh-rsa');
      repo.remove('sftp.example.com', 22);
      expect(repo.find('sftp.example.com', 22)).toBeNull();
    });

    it('is a no-op when the entry does not exist', () => {
      // Must not throw
      expect(() => repo.remove('nonexistent.example.com', 22)).not.toThrow();
    });

    it('only removes the matching host:port', () => {
      repo.approve('a.example.com', 22, 'fp-a', 'ssh-rsa');
      repo.approve('b.example.com', 22, 'fp-b', 'ssh-rsa');
      repo.remove('a.example.com', 22);

      expect(repo.find('a.example.com', 22)).toBeNull();
      expect(repo.find('b.example.com', 22)).not.toBeNull();
    });
  });

  // ── findAll ─────────────────────────────────────────────────────────────

  describe('findAll()', () => {
    it('returns an empty array when no hosts are stored', () => {
      expect(repo.findAll()).toEqual([]);
    });

    it('returns all approved hosts sorted by host name', () => {
      repo.approve('z.example.com', 22, 'fp-z', 'ssh-rsa');
      repo.approve('a.example.com', 22, 'fp-a', 'ssh-rsa');
      repo.approve('m.example.com', 22, 'fp-m', 'ssh-rsa');

      const hosts = repo.findAll();
      expect(hosts).toHaveLength(3);
      expect(hosts[0]?.host).toBe('a.example.com');
      expect(hosts[1]?.host).toBe('m.example.com');
      expect(hosts[2]?.host).toBe('z.example.com');
    });

    it('reflects removals', () => {
      repo.approve('a.example.com', 22, 'fp-a', 'ssh-rsa');
      repo.approve('b.example.com', 22, 'fp-b', 'ssh-rsa');
      repo.remove('a.example.com', 22);

      const hosts = repo.findAll();
      expect(hosts).toHaveLength(1);
      expect(hosts[0]?.host).toBe('b.example.com');
    });
  });
});
