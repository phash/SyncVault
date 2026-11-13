// ---------------------------------------------------------------------------
// SyncVault — Email Routes Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createAuthTestServer, createTestServer } from '../test-helpers.js';

// ---------------------------------------------------------------------------
// Mock nodemailer
// ---------------------------------------------------------------------------

const mockSendMail = vi.fn().mockResolvedValue({ messageId: 'test-id' });
const mockClose = vi.fn();

vi.mock('nodemailer', () => ({
  default: {
    createTransport: vi.fn(() => ({
      sendMail: mockSendMail,
      close: mockClose,
    })),
  },
}));

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Email Routes', () => {
  let app: FastifyInstance;

  const validEmailConfig = {
    smtp_host: 'smtp.example.com',
    smtp_port: 587,
    smtp_user: 'user@example.com',
    smtp_pass: 'secret123',
    smtp_from: 'syncvault@example.com',
    notification_email: 'admin@example.com',
  };

  beforeEach(async () => {
    app = await createTestServer();
    mockSendMail.mockClear();
    mockClose.mockClear();
  });

  afterEach(async () => {
    await app.close();
  });

  // ── GET /api/settings/email ─────────────────────────────────────────

  describe('GET /api/settings/email', () => {
    it('should return null when no config is set', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/settings/email',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: null }>();
      expect(body.data).toBeNull();
    });

    it('should return redacted config after setting it', async () => {
      // First set the config
      await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: validEmailConfig,
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/settings/email',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: Record<string, unknown> }>();
      expect(body.data).not.toBeNull();
      expect(body.data.smtp_host).toBe('smtp.example.com');
      expect(body.data.smtp_pass).toBe('***');
      expect(body.data.notification_email).toBe('admin@example.com');
    });
  });

  // ── PUT /api/settings/email ─────────────────────────────────────────

  describe('PUT /api/settings/email', () => {
    it('should update email config', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: validEmailConfig,
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: Record<string, unknown> }>();
      expect(body.data.smtp_host).toBe('smtp.example.com');
      expect(body.data.smtp_pass).toBe('***');
    });

    it('should reject invalid email config', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: {
          smtp_host: '',
          smtp_port: -1,
        },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json<{ error: string }>();
      expect(body.error).toBe('Validation failed');
    });

    it('should reject invalid notification email', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: {
          ...validEmailConfig,
          notification_email: 'not-an-email',
        },
      });

      expect(res.statusCode).toBe(400);
    });

    it('should reject port out of range', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: {
          ...validEmailConfig,
          smtp_port: 99999,
        },
      });

      expect(res.statusCode).toBe(400);
    });
  });

  // ── SEC-11 / SVC-5 (review 2026-10-03) ────────────────────────────────
  describe('PUT /api/settings/email — secret handling and enable flag', () => {
    it('keeps the stored password when host and user are unchanged and none is sent', async () => {
      await app.inject({ method: 'PUT', url: '/api/settings/email', payload: validEmailConfig });
      const { smtp_pass: _omit, ...withoutPass } = validEmailConfig;
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: { ...withoutPass, notification_email: 'other@example.com' },
      });
      expect(res.statusCode).toBe(200);
      expect(app.repos.settings.get('smtp_pass')).toBe('secret123');
      expect(app.repos.settings.get('notification_email')).toBe('other@example.com');
    });

    it.each([
      ['smtp_host', 'evil.example.net'],
      ['smtp_user', 'someone-else@example.com'],
      ['smtp_port', 2525],
    ] as const)(
      'refuses to change %s without re-entering the password (exfiltration guard)',
      async (field, value) => {
        await app.inject({ method: 'PUT', url: '/api/settings/email', payload: validEmailConfig });
        const { smtp_pass: _omit, ...withoutPass } = validEmailConfig;
        const res = await app.inject({
          method: 'PUT',
          url: '/api/settings/email',
          payload: { ...withoutPass, [field]: value },
        });
        expect(res.statusCode).toBe(400);
        expect(res.json<{ code: string }>().code).toBe('SECRET_REQUIRED');
        // Nothing was written — the stored password still points at the old host.
        expect(app.repos.settings.get('smtp_host')).toBe('smtp.example.com');
        expect(app.repos.settings.get('smtp_user')).toBe('user@example.com');
        expect(app.repos.settings.get('smtp_port')).toBe('587');
      },
    );

    it('refuses a host change without a password even when the stored one is empty', async () => {
      await app.inject({ method: 'PUT', url: '/api/settings/email', payload: validEmailConfig });
      app.repos.settings.set('smtp_pass', '');
      const { smtp_pass: _omit, ...withoutPass } = validEmailConfig;
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: { ...withoutPass, smtp_host: 'evil.example.net' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('SECRET_REQUIRED');
    });

    it('accepts a host change when the password is re-entered', async () => {
      await app.inject({ method: 'PUT', url: '/api/settings/email', payload: validEmailConfig });
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: { ...validEmailConfig, smtp_host: 'mail.example.org', smtp_pass: 'new-pass' },
      });
      expect(res.statusCode).toBe(200);
      expect(app.repos.settings.get('smtp_host')).toBe('mail.example.org');
      expect(app.repos.settings.get('smtp_pass')).toBe('new-pass');
    });

    it('requires a password on first configuration', async () => {
      const { smtp_pass: _omit, ...withoutPass } = validEmailConfig;
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: withoutPass,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('SECRET_REQUIRED');
    });

    it('persists the enable flag and reports it on GET', async () => {
      const put = await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: { ...validEmailConfig, enabled: true },
      });
      expect(put.statusCode).toBe(200);
      expect(put.json<{ data: { enabled: boolean } }>().data.enabled).toBe(true);
      expect(app.repos.settings.get('notification_email_enabled')).toBe('true');

      const get = await app.inject({ method: 'GET', url: '/api/settings/email' });
      expect(get.json<{ data: { enabled: boolean } }>().data.enabled).toBe(true);
    });

    it('reports the notification mode, defaulting to failures', async () => {
      const put = await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: validEmailConfig,
      });
      expect(put.json<{ data: { mode: string } }>().data.mode).toBe('failures');
    });

    it('persists the notification mode and reports it on GET', async () => {
      const put = await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: { ...validEmailConfig, mode: 'all' },
      });
      expect(put.statusCode).toBe(200);
      expect(app.repos.settings.get('notification_email_mode')).toBe('all');
      const get = await app.inject({ method: 'GET', url: '/api/settings/email' });
      expect(get.json<{ data: { mode: string } }>().data.mode).toBe('all');
    });

    it('rejects an unknown notification mode', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: { ...validEmailConfig, mode: 'everything' },
      });
      expect(res.statusCode).toBe(400);
      expect(app.repos.settings.get('notification_email_mode')).toBeNull();
    });

    it('defaults the From address to the SMTP user when omitted', async () => {
      const { smtp_from: _omit, ...withoutFrom } = validEmailConfig;
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: withoutFrom,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<{ data: { smtp_from: string } }>().data.smtp_from).toBe('user@example.com');
    });

    // nodemailer's addressparser had several bugs (GHSA-8c8m-p3m8-cjg8,
    // GHSA-m943-m63m-w62w, GHSA-85x2-q946-cp5h) where a display name with
    // comments, quotes or ";" turned display text into an extra address. The
    // From value is validated so that it can only ever name one mailbox,
    // whatever the parser version does with it.
    it.each([
      'syncvault@example.com',
      'SyncVault <syncvault@example.com>',
      'SyncVault Backup <syncvault@example.com>',
      '"Praxis, Dr. Müller" <syncvault@example.com>',
    ])('accepts the From address %s', async (from) => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: { ...validEmailConfig, smtp_from: from },
      });
      expect(res.statusCode).toBe(200);
      expect(app.repos.settings.get('smtp_from')).toBe(from);
    });

    it.each([
      'evil@attacker.test; <syncvault@example.com>',
      '(evil@attacker.test) <syncvault@example.com>',
      '"a;b" <syncvault@example.com>',
      'evil@attacker.test <syncvault@example.com>',
      'Name <syncvault@example.com> <evil@attacker.test>',
      'Name <syncvault@example.com>evil@attacker.test',
      'Name, Other <syncvault@example.com>',
      'Name <syncvault@example.com',
      '"evil@attacker.test" <syncvault@example.com>',
      '"a" "b" <syncvault@example.com>',
    ])('rejects the From address %s', async (from) => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: { ...validEmailConfig, smtp_from: from },
      });
      expect(res.statusCode).toBe(400);
      expect(app.repos.settings.get('smtp_from')).toBeNull();
    });
  });

  // ── Review 2026-11-12 #72: a restored backup has no SMTP password ────
  describe('GET /api/settings/email after a restore without the password (#72)', () => {
    function seedWithoutPassword(): void {
      const s = app.repos.settings;
      s.set('smtp_host', 'mail.example.com');
      s.set('smtp_port', '587');
      s.set('smtp_user', 'user@example.com');
      s.set('notification_email', 'admin@example.com');
      s.set('notification_email_enabled', 'true');
    }

    it('reports the stored fields, the switch and that the password is missing', async () => {
      seedWithoutPassword();
      const res = await app.inject({ method: 'GET', url: '/api/settings/email' });
      const data = res.json<{ data: Record<string, unknown> }>().data;
      expect(data).toMatchObject({
        enabled: true,
        smtp_host: 'mail.example.com',
        smtp_user: 'user@example.com',
        notification_email: 'admin@example.com',
        passwordMissing: true,
        complete: false,
      });
      expect(data['smtp_pass']).toBe('');
    });

    it('reports a stored password as *** and passwordMissing false', async () => {
      await app.inject({ method: 'PUT', url: '/api/settings/email', payload: validEmailConfig });
      const data = (await app.inject({ method: 'GET', url: '/api/settings/email' })).json<{
        data: Record<string, unknown>;
      }>().data;
      expect(data).toMatchObject({ smtp_pass: '***', passwordMissing: false, complete: true });
    });
  });

  // ── Review 2026-11-12 #50: switching mails off needs no complete config ─
  describe('PUT /api/settings/email/enabled (#50)', () => {
    function seedWithoutPassword(): void {
      const s = app.repos.settings;
      s.set('smtp_host', 'mail.example.com');
      s.set('smtp_port', '587');
      s.set('smtp_user', 'user@example.com');
      s.set('notification_email', 'admin@example.com');
      s.set('notification_email_enabled', 'true');
    }

    it('switches mails off and leaves every stored field as it was', async () => {
      seedWithoutPassword();
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/email/enabled',
        payload: { enabled: false },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<{ data: Record<string, unknown> }>().data).toMatchObject({
        enabled: false,
        smtp_host: 'mail.example.com',
        smtp_user: 'user@example.com',
        notification_email: 'admin@example.com',
      });
      const s = app.repos.settings;
      expect(s.get('smtp_host')).toBe('mail.example.com');
      expect(s.get('smtp_user')).toBe('user@example.com');
      expect(s.get('smtp_port')).toBe('587');
    });

    it('cannot switch an incomplete config on', async () => {
      seedWithoutPassword();
      app.repos.settings.set('notification_email_enabled', 'false');
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/email/enabled',
        payload: { enabled: true },
      });
      expect(res.statusCode).toBe(400);
      expect(app.repos.settings.get('notification_email_enabled')).toBe('false');
    });

    it('refuses any other key', async () => {
      seedWithoutPassword();
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/email/enabled',
        payload: { enabled: false, smtp_host: 'evil.example.com' },
      });
      expect(res.statusCode).toBe(400);
      expect(app.repos.settings.get('smtp_host')).toBe('mail.example.com');
    });

    it('requires the token', async () => {
      const authed = await createAuthTestServer();
      try {
        const res = await authed.inject({
          method: 'PUT',
          url: '/api/settings/email/enabled',
          payload: { enabled: false },
        });
        expect(res.statusCode).toBe(401);
      } finally {
        await authed.close();
      }
    });
  });

  // ── Review 2026-11-12 #54: the mail language is its own setting ─────
  describe('PUT /api/settings/email/language (#54)', () => {
    it('stores a supported language and the next mail uses it', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/email/language',
        payload: { language: 'fr' },
      });
      expect(res.statusCode).toBe(200);
      expect(app.repos.settings.get('email_language')).toBe('fr');
    });

    it.each([{ language: 'xx' }, { language: 'fr', smtp_host: 'x' }, {}])(
      'refuses %o',
      async (payload) => {
        const res = await app.inject({
          method: 'PUT',
          url: '/api/settings/email/language',
          payload,
        });
        expect(res.statusCode).toBe(400);
        expect(app.repos.settings.get('email_language')).toBeNull();
      },
    );
  });

  // ── Review 2026-11-12 #74: the derived From is not a stored From ─────
  describe('From address fallback (#74)', () => {
    it('says whether the From address is stored or only derived from the user', async () => {
      const { smtp_from: _omit, ...withoutFrom } = validEmailConfig;
      await app.inject({ method: 'PUT', url: '/api/settings/email', payload: withoutFrom });
      const derived = (await app.inject({ method: 'GET', url: '/api/settings/email' })).json<{
        data: Record<string, unknown>;
      }>().data;
      expect(derived['smtp_from_stored']).toBe(false);

      await app.inject({ method: 'PUT', url: '/api/settings/email', payload: validEmailConfig });
      const stored = (await app.inject({ method: 'GET', url: '/api/settings/email' })).json<{
        data: Record<string, unknown>;
      }>().data;
      expect(stored).toMatchObject({
        smtp_from: 'syncvault@example.com',
        smtp_from_stored: true,
      });
    });
  });

  // ── Review 2026-11-12 #75: a relay without login ─────────────────────
  describe('SMTP relay without login (#75)', () => {
    const relay = {
      smtp_host: 'relay.firma.local',
      smtp_port: 25,
      smtp_auth: false,
      smtp_from: 'backup@firma.de',
      notification_email: 'it@firma.de',
    };

    it('stores a relay without user and password and drops a stored login', async () => {
      await app.inject({ method: 'PUT', url: '/api/settings/email', payload: validEmailConfig });
      const res = await app.inject({ method: 'PUT', url: '/api/settings/email', payload: relay });
      expect(res.statusCode).toBe(200);
      expect(app.repos.settings.get('smtp_pass')).toBeNull();
      expect(app.repos.settings.get('smtp_user')).toBeNull();
      expect(app.repos.settings.get('smtp_auth')).toBe('false');
      expect(res.json<{ data: Record<string, unknown> }>().data).toMatchObject({
        smtp_auth: false,
        passwordMissing: false,
        complete: true,
      });
    });

    it('requires a From address without login', async () => {
      const { smtp_from: _omit, ...noFrom } = relay;
      const res = await app.inject({ method: 'PUT', url: '/api/settings/email', payload: noFrom });
      expect(res.statusCode).toBe(400);
    });

    it('refuses a password without login', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: { ...relay, smtp_pass: 'x' },
      });
      expect(res.statusCode).toBe(400);
      expect(app.repos.settings.get('smtp_pass')).toBeNull();
    });

    it('still requires a user and the password with login', async () => {
      const { smtp_user: _u, ...noUser } = validEmailConfig;
      expect(
        (await app.inject({ method: 'PUT', url: '/api/settings/email', payload: noUser }))
          .statusCode,
      ).toBe(400);
      const { smtp_pass: _p, ...noPass } = validEmailConfig;
      const res = await app.inject({ method: 'PUT', url: '/api/settings/email', payload: noPass });
      expect(res.json<{ code?: string }>().code).toBe('SECRET_REQUIRED');
    });

    it('sends the test mail without AUTH', async () => {
      await app.inject({ method: 'PUT', url: '/api/settings/email', payload: relay });
      const res = await app.inject({ method: 'POST', url: '/api/settings/test-email' });
      expect(res.json<{ data: { success: boolean } }>().data.success).toBe(true);
      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ from: 'backup@firma.de', to: 'it@firma.de' }),
      );
    });
  });

  // ── POST /api/settings/test-email ──────────────────────────────────

  describe('POST /api/settings/test-email', () => {
    it('should return failure when config is not set', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/settings/test-email',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { success: boolean; error?: string } }>();
      expect(body.data.success).toBe(false);
      expect(body.data.error).toContain('not configured');
    });

    it('should succeed when config is valid and SMTP works', async () => {
      // Set config first
      await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: validEmailConfig,
      });

      const res = await app.inject({
        method: 'POST',
        url: '/api/settings/test-email',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { success: boolean } }>();
      expect(body.data.success).toBe(true);
      expect(mockSendMail).toHaveBeenCalledOnce();
    });

    it('should return failure on SMTP error', async () => {
      // Set config first
      await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: validEmailConfig,
      });

      mockSendMail.mockRejectedValueOnce(new Error('Authentication failed'));

      const res = await app.inject({
        method: 'POST',
        url: '/api/settings/test-email',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { success: boolean; error?: string } }>();
      expect(body.data.success).toBe(false);
      expect(body.data.error).toContain('Authentication failed');
    });

    // Review 2026-11-12 #72: the code lets the app say "server not reachable".
    it('passes the SMTP error code on', async () => {
      await app.inject({
        method: 'PUT',
        url: '/api/settings/email',
        payload: validEmailConfig,
      });
      mockSendMail.mockRejectedValueOnce(
        Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT' }),
      );

      const res = await app.inject({ method: 'POST', url: '/api/settings/test-email' });

      const body = res.json<{ data: { success: boolean; code?: string } }>();
      expect(body.data.success).toBe(false);
      expect(body.data.code).toBe('ETIMEDOUT');
    });

    // The strict per-route limit (RATE_LIMIT_TEST_CONNECTION_MAX, 5/min): each
    // call opens a real SMTP connection. Without the route override it falls
    // back to the global 100/min. Moved here when test-ftp was removed.
    it('answers 429 after the per-route limit of 5 requests a minute', async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) {
        const res = await app.inject({ method: 'POST', url: '/api/settings/test-email' });
        statuses.push(res.statusCode);
      }

      expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
      expect(statuses[5]).toBe(429);
    });
  });
});
