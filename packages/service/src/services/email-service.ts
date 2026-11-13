// ---------------------------------------------------------------------------
// SyncVault — Email Notification Service
// ---------------------------------------------------------------------------

import nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport/index.js';
import { EmailError } from '@syncvault/core';
import type { SettingsRepository } from '@syncvault/core';

// ---------------------------------------------------------------------------
// SMTP timeouts (review 2026-11-12 #72)
// ---------------------------------------------------------------------------
// nodemailer's defaults are 2 min to connect and 10 min of socket idle, so a
// filtered port kept "Test-E-Mail senden" busy for minutes. The mails are
// small HTML without attachments: these bounds leave a slow relay room.

export const SMTP_CONNECTION_TIMEOUT_MS = 10_000;
export const SMTP_GREETING_TIMEOUT_MS = 10_000;
export const SMTP_DNS_TIMEOUT_MS = 5_000;
export const SMTP_SOCKET_TIMEOUT_MS = 30_000;

/**
 * An SMTP send that failed, with nodemailer's error code (`ETIMEDOUT`,
 * `ECONNECTION`, `EDNS`, `EAUTH`, ...) so the app can name the cause.
 */
export class SmtpSendError extends EmailError {
  readonly smtpCode: string | undefined;
  constructor(operation: string, err: unknown) {
    super(operation, err instanceof Error ? err.message : String(err));
    const code: unknown =
      typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
    this.smtpCode = typeof code === 'string' ? code : undefined;
    this.name = 'SmtpSendError';
  }
}

// ---------------------------------------------------------------------------
// Email config
// ---------------------------------------------------------------------------

export interface EmailConfig {
  smtp_host: string;
  smtp_port: number;
  smtp_user: string;
  smtp_pass: string;
  smtp_from: string;
  notification_email: string;
  smtp_secure?: boolean;
  /**
   * `false`: the server takes mail without login (an internal relay). Then
   * `smtp_user`/`smtp_pass` are empty and `smtp_from` must be stored.
   * Missing means login, as before (review 2026-11-12 #75).
   */
  smtp_auth?: boolean;
}

/**
 * What `GET /api/settings/email` shows: every stored non-secret field, also
 * when the config is not complete — a restored backup has no password, and
 * answering `null` then showed the alerts as switched off (#72).
 */
export interface EmailSettingsView {
  smtp_host: string;
  smtp_port?: number;
  smtp_user: string;
  /** `***` when a password is stored, `''` otherwise — never the secret. */
  smtp_pass: string;
  /** The From address mail goes out with (the stored one, else the user). */
  smtp_from: string;
  /** True only when a From address is stored; the fallback is not (#74). */
  smtp_from_stored: boolean;
  notification_email: string;
  smtp_secure?: boolean;
  smtp_auth: boolean;
  /** Login is on and no password is stored: no mail goes out. */
  passwordMissing: boolean;
  /** Everything needed to send is stored. */
  complete: boolean;
}

// ---------------------------------------------------------------------------
// HTML Templates
// ---------------------------------------------------------------------------

function baseTemplate(title: string, body: string): string {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    body { font-family: Arial, Helvetica, sans-serif; margin: 0; padding: 20px; background: #f4f4f7; }
    .container { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 4px rgba(0,0,0,0.1); }
    .header { background: #2563eb; color: #ffffff; padding: 20px 24px; }
    .header h1 { margin: 0; font-size: 20px; }
    .body { padding: 24px; }
    table { width: 100%; border-collapse: collapse; margin: 16px 0; }
    th, td { text-align: left; padding: 8px 12px; border-bottom: 1px solid #e5e7eb; }
    th { background: #f9fafb; font-weight: 600; color: #374151; width: 140px; }
    td { color: #111827; }
    .footer { padding: 16px 24px; text-align: center; color: #6b7280; font-size: 12px; border-top: 1px solid #e5e7eb; }
    .status-success { color: #059669; font-weight: 600; }
    .status-error { color: #dc2626; font-weight: 600; }
    .status-warning { color: #d97706; font-weight: 600; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header"><h1>${title}</h1></div>
    <div class="body">${body}</div>
    <div class="footer">SyncVault &mdash; Backup &amp; Synchronisation</div>
  </div>
</body>
</html>`;
}

function jobCompletedTemplate(data: JobCompletedData): string {
  // Review 2026-11-12 #15: a Warning run is not a success. In the default
  // "problems only" mode it is the only "completed" mail a user ever gets,
  // so it must say that not everything was processed, and why.
  const warning = data.status === 'warning';
  const sentence = warning
    ? `The sync job <strong>${escapeHtml(data.jobName)}</strong> finished, but not everything could be processed.`
    : `The sync job <strong>${escapeHtml(data.jobName)}</strong> completed successfully.`;
  const reasonRow =
    warning && data.reason
      ? `\n      <tr><th>Reason</th><td>${escapeHtml(data.reason)}</td></tr>`
      : '';
  const body = `
    <p>${sentence}</p>
    <table>
      <tr><th>Job ID</th><td>${escapeHtml(data.jobId)}</td></tr>
      <tr><th>Run ID</th><td>${escapeHtml(data.runId)}</td></tr>
      <tr><th>Status</th><td class="${warning ? 'status-warning' : 'status-success'}">${escapeHtml(data.status)}</td></tr>${reasonRow}
      <tr><th>Files Scanned</th><td>${data.filesScanned}</td></tr>
      <tr><th>Files Copied</th><td>${data.filesCopied}</td></tr>
      <tr><th>Files Deleted</th><td>${data.filesDeleted}</td></tr>
      <tr><th>Files Skipped</th><td>${data.filesSkipped}</td></tr>
      <tr><th>Duration</th><td>${data.duration}</td></tr>
    </table>`;
  return baseTemplate(warning ? 'Job finished with warnings' : 'Job Completed', body);
}

function jobFailedTemplate(data: JobFailedData): string {
  const body = `
    <p>The sync job <strong>${escapeHtml(data.jobName)}</strong> has failed.</p>
    <table>
      <tr><th>Job ID</th><td>${escapeHtml(data.jobId)}</td></tr>
      <tr><th>Run ID</th><td>${escapeHtml(data.runId)}</td></tr>
      <tr><th>Status</th><td class="status-error">Failed</td></tr>
      <tr><th>Error</th><td>${escapeHtml(data.error)}</td></tr>
      <tr><th>Timestamp</th><td>${data.timestamp}</td></tr>
    </table>`;
  return baseTemplate('Job Failed', body);
}

function testEmailTemplate(): string {
  const body = `
    <p>This is a test email from <strong>SyncVault</strong>.</p>
    <p>If you received this email, your SMTP configuration is working correctly.</p>
    <table>
      <tr><th>Sent at</th><td>${new Date().toISOString()}</td></tr>
    </table>`;
  return baseTemplate('Test Email', body);
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// Data interfaces
// ---------------------------------------------------------------------------

export interface JobCompletedData {
  jobId: string;
  jobName: string;
  runId: string;
  status: string;
  /** Why a Warning run did not process everything (the run row's message). */
  reason?: string;
  filesScanned: number;
  filesCopied: number;
  filesDeleted: number;
  filesSkipped: number;
  duration: string;
}

export interface JobFailedData {
  jobId: string;
  jobName: string;
  runId: string;
  error: string;
  timestamp: string;
}

// ---------------------------------------------------------------------------
// EmailService
// ---------------------------------------------------------------------------

/** The notification on/off switch the settings page exposes. */
export const EMAIL_ENABLED_KEY = 'notification_email_enabled';

/** Which finished runs produce a mail (see {@link EmailNotificationMode}). */
export const EMAIL_MODE_KEY = 'notification_email_mode';

/** `'false'`: the SMTP server takes mail without login (#75). Missing = login. */
export const SMTP_AUTH_KEY = 'smtp_auth';

/**
 * `failures` (default): only runs that need the user's attention — errors
 * and Warning runs (something was skipped or left unresolved). `all`: every
 * finished run, successes included. A file-watcher job finishes every few
 * minutes, so mailing every success floods the inbox until the user turns
 * notifications off — and then misses the failure mail that mattered.
 */
export const EMAIL_NOTIFICATION_MODES = ['failures', 'all'] as const;
export type EmailNotificationMode = (typeof EMAIL_NOTIFICATION_MODES)[number];

export class EmailService {
  private settings: SettingsRepository;

  constructor(settings: SettingsRepository) {
    this.settings = settings;
  }

  /**
   * Reads email configuration from the settings DB.
   * Returns null if any required field is missing.
   *
   * `smtp_from` falls back to `smtp_user`: for nearly every provider the login
   * IS the sending address, and the settings page never had a From field.
   * `smtp_secure` stays `undefined` when it was never stored, so the port can
   * decide (465 = implicit TLS) — a stored-or-false boolean made 465 unusable
   * unless the flag had been set explicitly.
   */
  getConfig(): EmailConfig | null {
    const host = this.settings.get('smtp_host');
    const portStr = this.settings.get('smtp_port');
    const auth = this.settings.get(SMTP_AUTH_KEY) !== 'false';
    const user = this.settings.get('smtp_user');
    const pass = this.settings.get('smtp_pass');
    // Without login there is no user to fall back to: the From is stored.
    const from = this.settings.get('smtp_from') ?? (auth ? user : null);
    const notificationEmail = this.settings.get('notification_email');

    if (!host || !portStr || !from || !notificationEmail) {
      return null;
    }
    if (auth && (!user || !pass)) {
      return null;
    }

    const port = parseInt(portStr, 10);
    if (isNaN(port)) {
      return null;
    }

    const secureStr = this.settings.get('smtp_secure');
    const config: EmailConfig = {
      smtp_host: host,
      smtp_port: port,
      smtp_user: auth ? (user ?? '') : '',
      smtp_pass: auth ? (pass ?? '') : '',
      smtp_from: from,
      notification_email: notificationEmail,
    };
    if (secureStr !== null) config.smtp_secure = secureStr === 'true';
    if (!auth) config.smtp_auth = false;
    return config;
  }

  /**
   * The stored settings for the settings page, or null while nothing is
   * stored at all. Never carries the password (#72, #74).
   */
  getSettingsView(): EmailSettingsView | null {
    const s = this.settings;
    const host = s.get('smtp_host');
    const user = s.get('smtp_user');
    const storedFrom = s.get('smtp_from');
    const recipient = s.get('notification_email');
    if (!host && !user && !storedFrom && !recipient) return null;

    const auth = s.get(SMTP_AUTH_KEY) !== 'false';
    const passStored = (s.get('smtp_pass') ?? '') !== '';
    const port = parseInt(s.get('smtp_port') ?? '', 10);
    const secureStr = s.get('smtp_secure');
    const view: EmailSettingsView = {
      smtp_host: host ?? '',
      smtp_user: user ?? '',
      smtp_pass: passStored ? '***' : '',
      smtp_from: storedFrom ?? (auth ? (user ?? '') : ''),
      smtp_from_stored: storedFrom !== null,
      notification_email: recipient ?? '',
      smtp_auth: auth,
      passwordMissing: auth && !passStored,
      complete: this.getConfig() !== null,
    };
    if (!isNaN(port)) view.smtp_port = port;
    if (secureStr !== null) view.smtp_secure = secureStr === 'true';
    return view;
  }

  /** Whether job/workflow notifications should be sent at all. Off by default. */
  isEnabled(): boolean {
    return this.settings.get(EMAIL_ENABLED_KEY) === 'true';
  }

  setEnabled(enabled: boolean): void {
    this.settings.set(EMAIL_ENABLED_KEY, String(enabled));
  }

  /** The stored notification mode; anything unknown reads as `failures`. */
  getMode(): EmailNotificationMode {
    return this.settings.get(EMAIL_MODE_KEY) === 'all' ? 'all' : 'failures';
  }

  setMode(mode: EmailNotificationMode): void {
    this.settings.set(EMAIL_MODE_KEY, mode);
  }

  /**
   * Returns email config without the password (for API responses).
   */
  getConfigRedacted(): (Omit<EmailConfig, 'smtp_pass'> & { smtp_pass: string }) | null {
    const config = this.getConfig();
    if (!config) return null;
    return { ...config, smtp_pass: '***' };
  }

  /**
   * Updates email configuration in the settings DB.
   */
  updateConfig(config: Partial<EmailConfig>): void {
    if (config.smtp_host !== undefined) this.settings.set('smtp_host', config.smtp_host);
    if (config.smtp_port !== undefined) this.settings.set('smtp_port', String(config.smtp_port));
    if (config.smtp_user !== undefined) this.settings.set('smtp_user', config.smtp_user);
    if (config.smtp_pass !== undefined) this.settings.set('smtp_pass', config.smtp_pass);
    if (config.smtp_from !== undefined) this.settings.set('smtp_from', config.smtp_from);
    if (config.notification_email !== undefined)
      this.settings.set('notification_email', config.notification_email);
    if (config.smtp_secure !== undefined)
      this.settings.set('smtp_secure', String(config.smtp_secure));
    if (config.smtp_auth !== undefined) this.settings.set(SMTP_AUTH_KEY, String(config.smtp_auth));
  }

  /**
   * Creates a nodemailer transport from the current config.
   *
   * Port 465 (or an explicit `smtp_secure`) is implicit TLS. Every other port
   * must upgrade via STARTTLS — `requireTLS` makes nodemailer refuse to send
   * AUTH over a connection that did not upgrade. Without it, a server (or a
   * man in the middle stripping the STARTTLS capability) that does not offer
   * the upgrade received the password in cleartext (SEC-12).
   */
  private createTransport(config: EmailConfig): Transporter<SMTPTransport.SentMessageInfo> {
    const secure = config.smtp_secure ?? config.smtp_port === 465;

    return nodemailer.createTransport({
      host: config.smtp_host,
      port: config.smtp_port,
      secure,
      requireTLS: !secure,
      connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
      greetingTimeout: SMTP_GREETING_TIMEOUT_MS,
      dnsTimeout: SMTP_DNS_TIMEOUT_MS,
      socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
      // A relay without login gets no AUTH at all (#75). TLS stays required.
      ...(config.smtp_auth === false
        ? {}
        : { auth: { user: config.smtp_user, pass: config.smtp_pass } }),
      tls: {
        rejectUnauthorized: true,
      },
    });
  }

  /**
   * Sends a "job completed" notification email.
   */
  async sendJobCompleted(data: JobCompletedData): Promise<void> {
    const config = this.getConfig();
    if (!config) {
      throw new EmailError('sendJobCompleted', 'Email not configured');
    }

    const transport = this.createTransport(config);

    try {
      await transport.sendMail({
        from: config.smtp_from,
        to: config.notification_email,
        subject:
          data.status === 'warning'
            ? `[SyncVault] Job finished with warnings: ${data.jobName}`
            : `[SyncVault] Job Completed: ${data.jobName}`,
        html: jobCompletedTemplate(data),
      });
    } catch (err: unknown) {
      throw new SmtpSendError('sendJobCompleted', err);
    } finally {
      transport.close();
    }
  }

  /**
   * Sends a "job failed" notification email.
   */
  async sendJobFailed(data: JobFailedData): Promise<void> {
    const config = this.getConfig();
    if (!config) {
      throw new EmailError('sendJobFailed', 'Email not configured');
    }

    const transport = this.createTransport(config);

    try {
      await transport.sendMail({
        from: config.smtp_from,
        to: config.notification_email,
        subject: `[SyncVault] Job Failed: ${data.jobName}`,
        html: jobFailedTemplate(data),
      });
    } catch (err: unknown) {
      throw new SmtpSendError('sendJobFailed', err);
    } finally {
      transport.close();
    }
  }

  /**
   * Sends a test email to verify SMTP configuration.
   */
  async sendTestEmail(): Promise<void> {
    const config = this.getConfig();
    if (!config) {
      throw new EmailError('sendTestEmail', 'Email not configured');
    }

    const transport = this.createTransport(config);

    try {
      await transport.sendMail({
        from: config.smtp_from,
        to: config.notification_email,
        subject: '[SyncVault] Test Email',
        html: testEmailTemplate(),
      });
    } catch (err: unknown) {
      throw new SmtpSendError('sendTestEmail', err);
    } finally {
      transport.close();
    }
  }
}
