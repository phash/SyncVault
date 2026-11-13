// ---------------------------------------------------------------------------
// SyncVault — EmailService Tests
// ---------------------------------------------------------------------------

import tls from 'node:tls';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';
import { EmailService } from './email-service.js';
import type { EmailConfig } from './email-service.js';
import os from 'node:os';

const HOST = os.hostname();
/** A fixed finish time; the mail shows it in the service's local time. */
const FINISHED_AT = Date.UTC(2026, 10, 13, 1, 3, 12);
const ISO_UTC = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
function localTime(lng: string): string {
  return new Intl.DateTimeFormat(lng, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  }).format(FINISHED_AT);
}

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

  // Review 2026-11-12 #51: an internal Exchange or relay with a certificate
  // from the company CA failed — Windows trusts that CA, Node's own list
  // does not. The system store is trusted too; verification stays on.
  describe('certificates from the system store (#51)', () => {
    async function lastTls(): Promise<{ rejectUnauthorized?: boolean; ca?: string[] }> {
      const nodemailer = (await import('nodemailer')).default;
      const calls = vi.mocked(nodemailer.createTransport).mock.calls;
      const opts = calls[calls.length - 1]?.[0] as {
        tls?: { rejectUnauthorized?: boolean; ca?: string[] };
      };
      return opts.tls ?? {};
    }

    it('trusts the bundled and the system certificates, still verifying', async () => {
      const spy = vi
        .spyOn(tls, 'getCACertificates')
        .mockImplementation((kind) => (kind === 'system' ? ['COMPANY-CA'] : ['BUNDLED-CA']));
      try {
        emailService.updateConfig(testConfig);
        await emailService.sendTestEmail();
        const opts = await lastTls();
        expect(opts.rejectUnauthorized).toBe(true);
        expect(opts.ca).toEqual(expect.arrayContaining(['COMPANY-CA', 'BUNDLED-CA']));
      } finally {
        spy.mockRestore();
      }
    });

    it('falls back to the bundled certificates when the system store cannot be read', async () => {
      const spy = vi.spyOn(tls, 'getCACertificates').mockImplementation((kind) => {
        if (kind === 'system') throw new Error('store locked');
        return ['BUNDLED-CA'];
      });
      try {
        emailService.updateConfig(testConfig);
        await emailService.sendTestEmail();
        const opts = await lastTls();
        expect(opts.rejectUnauthorized).toBe(true);
        expect(opts.ca).toEqual(['BUNDLED-CA']);
      } finally {
        spy.mockRestore();
      }
    });

    it('names a certificate the server presented that is not trusted', async () => {
      emailService.updateConfig(testConfig);
      mockSendMail.mockRejectedValueOnce(
        Object.assign(new Error('self-signed certificate in certificate chain'), {
          code: 'ESOCKET',
          originalCode: 'SELF_SIGNED_CERT_IN_CHAIN',
        }),
      );
      await expect(emailService.sendTestEmail()).rejects.toMatchObject({ smtpCode: 'TLS_CERT' });
    });

    it('names a server that does not offer the encrypted connection', async () => {
      emailService.updateConfig(testConfig);
      mockSendMail.mockRejectedValueOnce(
        Object.assign(
          new Error('Error upgrading connection with STARTTLS: 454 TLS not available'),
          {
            code: 'ETLS',
          },
        ),
      );
      await expect(emailService.sendTestEmail()).rejects.toMatchObject({
        smtpCode: 'TLS_UNAVAILABLE',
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
      // #51: `ca` (bundled + system store) sits beside it; verification stays on.
      expect(opts['tls']).toMatchObject({ rejectUnauthorized: true });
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
          subject: `[SyncVault] Test-E-Mail von ${HOST}`,
        }),
      );
      expect(mockClose).toHaveBeenCalledOnce();
    });

    // Review 2026-11-12 #63: the test mail follows the UI language and shows local time.
    it('writes the test mail in the UI language, with a local time', async () => {
      emailService.updateConfig(testConfig);
      app.repos.settings.set('language', 'en');
      await emailService.sendTestEmail();
      const mail = mockSendMail.mock.calls[0]?.[0] as { subject: string; html: string };
      expect(mail.subject).toBe(`[SyncVault] Test email from ${HOST}`);
      expect(mail.html).not.toMatch(ISO_UTC);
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

  const completed = {
    jobId: 'job-1',
    jobName: 'Test Job',
    runId: 'run-1',
    status: 'success',
    filesScanned: 100,
    filesCopied: 50,
    filesDeleted: 0,
    filesSkipped: 50,
    durationMs: 330_000,
    finishedAt: FINISHED_AT,
  } as const;

  describe('sendJobCompleted', () => {
    it('should throw when config is not set', async () => {
      await expect(emailService.sendJobCompleted({ ...completed })).rejects.toThrow(
        'Email not configured',
      );
    });

    it('should send job completed email — German by default', async () => {
      emailService.updateConfig(testConfig);
      await emailService.sendJobCompleted({ ...completed });

      const mail = mockSendMail.mock.calls[0]?.[0] as { subject: string; html: string };
      expect(mail.subject).toBe(`[SyncVault] ${HOST}: Job „Test Job“ abgeschlossen`);
      expect(mail.html).toContain('Test Job');
      expect(mail.html).toContain('job-1');
      expect(mail.html).toContain('erfolgreich abgeschlossen');
      expect(mail.html).toContain('5 min 30 s');
      expect(mail.html).toContain(`<td>${HOST}</td>`);
      expect(mail.html).toContain(localTime('de'));
      expect(mail.html).not.toContain('<th>Grund</th>');
    });

    it('writes English when the UI language is English', async () => {
      emailService.updateConfig(testConfig);
      app.repos.settings.set('language', 'en');
      await emailService.sendJobCompleted({ ...completed });
      const mail = mockSendMail.mock.calls[0]?.[0] as { subject: string; html: string };
      expect(mail.subject).toBe(`[SyncVault] ${HOST}: Job "Test Job" completed`);
      expect(mail.html).toContain('completed successfully');
      expect(mail.html).toContain(localTime('en'));
    });

    // Review 2026-11-12 #54 (owner decision): in service mode the UI
    // language is per user; the mails have their own, service-wide setting.
    it('writes the mail language when one is stored, whatever the UI language', async () => {
      emailService.updateConfig(testConfig);
      app.repos.settings.set('language', 'de');
      app.repos.settings.set('email_language', 'en');
      await emailService.sendJobCompleted({ ...completed });
      const mail = mockSendMail.mock.calls[0]?.[0] as { subject: string };
      expect(mail.subject).toBe(`[SyncVault] ${HOST}: Job "Test Job" completed`);
    });

    // Review 2026-11-12 #63: a Sicherung is not a "sync job", and its
    // statistics have no deleted counter — no "Gelöscht: 0" row.
    it('calls a workflow a Sicherung and leaves out an unknown deleted count', async () => {
      emailService.updateConfig(testConfig);
      await emailService.sendJobCompleted({
        ...completed,
        kind: 'workflow',
        jobName: 'Tägliche Sicherung',
        filesDeleted: undefined,
      });
      const mail = mockSendMail.mock.calls[0]?.[0] as { subject: string; html: string };
      expect(mail.subject).toBe(
        `[SyncVault] ${HOST}: Sicherung „Tägliche Sicherung“ abgeschlossen`,
      );
      expect(mail.html).toContain('Die Sicherung');
      expect(mail.html).not.toContain('Gelöscht');
      expect(mail.html).not.toMatch(/sync job/i);
    });

    // Review 2026-11-12 #15: a Warning run was mailed as "completed
    // successfully", green, and without the reason.
    it('mails a Warning run as finished with warnings, with the escaped reason', async () => {
      emailService.updateConfig(testConfig);
      await emailService.sendJobCompleted({ ...completed, status: 'warning', reason: 'a <b> & c' });

      const mail = mockSendMail.mock.calls[0]?.[0] as { subject: string; html: string };
      expect(mail.subject).toBe(`[SyncVault] ${HOST}: Job „Test Job“ mit Warnungen beendet`);
      expect(mail.html).not.toContain('erfolgreich');
      expect(mail.html).toContain('class="status-warning"');
      expect(mail.html).not.toContain('class="status-success"');
      expect(mail.html).toContain('<th>Grund</th>');
      expect(mail.html).toContain('a &lt;b&gt; &amp; c');
    });

    // Review 2026-11-12 #130: "Geprüft" read as "verified"; the files were
    // only listed. And 48213 without grouping is hard to read.
    it('labels the scanned count as found and groups the digits', async () => {
      emailService.updateConfig(testConfig);
      await emailService.sendJobCompleted({ ...completed, filesScanned: 48213 });
      const de = mockSendMail.mock.calls[0]?.[0] as { html: string };
      expect(de.html).toContain('<th>Gefunden</th>');
      expect(de.html).not.toContain('Geprüft');
      expect(de.html).toContain('48.213');

      app.repos.settings.set('language', 'en');
      await emailService.sendJobCompleted({ ...completed, filesScanned: 48213 });
      const en = mockSendMail.mock.calls[1]?.[0] as { html: string };
      expect(en.html).toContain('<th>Found</th>');
      expect(en.html).toContain('48,213');
    });

    it('calls a workflow that is not a Sicherung a Workflow', async () => {
      emailService.updateConfig(testConfig);
      await emailService.sendJobCompleted({
        ...completed,
        kind: 'pipeline',
        jobName: 'Scans verschieben',
        filesDeleted: undefined,
      });
      const mail = mockSendMail.mock.calls[0]?.[0] as { subject: string; html: string };
      expect(mail.subject).toBe(`[SyncVault] ${HOST}: Workflow „Scans verschieben“ abgeschlossen`);
      expect(mail.html).toContain('Der Workflow');
      expect(mail.html).not.toContain('Die Sicherung');
    });

    it('escapes the job name and the host name', async () => {
      emailService.updateConfig(testConfig);
      await emailService.sendJobCompleted({ ...completed, jobName: '<i>x</i>', host: 'pc<1>' });
      const mail = mockSendMail.mock.calls[0]?.[0] as { html: string };
      expect(mail.html).toContain('&lt;i&gt;x&lt;/i&gt;');
      expect(mail.html).toContain('pc&lt;1&gt;');
      expect(mail.html).not.toContain('<i>x</i>');
    });
  });

  // ── sendJobFailed ──────────────────────────────────────────────────

  const failed = {
    jobId: 'job-1',
    jobName: 'Test Job',
    runId: 'run-1',
    error: 'Disk full',
    finishedAt: FINISHED_AT,
  } as const;

  describe('sendJobFailed', () => {
    it('should throw when config is not set', async () => {
      await expect(emailService.sendJobFailed({ ...failed })).rejects.toThrow(
        'Email not configured',
      );
    });

    it('should send job failed email with host, local time and no ISO timestamp', async () => {
      emailService.updateConfig(testConfig);
      app.repos.settings.set('language', 'de');
      await emailService.sendJobFailed({ ...failed });

      const mail = mockSendMail.mock.calls[0]?.[0] as { subject: string; html: string };
      expect(mail.subject).toBe(`[SyncVault] ${HOST}: Job „Test Job“ fehlgeschlagen`);
      expect(mail.subject).toContain('fehlgeschlagen');
      expect(mail.html).toContain('Disk full');
      expect(mail.html).toContain(`<td>${HOST}</td>`);
      expect(mail.html).toContain(localTime('de'));
      expect(mail.html).not.toMatch(ISO_UTC);
    });

    it('names a failed Sicherung and points to the run history', async () => {
      emailService.updateConfig(testConfig);
      await emailService.sendJobFailed({ ...failed, kind: 'workflow', jobName: 'Fotos' });
      const mail = mockSendMail.mock.calls[0]?.[0] as { subject: string; html: string };
      expect(mail.subject).toBe(`[SyncVault] ${HOST}: Sicherung „Fotos“ fehlgeschlagen`);
      expect(mail.html).toContain('Verlauf');
    });

    // Review 2026-11-12 #39: the run row's code is told in the mail's
    // language; the English diagnostic stays as a small second line.
    it('tells a coded error in the mail language, the English text below', async () => {
      emailService.updateConfig(testConfig);
      await emailService.sendJobFailed({
        ...failed,
        error: 'Destination is not reachable: M:\\ (root-unreachable)',
        errorCode: 'RUN_DESTINATION_UNREACHABLE',
      });
      const mail = mockSendMail.mock.calls[0]?.[0] as { html: string };
      const cell = /<th>Fehler<\/th><td>([^]*?)<\/td>/.exec(mail.html)?.[1] ?? '';
      expect(cell.startsWith('Das Ziel ist nicht erreichbar.')).toBe(true);
      expect(cell).toContain(
        '<span class="ids">Destination is not reachable: M:\\ (root-unreachable)</span>',
      );
    });

    it('keeps the raw, escaped message for a code it does not know', async () => {
      emailService.updateConfig(testConfig);
      await emailService.sendJobFailed({ ...failed, error: 'odd <x>', errorCode: 'NEW_CODE' });
      const mail = mockSendMail.mock.calls[0]?.[0] as { html: string };
      expect(mail.html).toContain('<th>Fehler</th><td>odd &lt;x&gt;</td>');
    });

    it('tells a Warning reason code in English when English is chosen', async () => {
      emailService.updateConfig(testConfig);
      app.repos.settings.set('language', 'en');
      await emailService.sendJobCompleted({
        ...completed,
        status: 'warning',
        reason: '2 file(s) had errors',
        reasonCode: 'RUN_FILE_ERRORS',
      });
      const mail = mockSendMail.mock.calls[0]?.[0] as { html: string };
      expect(mail.html).toContain('Some files could not be copied.');
      expect(mail.html).toContain('<span class="ids">2 file(s) had errors</span>');
    });

    it('falls back to German for an unknown language', async () => {
      emailService.updateConfig(testConfig);
      app.repos.settings.set('language', 'xx');
      await emailService.sendJobFailed({ ...failed });
      const mail = mockSendMail.mock.calls[0]?.[0] as { subject: string };
      expect(mail.subject).toContain('fehlgeschlagen');
    });

    it.each(['it', 'fr', 'es'])('writes %s when chosen', async (lng) => {
      emailService.updateConfig(testConfig);
      app.repos.settings.set('language', lng);
      await emailService.sendJobFailed({ ...failed });
      const mail = mockSendMail.mock.calls[0]?.[0] as { subject: string; html: string };
      expect(mail.subject).not.toContain('fehlgeschlagen');
      expect(mail.subject).not.toMatch(/failed/i);
      expect(mail.html).toContain(localTime(lng));
    });

    it('should close transport even on failure', async () => {
      emailService.updateConfig(testConfig);
      mockSendMail.mockRejectedValueOnce(new Error('Connection timeout'));

      await expect(emailService.sendJobFailed({ ...failed })).rejects.toThrow('Connection timeout');

      expect(mockClose).toHaveBeenCalledOnce();
    });
  });
});
