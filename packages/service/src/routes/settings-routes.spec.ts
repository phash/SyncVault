// ---------------------------------------------------------------------------
// SyncVault — Settings Routes Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';

describe('Settings Routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  // ── SEC-11 / SVC-5 (review 2026-10-03) ────────────────────────────────
  // The generic PUT used to accept every key that is not itself a secret —
  // including the ones that decide WHERE a stored secret is sent. Point
  // `smtp_host` (or `ai_custom_url`) at your own server, hit "test", and the
  // stored password arrives there. Every email/SMTP key, in either spelling,
  // and the AI routing keys now belong to their dedicated routes only.
  describe('generic PUT refuses routing and email keys (SEC-11 / SVC-5)', () => {
    it.each([
      'smtp_host',
      'smtp_port',
      'smtp_user',
      'smtp_secure',
      'smtp_from',
      'smtp_pass',
      'notification_email',
      'notification_email_enabled',
      'smtpHost',
      'smtpPort',
      'smtpUser',
      'smtpPassword',
      'enableEmail',
      'emailRecipient',
      'ai_custom_url',
      'ai_backend',
      'file_path_allowed_roots',
      'auth_token',
    ])('rejects %s with 400 and stores nothing', async (key) => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: { language: 'en', [key]: 'attacker.example' },
      });
      expect(res.statusCode).toBe(400);
      expect(app.repos.settings.get(key)).not.toBe('attacker.example');
      // All-or-nothing: the harmless key in the same body was not written.
      expect(app.repos.settings.get('language')).not.toBe('en');
    });

    it('still accepts ordinary UI preferences', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: { language: 'en', theme: 'dark', enableToast: 'true' },
      });
      expect(res.statusCode).toBe(200);
      expect(app.repos.settings.get('theme')).toBe('dark');
    });

    it('redacts a legacy camelCase smtpPassword that is still stored', async () => {
      app.repos.settings.set('smtpPassword', 'hunter2');
      const res = await app.inject({ method: 'GET', url: '/api/settings' });
      const body = res.json<{ data: Record<string, string> }>();
      expect(body.data['smtpPassword']).toBe('***');
      expect(JSON.stringify(body)).not.toContain('hunter2');
    });
  });

  // ── GET /api/settings ──────────────────────────────────────────────

  describe('GET /api/settings', () => {
    it('should return settings', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/settings',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: Record<string, string> }>();
      expect(body.data).toBeDefined();
      expect(typeof body.data).toBe('object');
    });
  });

  // ── PUT /api/settings ──────────────────────────────────────────────

  describe('PUT /api/settings', () => {
    it('should update settings', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: {
          theme: 'dark',
          language: 'en',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { theme: string; language: string } }>();
      expect(body.data.theme).toBe('dark');
      expect(body.data.language).toBe('en');
    });

    it('should persist settings across requests', async () => {
      await app.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: { theme: 'dark' },
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/settings',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { theme: string } }>();
      expect(body.data.theme).toBe('dark');
    });

    it('should reject auth_token updates', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: {
          auth_token: 'new-token-value',
        },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json<{ error: string }>();
      expect(body.error).toContain('auth_token');
    });

    it('should reject file_path_allowed_roots via the generic endpoint (must use dedicated route)', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: {
          file_path_allowed_roots: JSON.stringify(['C:\\Users\\test']),
        },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json<{ error: string }>();
      expect(body.error).toContain('file_path_allowed_roots');
    });

    it('should reject ai_anthropic_key via the generic endpoint (must use dedicated route)', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: {
          ai_anthropic_key: 'sk-ant-secret',
        },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json<{ error: string }>();
      expect(body.error).toContain('ai_anthropic_key');
    });

    // H2 (audit v0.4.2): the previous hand-maintained forbidden list omitted
    // smtp_pass and ai_mistral_key. These tests are the regression guards
    // against re-introducing the bypass.
    it('should reject smtp_pass via the generic endpoint (must use PUT /settings/email)', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: { smtp_pass: 'secret-smtp-password' },
      });
      expect(res.statusCode).toBe(400);
      const body = res.json<{ error: string }>();
      expect(body.error).toContain('smtp_pass');
    });

    it('should reject ai_mistral_key via the generic endpoint (must use PATCH /ai/settings)', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: { ai_mistral_key: 'mistral-api-key' },
      });
      expect(res.statusCode).toBe(400);
      const body = res.json<{ error: string }>();
      expect(body.error).toContain('ai_mistral_key');
    });

    it('should reject every SENSITIVE_KEYS member via the generic endpoint', async () => {
      // Guards against a new sensitive key being added to SENSITIVE_KEYS
      // without someone also remembering to block it in the forbidden list.
      // Since we now derive forbidden from SENSITIVE, this test is a
      // tautology-breaker that will catch a refactor mistake.
      const sensitiveKeys = [
        'auth_token',
        'smtp_pass',
        'ai_anthropic_key',
        'ai_openai_key',
        'ai_mistral_key',
        'ai_gemini_key',
        'ai_custom_key',
        // The AI Bot licence. It was the one credential-shaped settings value
        // outside the set: `GET /api/settings` returned it verbatim, and the
        // generic PUT could write it around `POST /api/ai/license`, which is
        // the endpoint that actually validates the checksum. Exactly the shape
        // of the H2 finding that `smtp_pass` and `ai_mistral_key` slipped
        // through.
        'ai_license_key',
      ];
      for (const key of sensitiveKeys) {
        const res = await app.inject({
          method: 'PUT',
          url: '/api/settings',
          payload: { [key]: 'value' },
        });
        expect(res.statusCode, `expected 400 for ${key}`).toBe(400);
      }
    });

    it('should not hand the AI licence key back in clear from GET /settings', async () => {
      app.repos.settings.set('ai_license_key', 'ABCDE-FGHIJ-KLMNO-PQRST');
      const res = await app.inject({ method: 'GET', url: '/api/settings' });
      expect(res.statusCode).toBe(200);
      const body: { data: Record<string, string> } = res.json();
      expect(body.data['ai_license_key']).toBe('***');
    });

    it('should allow regular keys via the generic endpoint', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: {
          notify_on_error: 'true',
          log_level: 'info',
        },
      });

      expect(res.statusCode).toBe(200);
    });
  });

  // ── POST /api/settings/test-ftp ────────────────────────────────────

  describe('POST /api/settings/test-ftp', () => {
    it('should return validation error for invalid payload', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/settings/test-ftp',
        payload: {
          host: '',
        },
      });

      expect(res.statusCode).toBe(400);
    });

    // Review 2026-11-12 #40: basic-ftp below 6.2.4 throws an UNCAUGHT
    // exception for a CR/LF in the password, which ends the whole process.
    // Refused before any connection is opened, and the server stays up.
    it.each([
      ['password', { password: 'a\r\nb' }],
      ['username', { username: 'u\nUSER root' }],
      ['host', { host: 'h\r.example' }],
    ])('refuses a CR/LF in the %s with 400 and stays alive', async (_field, override) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/settings/test-ftp',
        payload: {
          host: '127.0.0.1',
          port: 19999,
          username: 'test',
          password: 'test',
          secure: false,
          ...override,
        },
      });
      expect(res.statusCode).toBe(400);
      const health = await app.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(200);
    });

    it('should report connection failure for unreachable host', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/settings/test-ftp',
        payload: {
          host: '127.0.0.1',
          port: 19999, // Port that is very unlikely to be listening
          username: 'test',
          password: 'test',
          secure: false,
        },
      });

      expect(res.statusCode).toBe(422);
      const body = res.json<{ data: { success: boolean; error?: string; code?: string } }>();
      expect(body.data.success).toBe(false);
      // SVC-24: a fixed message plus the errno code — the adapter's own
      // message names host:port and, for some servers, echoes their banner.
      expect(body.data.error).toBe('Connection failed');
      expect(body.data.code).toBeTruthy();
      expect(JSON.stringify(body)).not.toContain('127.0.0.1');
      expect(JSON.stringify(body)).not.toContain('19999');
    }, 30000); // Allow time for FTP connection attempt

    it('should return 429 after exceeding the per-route limit of 5 requests/min', async () => {
      const testApp = await createTestServer();
      const payload = {
        host: '127.0.0.1',
        port: 19999,
        username: 'test',
        password: 'test',
        secure: false,
      };

      let lastStatus = 0;
      for (let i = 0; i < 6; i++) {
        const res = await testApp.inject({
          method: 'POST',
          url: '/api/settings/test-ftp',
          payload,
        });
        lastStatus = res.statusCode;
      }

      await testApp.close();

      expect(lastStatus).toBe(429);
    }, 60000);
  });
});
