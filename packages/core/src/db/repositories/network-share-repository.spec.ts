// ---------------------------------------------------------------------------
// SyncVault — NetworkShareRepository Tests (WP10)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import { createDatabase } from '../database.js';
import {
  NetworkShareRepository,
  NetworkShareConflictError,
  InvalidShareRootError,
} from './network-share-repository.js';

describe('NetworkShareRepository', () => {
  let db: BetterSqlite3.Database;
  let repo: NetworkShareRepository;

  beforeEach(() => {
    db = createDatabase(':memory:');
    repo = new NetworkShareRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  it('creates a share and lists it without its secret', () => {
    const share = repo.create({
      uncRoot: '\\\\NAS\\Backup',
      username: 'NAS\\backup',
      secretBlob: 'BLOB',
    });
    expect(share).toMatchObject({
      uncRoot: '\\\\NAS\\Backup',
      username: 'NAS\\backup',
      hasPassword: true,
    });
    expect(share.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(repo.findAll()).toEqual([share]);
    expect(JSON.stringify(repo.findAll())).not.toContain('BLOB');
    expect(repo.getSecretBlob(share.id)).toBe('BLOB');
  });

  it('stores the root without a trailing separator and keeps the display case', () => {
    const share = repo.create({ uncRoot: '\\\\Nas\\Fotos\\' });
    expect(share).toMatchObject({ uncRoot: '\\\\Nas\\Fotos', username: null, hasPassword: false });
  });

  it('refuses a second registration of one share in any case', () => {
    repo.create({ uncRoot: '\\\\nas\\backup' });
    expect(() => repo.create({ uncRoot: '\\\\NAS\\BACKUP\\' })).toThrow(NetworkShareConflictError);
  });

  it.each(['\\\\nas\\backup\\sub', '\\\\nas\\C$', '\\\\?\\UNC\\nas\\x', 'M:\\backup'])(
    'refuses %s as a share root',
    (root) => {
      expect(() => repo.create({ uncRoot: root })).toThrow(InvalidShareRootError);
    },
  );

  it('finds a share by root (case-insensitive) and by a path below it', () => {
    const share = repo.create({ uncRoot: '\\\\nas\\backup' });
    expect(repo.findByRoot('\\\\NAS\\Backup')?.id).toBe(share.id);
    expect(repo.findShareFor('\\\\nas\\BACKUP\\praxis\\2026')?.id).toBe(share.id);
    expect(repo.findShareFor('\\\\nas\\other\\x')).toBeUndefined();
    expect(repo.findShareFor('D:\\praxis')).toBeUndefined();
  });

  it('updates the user name and the secret separately', () => {
    const share = repo.create({ uncRoot: '\\\\nas\\backup', username: 'a', secretBlob: 'B1' });
    // Omitted fields stay.
    expect(repo.update(share.id, { username: 'b' })).toMatchObject({
      username: 'b',
      hasPassword: true,
    });
    expect(repo.getSecretBlob(share.id)).toBe('B1');
    expect(repo.update(share.id, { secretBlob: 'B2' })?.hasPassword).toBe(true);
    expect(repo.getSecretBlob(share.id)).toBe('B2');
    // null clears.
    expect(repo.update(share.id, { secretBlob: null, username: null })).toMatchObject({
      username: null,
      hasPassword: false,
    });
    expect(repo.getSecretBlob(share.id)).toBeNull();
  });

  it('answers null for an unknown id and deletes a share', () => {
    expect(repo.update('nope', { username: 'x' })).toBeNull();
    expect(repo.findById('nope')).toBeNull();
    const share = repo.create({ uncRoot: '\\\\nas\\backup' });
    expect(repo.delete(share.id)).toBe(true);
    expect(repo.delete(share.id)).toBe(false);
    expect(repo.findAll()).toEqual([]);
  });

  // Review A4 / D3+: the account whose DPAPI scope protected the blob.
  it('stores the scope with the blob; a new blob without one makes it unknown', () => {
    const share = repo.create({
      uncRoot: '\\\\nas\\backup',
      username: 'u',
      secretBlob: 'B1',
      secretScope: 'S-1-5-18',
    });
    expect(share.secretScope).toBe('S-1-5-18');
    expect(repo.update(share.id, { username: 'v' })?.secretScope).toBe('S-1-5-18');
    expect(
      repo.update(share.id, { secretBlob: 'B2', secretScope: 'S-1-5-80-1-2-3-4-5' })?.secretScope,
    ).toBe('S-1-5-80-1-2-3-4-5');
    expect(repo.update(share.id, { secretBlob: 'B3' })?.secretScope).toBeNull();
    expect(repo.create({ uncRoot: '\\\\nas\\x' }).secretScope).toBeNull();
  });
});
