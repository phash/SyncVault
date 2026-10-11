// ---------------------------------------------------------------------------
// SyncVault — settings key classification + legacy email migration (SVC-5)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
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
