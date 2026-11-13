// ---------------------------------------------------------------------------
// SyncVault — Email Notification Service
// ---------------------------------------------------------------------------

import type { Transporter } from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport/index.js';
import os from 'node:os';
import tls from 'node:tls';
import { getFileLogger } from '../logger.js';
import { EmailError } from '@syncvault/core';
import type { SettingsRepository } from '@syncvault/core';
import {
  EMAIL_TEXT,
  EMAIL_LANGUAGE_SETTING_KEY,
  LANGUAGE_SETTING_KEY,
  emailLanguage,
  fill,
  formatMailCount,
  formatMailDuration,
  formatMailTime,
} from './email-strings.js';
import type { EmailLanguage, EmailTexts, RunKind } from './email-strings.js';
import { emailReason } from './email-reasons.js';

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
    const code = stringField(err, 'code');
    this.smtpCode = tlsFailureCode(err) ?? code;
    this.name = 'SmtpSendError';
  }
}

function stringField(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null || !(key in value)) return undefined;
  const field: unknown = Reflect.get(value, key);
  return typeof field === 'string' ? field : undefined;
}

/** Node's codes for a certificate the client does not trust. */
const TLS_CERT_CODES: ReadonlySet<string> = new Set([
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_UNTRUSTED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/**
 * Review 2026-11-12 #51: `TLS_CERT` when the server's certificate is not
 * trusted, `TLS_UNAVAILABLE` when the encrypted connection could not be set
 * up — so the app can say what to do instead of showing nodemailer's
 * English. nodemailer re-codes a socket error (`ESOCKET`) and keeps Node's
 * own code as `originalCode`; a failed STARTTLS upgrade is `ETLS`.
 */
function tlsFailureCode(err: unknown): 'TLS_CERT' | 'TLS_UNAVAILABLE' | undefined {
  const cause: unknown =
    typeof err === 'object' && err !== null && 'cause' in err
      ? Reflect.get(err, 'cause')
      : undefined;
  const codes = [
    stringField(err, 'code'),
    stringField(err, 'originalCode'),
    stringField(cause, 'code'),
  ];
  if (codes.some((c) => c !== undefined && TLS_CERT_CODES.has(c))) return 'TLS_CERT';
  const message = err instanceof Error ? err.message : '';
  if (stringField(err, 'code') === 'ETLS') {
    return /certificate|self[- ]signed|issuer/i.test(message) ? 'TLS_CERT' : 'TLS_UNAVAILABLE';
  }
  return undefined;
}

/**
 * Review 2026-11-12 #51: the certificates a mail server's chain is checked
 * against — Node's bundled list AND the operating system's store, where a
 * domain's own CA (an AD Enterprise CA spread by group policy) lives. Read
 * per transport: a CA rolled out while the service runs counts at the next
 * mail. Verification itself stays on (SEC-12).
 */
function smtpTrustedCertificates(): string[] | undefined {
  if (typeof tls.getCACertificates !== 'function') return undefined;
  const bundled = tls.getCACertificates('default');
  try {
    return [...new Set([...bundled, ...tls.getCACertificates('system')])];
  } catch (err) {
    getFileLogger().warn(
      'Could not read the system certificate store; SMTP trusts only the bundled certificates',
      { err },
    );
    return bundled;
  }
}

/**
 * Review 2026-11-12 #16: nodemailer is imported on the first send, once —
 * concurrent sends share the one import.
 */
let nodemailerImport: Promise<typeof import('nodemailer')> | undefined;
/** Test seam: how nodemailer is imported. */
export const nodemailerLoader = {
  load: (): Promise<typeof import('nodemailer')> => import('nodemailer'),
};
function loadNodemailer(): Promise<typeof import('nodemailer')> {
  // A failed import (a scanner locking the file at first use) is not cached:
  // the next mail tries again instead of every later one failing silently.
  nodemailerImport ??= nodemailerLoader.load().catch((err: unknown) => {
    nodemailerImport = undefined;
    throw err;
  });
  return nodemailerImport;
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

function baseTemplate(title: string, body: string, footer: string): string {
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
    .ids { color: #6b7280; font-size: 12px; }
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
    <div class="footer">${footer}</div>
  </div>
</body>
</html>`;
}

function row(label: string, value: string, cls?: string): string {
  return `\n      <tr><th>${label}</th><td${cls ? ` class="${cls}"` : ''}>${value}</td></tr>`;
}

/** Everything a template needs that is not in the run data. */
interface MailContext {
  lang: EmailLanguage;
  text: EmailTexts;
  host: string;
}

/**
 * Review 2026-11-12 #39: a run's reason as the app tells it. A code the mail
 * knows gives the sentence in the mail's language, with the English
 * diagnostic below it; any other keeps the diagnostic. Escaped either way.
 */
function reasonCell(ctx: MailContext, message: string, code: string | undefined): string {
  const sentence = emailReason(ctx.lang, code);
  if (sentence === undefined) return escapeHtml(message);
  return message === ''
    ? escapeHtml(sentence)
    : `${escapeHtml(sentence)}<br /><span class="ids">${escapeHtml(message)}</span>`;
}

function idsLine(ctx: MailContext, jobId: string, runId: string): string {
  return `<p class="ids">${fill(ctx.text.ids, { jobId: escapeHtml(jobId), runId: escapeHtml(runId) })}</p>`;
}

function jobCompletedTemplate(data: JobCompletedData, ctx: MailContext): string {
  // Review 2026-11-12 #15: a Warning run is not a success. In the default
  // "problems only" mode it is the only "completed" mail a user ever gets,
  // so it must say that not everything was processed, and why.
  const { text } = ctx;
  const warning = data.status === 'warning';
  const kind = text.kinds[data.kind ?? 'job'];
  const name = `<strong>${escapeHtml(data.jobName)}</strong>`;
  const sentence = fill(warning ? kind.warning : kind.success, { name });
  const count = (n: number): string => formatMailCount(ctx.lang, n);
  const rows = [
    row(text.computer, escapeHtml(ctx.host)),
    row(
      text.status,
      warning ? text.statusWarning : text.statusSuccess,
      warning ? 'status-warning' : 'status-success',
    ),
    warning && (data.reason || data.reasonCode)
      ? row(text.reason, reasonCell(ctx, data.reason ?? '', data.reasonCode))
      : '',
    row(text.scanned, count(data.filesScanned)),
    row(text.copied, count(data.filesCopied)),
    // Review 2026-11-12 #63: a Sicherung has no deleted counter — no row
    // rather than a misleading 0.
    data.filesDeleted === undefined ? '' : row(text.deleted, count(data.filesDeleted)),
    row(text.skipped, count(data.filesSkipped)),
    row(text.duration, data.durationMs === null ? '—' : formatMailDuration(data.durationMs)),
    data.finishedAt === undefined
      ? ''
      : row(text.finishedAt, formatMailTime(ctx.lang, data.finishedAt)),
  ].join('');
  const body = `
    <p>${sentence}</p>
    <table>${rows}
    </table>
    ${idsLine(ctx, data.jobId, data.runId)}`;
  return baseTemplate(warning ? text.titleWarning : text.titleSuccess, body, text.footer);
}

function jobFailedTemplate(data: JobFailedData, ctx: MailContext): string {
  const { text } = ctx;
  const kind = text.kinds[data.kind ?? 'job'];
  const name = `<strong>${escapeHtml(data.jobName)}</strong>`;
  const rows = [
    row(text.computer, escapeHtml(ctx.host)),
    row(text.status, text.statusFailed, 'status-error'),
    row(
      text.error,
      data.error === '' && data.errorCode === undefined && data.errorCount !== undefined
        ? escapeHtml(fill(text.errorCount, { n: formatMailCount(ctx.lang, data.errorCount) }))
        : reasonCell(ctx, data.error, data.errorCode),
    ),
    row(text.finishedAt, formatMailTime(ctx.lang, data.finishedAt)),
  ].join('');
  const body = `
    <p>${fill(kind.failed, { name })}</p>
    <table>${rows}
    </table>
    <p>${text.runLogHint}</p>
    ${idsLine(ctx, data.jobId, data.runId)}`;
  return baseTemplate(text.titleFailed, body, text.footer);
}

function testEmailTemplate(ctx: MailContext): string {
  const { text } = ctx;
  const body = `
    <p>${text.testLine1}</p>
    <p>${text.testLine2}</p>
    <table>${row(text.computer, escapeHtml(ctx.host))}${row(text.sentAt, formatMailTime(ctx.lang, Date.now()))}
    </table>`;
  return baseTemplate(text.testTitle, body, text.footer);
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
  /** A job, a Sicherung (`workflow`) or another workflow. Default: job. */
  kind?: RunKind;
  jobId: string;
  jobName: string;
  runId: string;
  status: string;
  /** Why a Warning run did not process everything (the run row's message). */
  reason?: string;
  /** #39: the run row's code for `reason`, told in the mail's language. */
  reasonCode?: string;
  filesScanned: number;
  filesCopied: number;
  /** Undefined when the run does not count deletions (a workflow): no row. */
  filesDeleted?: number;
  filesSkipped: number;
  /** Null when the run's length is not known. */
  durationMs: number | null;
  /** When the run ended (epoch ms); shown in the service's local time. */
  finishedAt?: number;
  /** The computer that ran it. Default: this one. */
  host?: string;
}

export interface JobFailedData {
  kind?: RunKind;
  jobId: string;
  jobName: string;
  runId: string;
  /** The run's English diagnostic text; may be empty. */
  error: string;
  /** #39: the run row's code — told in the mail's language when known. */
  errorCode?: string;
  /** #39: shown as "{n} Fehler" when `error` is empty. */
  errorCount?: number;
  /** When the run ended (epoch ms); shown in the service's local time. */
  finishedAt: number;
  host?: string;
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

  /**
   * The language and computer name of a mail (review 2026-11-12 #63): the
   * mail language (#54), else the UI language, German when none is stored.
   */
  private mailContext(host?: string): MailContext {
    const lang = emailLanguage(
      this.settings.get(EMAIL_LANGUAGE_SETTING_KEY) || this.settings.get(LANGUAGE_SETTING_KEY),
    );
    return { lang, text: EMAIL_TEXT[lang], host: host ?? os.hostname() };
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
  private async createTransport(
    config: EmailConfig,
    operation: string,
  ): Promise<Transporter<SMTPTransport.SentMessageInfo>> {
    const secure = config.smtp_secure ?? config.smtp_port === 465;
    const ca = smtpTrustedCertificates();
    // Review 2026-11-12 #16: loaded when a mail is sent, not at every start.
    // A failed load is a failed send, with a code the route can answer with.
    let nodemailer: (typeof import('nodemailer'))['default'];
    try {
      ({ default: nodemailer } = await loadNodemailer());
    } catch (err: unknown) {
      throw new SmtpSendError(operation, err);
    }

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
        ...(ca === undefined ? {} : { ca }),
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

    const ctx = this.mailContext(data.host);
    const transport = await this.createTransport(config, 'sendJobCompleted');
    const subjectValues = {
      host: ctx.host,
      noun: ctx.text.kinds[data.kind ?? 'job'].noun,
      name: data.jobName,
    };

    try {
      await transport.sendMail({
        from: config.smtp_from,
        to: config.notification_email,
        subject: fill(
          data.status === 'warning' ? ctx.text.subjectWarning : ctx.text.subjectSuccess,
          subjectValues,
        ),
        html: jobCompletedTemplate(data, ctx),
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

    const ctx = this.mailContext(data.host);
    const transport = await this.createTransport(config, 'sendJobFailed');

    try {
      await transport.sendMail({
        from: config.smtp_from,
        to: config.notification_email,
        subject: fill(ctx.text.subjectFailed, {
          host: ctx.host,
          noun: ctx.text.kinds[data.kind ?? 'job'].noun,
          name: data.jobName,
        }),
        html: jobFailedTemplate(data, ctx),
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

    const ctx = this.mailContext();
    const transport = await this.createTransport(config, 'sendTestEmail');

    try {
      await transport.sendMail({
        from: config.smtp_from,
        to: config.notification_email,
        subject: fill(ctx.text.testSubject, { host: ctx.host }),
        html: testEmailTemplate(ctx),
      });
    } catch (err: unknown) {
      throw new SmtpSendError('sendTestEmail', err);
    } finally {
      transport.close();
    }
  }
}
