// ---------------------------------------------------------------------------
// SyncVault — settings key classification + legacy email migration (SVC-5)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { ConfigBackupService, RESTORE_RESET_SETTINGS, createConsoleLogger } from '@syncvault/core';
import { createServer } from './server.js';
import { createTestServer } from './test-helpers.js';
import {
  SENSITIVE_KEYS,
  isForbiddenForGenericPut,
  migrateLegacyEmailSettings,
} from './settings-keys.js';

describe('settings key classification', () => {
  it('derives the generic-PUT refusal from SENSITIVE_KEYS (single source of truth)', () => {
    for (const key of SENSITIVE_KEYS) {
      expect(isForbiddenForGenericPut(key)).toBe(true);
    }
  });

  it('leaves ordinary preferences writable', () => {
    for (const key of ['language', 'theme', 'autostart', 'enableToast']) {
      expect(isForbiddenForGenericPut(key)).toBe(false);
    }
  });

  it('routes the work folder for archives through its own endpoint (0.10.4 §C.1)', () => {
    expect(isForbiddenForGenericPut('backup_staging_dir')).toBe(true);
  });
});

// Review 2026-11-12 #45: a config restore made the snapshot's master token
// and paired-client hashes live again. Core cannot import SENSITIVE_KEYS, so
// its own list is pinned here against it.
describe('config restore and the service credentials (#45)', () => {
  it('core resets every auth key the service treats as sensitive', () => {
    const authKeys = [...SENSITIVE_KEYS].filter((k) => k.startsWith('auth_')).sort();
    expect([...RESTORE_RESET_SETTINGS].sort()).toEqual(authKeys);
  });

  it('after a restore the old token is refused and the service has a new one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'svault-restore-auth-'));
    const dbPath = join(dir, 'syncvault.db');
    const logger = createConsoleLogger('test-restore-auth');
    try {
      let app = await createServer({ dbPath, logger: false });
      await app.ready();
      const oldToken = app.repos.settings.get('auth_token');
      expect(oldToken).toBeTruthy();
      // An unscrubbed snapshot, like the pre-update one the app takes.
      const backup = await new ConfigBackupService(app.db, logger).createBackup({
        destDir: join(dir, 'backups'),
        reason: 'pre-update',
        appVersion: '0.0.0',
      });
      await app.close();

      await ConfigBackupService.restoreBackup({ source: backup.backupDir, dbPath, logger });

      app = await createServer({ dbPath, logger: false });
      await app.ready();
      try {
        const newToken = app.repos.settings.get('auth_token');
        expect(newToken).toBeTruthy();
        expect(newToken).not.toBe(oldToken);
        const old = await app.inject({
          method: 'GET',
          url: '/api/jobs',
          headers: { authorization: `Bearer ${String(oldToken)}` },
        });
        expect(old.statusCode).toBe(401);
        const fresh = await app.inject({
          method: 'GET',
          url: '/api/jobs',
          headers: { authorization: `Bearer ${String(newToken)}` },
        });
        expect(fresh.statusCode).toBe(200);
      } finally {
        await app.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The settings page used to save SMTP config as camelCase keys through the
// generic PUT; the EmailService has only ever read `smtp_*`. Whatever a user
// typed there must not be lost, and the plaintext camelCase password must not
// stay behind in the settings table.
describe('migrateLegacyEmailSettings (SVC-5)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  it('moves every camelCase value to its canonical key and deletes the old rows', () => {
    const s = app.repos.settings;
    s.set('smtpHost', 'smtp.example.com');
    s.set('smtpPort', '587');
    s.set('smtpUser', 'me@example.com');
    s.set('smtpPassword', 'hunter2');
    s.set('emailRecipient', 'admin@example.com');
    s.set('enableEmail', 'true');

    migrateLegacyEmailSettings(s);

    expect(s.get('smtp_host')).toBe('smtp.example.com');
    expect(s.get('smtp_port')).toBe('587');
    expect(s.get('smtp_user')).toBe('me@example.com');
    expect(s.get('smtp_pass')).toBe('hunter2');
    expect(s.get('notification_email')).toBe('admin@example.com');
    expect(s.get('notification_email_enabled')).toBe('true');
    for (const legacy of [
      'smtpHost',
      'smtpPort',
      'smtpUser',
      'smtpPassword',
      'emailRecipient',
      'enableEmail',
    ]) {
      expect(s.get(legacy)).toBeNull();
    }
  });

  it('never overwrites a canonical value that is already configured', () => {
    const s = app.repos.settings;
    s.set('smtp_host', 'canonical.example.com');
    s.set('smtpHost', 'legacy.example.com');
    migrateLegacyEmailSettings(s);
    expect(s.get('smtp_host')).toBe('canonical.example.com');
    expect(s.get('smtpHost')).toBeNull();
  });

  it('drops empty legacy values instead of writing empty canonical keys', () => {
    const s = app.repos.settings;
    s.set('smtpPassword', '');
    migrateLegacyEmailSettings(s);
    expect(s.get('smtp_pass')).toBeNull();
    expect(s.get('smtpPassword')).toBeNull();
  });

  it('runs at server start', async () => {
    // A file DB is the only way to have rows in place before createServer.
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { createServer } = await import('./server.js');
    const dir = mkdtempSync(path.join(tmpdir(), 'sv-email-mig-'));
    const dbPath = path.join(dir, 'syncvault.db');
    const first = await createServer({ dbPath, logger: false, enableAuth: false });
    first.repos.settings.set('ai_keys_migrated', 'true');
    first.repos.settings.set('smtpPassword', 'hunter2');
    await first.close();

    const second = await createServer({ dbPath, logger: false, enableAuth: false });
    try {
      expect(second.repos.settings.get('smtpPassword')).toBeNull();
      expect(second.repos.settings.get('smtp_pass')).toBe('hunter2');
    } finally {
      await second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
