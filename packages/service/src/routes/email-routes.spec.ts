// ---------------------------------------------------------------------------
// SyncVault — Email Routes Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';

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
  });
});
