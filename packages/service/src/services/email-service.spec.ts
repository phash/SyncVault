// ---------------------------------------------------------------------------
// SyncVault — EmailService Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';
import { EmailService } from './email-service.js';
import type { EmailConfig } from './email-service.js';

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

describe('EmailService', () => {
  let app: FastifyInstance;
  let emailService: EmailService;

  const testConfig: EmailConfig = {
    smtp_host: 'smtp.example.com',
    smtp_port: 587,
    smtp_user: 'user@example.com',
    smtp_pass: 'secret123',
    smtp_from: 'syncvault@example.com',
    notification_email: 'admin@example.com',
    smtp_secure: false,
  };

  beforeEach(async () => {
    app = await createTestServer();
    emailService = new EmailService(app.repos.settings);
    mockSendMail.mockClear();
    mockClose.mockClear();
  });

  afterEach(async () => {
    await app.close();
  });

  // ── getConfig ──────────────────────────────────────────────────────

  describe('getConfig', () => {
    it('should return null when no config is set', () => {
      expect(emailService.getConfig()).toBeNull();
    });

    it('should return config after setting all fields', () => {
      emailService.updateConfig(testConfig);
      const config = emailService.getConfig();
      expect(config).not.toBeNull();
      expect(config?.smtp_host).toBe('smtp.example.com');
      expect(config?.smtp_port).toBe(587);
      expect(config?.smtp_user).toBe('user@example.com');
      expect(config?.smtp_pass).toBe('secret123');
      expect(config?.smtp_from).toBe('syncvault@example.com');
      expect(config?.notification_email).toBe('admin@example.com');
    });

    it('should return null when smtp_port is not a valid number', () => {
      emailService.updateConfig(testConfig);
      app.repos.settings.set('smtp_port', 'not-a-number');
      expect(emailService.getConfig()).toBeNull();
    });
  });

  // ── getConfigRedacted ──────────────────────────────────────────────

  describe('getConfigRedacted', () => {
    it('should return null when no config is set', () => {
      expect(emailService.getConfigRedacted()).toBeNull();
    });

    it('should mask the password', () => {
      emailService.updateConfig(testConfig);
      const redacted = emailService.getConfigRedacted();
      expect(redacted).not.toBeNull();
      expect(redacted?.smtp_pass).toBe('***');
      expect(redacted?.smtp_host).toBe('smtp.example.com');
    });
  });

  // ── updateConfig ──────────────────────────────────────────────────

  describe('updateConfig', () => {
    it('should persist individual fields', () => {
      emailService.updateConfig({ smtp_host: 'mail.test.com' });
      expect(app.repos.settings.get('smtp_host')).toBe('mail.test.com');
    });

    it('should persist smtp_secure as string', () => {
      emailService.updateConfig({ smtp_secure: true });
      expect(app.repos.settings.get('smtp_secure')).toBe('true');
    });
  });

  // ── SEC-12 (review 2026-10-03): no cleartext SMTP AUTH ──────────────
  // Without `requireTLS`, nodemailer on 587 upgrades only if the server
  // offers STARTTLS — a stripped EHLO response (or a hostile relay) and the
  // password goes over the wire in the clear.
  describe('transport security (SEC-12)', () => {
    async function transportOptions(): Promise<Record<string, unknown>> {
      const nodemailer = (await import('nodemailer')).default;
      const calls = vi.mocked(nodemailer.createTransport).mock.calls;
      return calls[calls.length - 1]?.[0] as Record<string, unknown>;
    }

    it('requires STARTTLS on port 587', async () => {
      emailService.updateConfig({ ...testConfig, smtp_secure: undefined });
      app.repos.settings.delete('smtp_secure');
      await emailService.sendTestEmail();
      const opts = await transportOptions();
      expect(opts['secure']).toBe(false);
      expect(opts['requireTLS']).toBe(true);
    });

    it('uses implicit TLS on 465 when smtp_secure was never set', async () => {
      emailService.updateConfig({ ...testConfig, smtp_port: 465, smtp_secure: undefined });
      app.repos.settings.delete('smtp_secure');
      await emailService.sendTestEmail();
      const opts = await transportOptions();
      expect(opts['secure']).toBe(true);
    });

    it('still requires TLS when smtp_secure is explicitly false', async () => {
      emailService.updateConfig({ ...testConfig, smtp_secure: false });
      await emailService.sendTestEmail();
      expect((await transportOptions())['requireTLS']).toBe(true);
    });

    // Review 2026-11-12 #72: without explicit timeouts a filtered port kept
    // "Test-E-Mail senden" on "sending" for two minutes.
    it('bounds every SMTP phase with a short timeout', async () => {
      emailService.updateConfig(testConfig);
      await emailService.sendTestEmail();
      const opts = await transportOptions();
      expect(opts).toMatchObject({
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        dnsTimeout: 5_000,
        socketTimeout: 30_000,
        requireTLS: true,
        tls: { rejectUnauthorized: true },
      });
    });
  });

  // Review 2026-11-12 #75: an internal relay that takes mail without login.
  describe('relay without login (#75)', () => {
    async function lastTransportOptions(): Promise<Record<string, unknown>> {
      const nodemailer = (await import('nodemailer')).default;
      const calls = vi.mocked(nodemailer.createTransport).mock.calls;
      return calls[calls.length - 1]?.[0] as Record<string, unknown>;
    }

    it('builds a config without user and password and sends without AUTH, TLS still required', async () => {
      const s = app.repos.settings;
      s.set('smtp_host', 'relay.firma.local');
      s.set('smtp_port', '25');
      s.set('smtp_auth', 'false');
      s.set('smtp_from', 'backup@firma.de');
      s.set('notification_email', 'it@firma.de');
      expect(emailService.getConfig()).toMatchObject({
        smtp_auth: false,
        smtp_from: 'backup@firma.de',
      });
      await emailService.sendTestEmail();
      const opts = await lastTransportOptions();
      expect(opts).not.toHaveProperty('auth');
      expect(opts['requireTLS']).toBe(true);
      expect(opts['tls']).toEqual({ rejectUnauthorized: true });
    });

    it('needs a stored From address without login', () => {
      const s = app.repos.settings;
      s.set('smtp_host', 'relay.firma.local');
      s.set('smtp_port', '25');
      s.set('smtp_auth', 'false');
      s.set('smtp_user', 'someone@firma.de');
      s.set('notification_email', 'it@firma.de');
      expect(emailService.getConfig()).toBeNull();
    });

    it('still needs the password with login', () => {
      emailService.updateConfig({ ...testConfig });
      app.repos.settings.delete('smtp_pass');
      expect(emailService.getConfig()).toBeNull();
    });
  });

  describe('enable flag', () => {
    it('is off by default and follows setEnabled', () => {
      expect(emailService.isEnabled()).toBe(false);
      emailService.setEnabled(true);
      expect(emailService.isEnabled()).toBe(true);
      expect(app.repos.settings.get('notification_email_enabled')).toBe('true');
    });
  });

  // ── sendTestEmail ──────────────────────────────────────────────────

  describe('sendTestEmail', () => {
    it('should throw when config is not set', async () => {
      await expect(emailService.sendTestEmail()).rejects.toThrow('Email not configured');
    });

    it('should send test email when config is valid', async () => {
      emailService.updateConfig(testConfig);
      await emailService.sendTestEmail();
      expect(mockSendMail).toHaveBeenCalledOnce();
      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          from: 'syncvault@example.com',
          to: 'admin@example.com',
          subject: '[SyncVault] Test Email',
        }),
      );
      expect(mockClose).toHaveBeenCalledOnce();
    });

    it('should throw EmailError on SMTP failure', async () => {
      emailService.updateConfig(testConfig);
      mockSendMail.mockRejectedValueOnce(new Error('SMTP connection refused'));
      await expect(emailService.sendTestEmail()).rejects.toThrow('SMTP connection refused');
    });

    it('keeps the SMTP error code so the UI can name an unreachable server', async () => {
      emailService.updateConfig(testConfig);
      mockSendMail.mockRejectedValueOnce(
        Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT' }),
      );
      await expect(emailService.sendTestEmail()).rejects.toMatchObject({
        smtpCode: 'ETIMEDOUT',
      });
    });
  });

  // ── sendJobCompleted ──────────────────────────────────────────────

  describe('sendJobCompleted', () => {
    it('should throw when config is not set', async () => {
      await expect(
        emailService.sendJobCompleted({
          jobId: 'job-1',
          jobName: 'Test Job',
          runId: 'run-1',
          status: 'success',
          filesScanned: 100,
          filesCopied: 50,
          filesDeleted: 0,
          filesSkipped: 50,
          duration: '5m 30s',
        }),
      ).rejects.toThrow('Email not configured');
    });

    it('should send job completed email', async () => {
      emailService.updateConfig(testConfig);
      await emailService.sendJobCompleted({
        jobId: 'job-1',
        jobName: 'Test Job',
        runId: 'run-1',
        status: 'success',
        filesScanned: 100,
        filesCopied: 50,
        filesDeleted: 0,
        filesSkipped: 50,
        duration: '5m 30s',
      });

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          subject: '[SyncVault] Job Completed: Test Job',
        }),
      );
      const call = mockSendMail.mock.calls[0] as [{ html: string }];
      expect(call[0].html).toContain('Test Job');
      expect(call[0].html).toContain('job-1');
      expect(call[0].html).toContain('completed successfully');
      expect(call[0].html).not.toContain('<th>Reason</th>');
    });

    // Review 2026-11-12 #15: a Warning run was mailed as "completed
    // successfully", green, and without the reason.
    it('mails a Warning run as finished with warnings, with the escaped reason', async () => {
      emailService.updateConfig(testConfig);
      await emailService.sendJobCompleted({
        jobId: 'job-1',
        jobName: 'Test Job',
        runId: 'run-1',
        status: 'warning',
        reason: 'a <b> & c',
        filesScanned: 100,
        filesCopied: 50,
        filesDeleted: 0,
        filesSkipped: 50,
        duration: '5m 30s',
      });

      const mail = mockSendMail.mock.calls[0]?.[0] as { subject: string; html: string };
      expect(mail.subject).toBe('[SyncVault] Job finished with warnings: Test Job');
      expect(mail.html).not.toContain('successfully');
      expect(mail.html).toContain('class="status-warning"');
      expect(mail.html).not.toContain('class="status-success"');
      expect(mail.html).toContain('a &lt;b&gt; &amp; c');
    });
  });

  // ── sendJobFailed ──────────────────────────────────────────────────

  describe('sendJobFailed', () => {
    it('should throw when config is not set', async () => {
      await expect(
        emailService.sendJobFailed({
          jobId: 'job-1',
          jobName: 'Test Job',
          runId: 'run-1',
          error: 'Disk full',
          timestamp: new Date().toISOString(),
        }),
      ).rejects.toThrow('Email not configured');
    });

    it('should send job failed email', async () => {
      emailService.updateConfig(testConfig);
      await emailService.sendJobFailed({
        jobId: 'job-1',
        jobName: 'Test Job',
        runId: 'run-1',
        error: 'Disk full',
        timestamp: '2026-01-15T10:30:00Z',
      });

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          subject: '[SyncVault] Job Failed: Test Job',
        }),
      );
      const call = mockSendMail.mock.calls[0] as [{ html: string }];
      expect(call[0].html).toContain('Disk full');
    });

    it('should close transport even on failure', async () => {
      emailService.updateConfig(testConfig);
      mockSendMail.mockRejectedValueOnce(new Error('Connection timeout'));

      await expect(
        emailService.sendJobFailed({
          jobId: 'job-1',
          jobName: 'Test Job',
          runId: 'run-1',
          error: 'Disk full',
          timestamp: '2026-01-15T10:30:00Z',
        }),
      ).rejects.toThrow('Connection timeout');

      expect(mockClose).toHaveBeenCalledOnce();
    });
  });
});
