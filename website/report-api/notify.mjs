import nodemailer from 'nodemailer';

const VERSION_RE = /^\d+\.\d+\.\d+$/;
const DAY = 86400_000;
const MAX_PER_DAY = 50;

export function createTransport(env) {
  return nodemailer.createTransport({
    host: 'mail.mr-development.de',
    port: 465,
    secure: true,
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 5000,
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    tls: { rejectUnauthorized: true },
  });
}

const clean = (v) =>
  String(v ?? '?')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 200);

/**
 * Returns `(summary) => Promise<void>`. Without SMTP env nothing is sent (logged).
 * The subject never carries user text; the body carries no log text.
 */
export function createNotifier(env, transport, now = Date.now) {
  const configured = ['SMTP_USER', 'SMTP_PASS', 'SMTP_FROM', 'REPORT_NOTIFY_TO'].every(
    (k) => env[k],
  );
  let sent = [];
  return async function notify(s) {
    if (!configured) {
      console.log(`[notify] SMTP not configured, skipping notice for ${s.id}`);
      return;
    }
    const t = now();
    sent = sent.filter((x) => t - x < DAY);
    if (sent.length >= MAX_PER_DAY) {
      console.log(`[notify] daily mail cap reached, skipping notice for ${s.id}`);
      return;
    }
    sent.push(t);
    const version = VERSION_RE.test(String(s.version)) ? s.version : '?';
    const text = [
      `ID: ${s.id}`,
      `Version: ${version}`,
      `Plattform: ${clean(s.platform)}`,
      `Modus: ${clean(s.mode)}`,
      `Kontakt: ${s.contact ? clean(s.contact) : '-'}`,
      `Pfad: ${s.path}`,
      '',
      String(s.description ?? '').slice(0, 1000),
    ].join('\n');
    await transport.sendMail({
      from: env.SMTP_FROM,
      to: env.REPORT_NOTIFY_TO,
      subject: `SyncVault-Bericht ${s.id} (${version})`,
      text,
    });
  };
}
