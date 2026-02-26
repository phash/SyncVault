import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { createDatabase } from '../database.js';
import { SettingsRepository } from './settings-repository.js';

describe('SettingsRepository', () => {
  let db: Database.Database;
  let repo: SettingsRepository;

  beforeEach(() => {
    db = createDatabase(':memory:');
    repo = new SettingsRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  describe('get', () => {
    it('should return null for non-existent key', () => {
      expect(repo.get('nonexistent')).toBeNull();
    });

    it('should return the value for an existing key', () => {
      repo.set('theme', 'dark');
      expect(repo.get('theme')).toBe('dark');
    });
  });

  describe('set', () => {
    it('should insert a new key-value pair', () => {
      repo.set('language', 'en');
      expect(repo.get('language')).toBe('en');
    });

    it('should update an existing key (upsert)', () => {
      repo.set('language', 'en');
      repo.set('language', 'fr');
      expect(repo.get('language')).toBe('fr');
    });

    it('should handle special characters in values', () => {
      const value = '{"complex": true, "nested": {"key": "val"}}';
      repo.set('config', value);
      expect(repo.get('config')).toBe(value);
    });

    it('should handle empty string values', () => {
      repo.set('empty', '');
      // SQLite NOT NULL constraint won't allow empty string via our schema?
      // Actually, '' is still a non-null value, so it should work
      expect(repo.get('empty')).toBe('');
    });
  });

  describe('getAll', () => {
    it('should return empty object when no settings exist', () => {
      expect(repo.getAll()).toEqual({});
    });

    it('should return all settings as key-value pairs', () => {
      repo.set('key1', 'value1');
      repo.set('key2', 'value2');
      repo.set('key3', 'value3');

      const all = repo.getAll();
      expect(all).toEqual({
        key1: 'value1',
        key2: 'value2',
        key3: 'value3',
      });
    });
  });

  describe('delete', () => {
    it('should delete the setting', () => {
      repo.set('key1', 'value1');
      repo.delete('key1');
      expect(repo.get('key1')).toBeNull();
    });

    it('should not throw when deleting non-existent key', () => {
      expect(() => repo.delete('nonexistent')).not.toThrow();
    });

    it('should not affect other settings', () => {
      repo.set('key1', 'value1');
      repo.set('key2', 'value2');
      repo.delete('key1');

      expect(repo.get('key1')).toBeNull();
      expect(repo.get('key2')).toBe('value2');
    });
  });
});
