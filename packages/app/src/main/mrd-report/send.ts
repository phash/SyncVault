// ---------------------------------------------------------------------------
// mrd-report-1 sender (0.12.1): the error report goes to the central MRD
// report intake (pzweb, product `syncvault`) instead of the old SyncVault
// receiver. Contract: pzweb `docs/protocols/mrd-report-1/README.md`.
// Electron-free: `fetch` is injected (net.fetch in the app).
// ---------------------------------------------------------------------------
import { randomBytes } from 'node:crypto';
import { PROJECT_REPORT_HOST } from '../../shared/project-links.js';
import type { ReportPayload, SendResult } from '../error-report.js';

export const REPORT_PROTOCOL = 'mrd-report-1';
export const REPORT_PRODUCT = 'syncvault';
export const REPORT_DEFAULT_BASE = `https://${PROJECT_REPORT_HOST}`;
/** Same service, same path: tried once, only after a DNS or TLS error (§1). */
export const REPORT_FALLBACK_BASE = 'https://praxiszeit.mr-development.de';
export const REPORT_ATTACHMENT_NAME = 'syncvault-bericht.txt';

const TITLE_MAX = 200;
const OS_MAX = 32;
const COMPONENT_MAX = 32;
const DETAIL_MAX = 300;
const SEND_TIMEOUT_MS = 30_000;
/** Server limits are per hour; without Retry-After, offer it again in an hour. */
const DEFAULT_RETRY_SEC = 3600;

export interface MrdReportContext {
  kind: 'bug' | 'feedback';
  credential: string;
  installId: string;
  appVersion: string;
  platform: string;
  osRelease: string;
  arch: string;
  /** `app` (embedded engine), `service` or the link state. */
  mode: string;
  now: Date;
}

export interface MrdReport {
  fields: [string, string][];
  attachment: { name: string; text: string } | null;
}

/** First non-empty line of the description, at most 200 characters. */
export function reportTitle(description: string): string {
  const line =
    description
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l !== '') ?? '';
  return line.length <= TITLE_MAX ? line : `${line.slice(0, TITLE_MAX - 1)}…`;
}

function channelOf(version: string): string {
  return version.includes('-') ? 'beta' : 'stable';
}

export function buildMrdReport(payload: ReportPayload, ctx: MrdReportContext): MrdReport {
  const channel = channelOf(ctx.appVersion);
  const description = [
    payload.description,
    '',
    '---- Kontext (automatisch) ----',
    `Produkt: SyncVault ${ctx.appVersion} (${channel})`,
    `System: ${ctx.platform} ${ctx.osRelease}/${ctx.arch}, Installationsart: desktop`,
    `Modus: ${ctx.mode}`,
    `Zeit: ${ctx.now.toISOString()}`,
    `Protokoll (bereinigt): Anhang ${REPORT_ATTACHMENT_NAME}`,
  ].join('\n');

  const fields: [string, string][] = [
    ['protocol', REPORT_PROTOCOL],
    ['product', REPORT_PRODUCT],
    ['credential', ctx.credential],
    ['install_id', ctx.installId],
    ['kind', ctx.kind],
    ['title', reportTitle(payload.description)],
    ['description', description],
    ['app_version', ctx.appVersion],
    ['os', `${ctx.platform} ${ctx.osRelease}`.slice(0, OS_MAX)],
    ['channel', channel],
    ['component', ctx.mode.slice(0, COMPONENT_MAX)],
  ];
  if (payload.contact !== undefined) fields.push(['contact_email', payload.contact]);

  const attachment =
    payload.items.length === 0
      ? null
      : {
          name: REPORT_ATTACHMENT_NAME,
          text: payload.items
            .map((i) => `===== ${i.title} (${i.id}) =====\n${i.text}\n`)
            .join('\n'),
        };
  return { fields, attachment };
}

// ── multipart/form-data ─────────────────────────────────────────────────────
// Encoded by hand: the bytes are the same under Node's fetch and net.fetch.

export function encodeMultipart(
  fields: [string, string][],
  attachment: { name: string; text: string } | null,
): { body: Uint8Array<ArrayBuffer>; contentType: string } {
  const values = [...fields.map(([, v]) => v), attachment?.text ?? ''];
  let boundary = '';
  do {
    boundary = `----syncvault-${randomBytes(16).toString('hex')}`;
  } while (values.some((v) => v.includes(boundary)));

  const parts: string[] = [];
  for (const [name, value] of fields) {
    parts.push(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
    );
  }
  if (attachment !== null) {
    parts.push(
      `--${boundary}\r\nContent-Disposition: form-data; name="attachment"; filename="${attachment.name}"\r\n` +
        `Content-Type: text/plain; charset=utf-8\r\n\r\n${attachment.text}\r\n`,
    );
  }
  parts.push(`--${boundary}--\r\n`);
  return {
    body: new Uint8Array(Buffer.from(parts.join(''), 'utf8')),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

// ── Transport ───────────────────────────────────────────────────────────────

const DNS_TLS =
  /ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED|ERR_CERT_|ERR_SSL_|ERR_BAD_SSL|ENOTFOUND|EAI_AGAIN|CERT_|ERR_TLS_|UNABLE_TO_VERIFY|SELF_SIGNED|DEPTH_ZERO/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/** True for a failed name lookup or TLS handshake — the only case for the fallback host. */
export function isDnsOrTlsError(err: unknown): boolean {
  const texts: string[] = [];
  const collect = (e: unknown): void => {
    if (!isRecord(e)) return;
    for (const k of ['message', 'code'] as const) {
      const v = e[k];
      if (typeof v === 'string') texts.push(v);
    }
  };
  collect(err);
  if (isRecord(err)) collect(err['cause']);
  return texts.some((t) => DNS_TLS.test(t));
}

// eslint-disable-next-line no-control-regex -- the server text is shown to the user
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

async function detailOf(res: Response): Promise<string | undefined> {
  try {
    const body: unknown = await res.json();
    const d = isRecord(body) ? body['detail'] : undefined;
    return typeof d === 'string' && d !== ''
      ? d.replace(CONTROL, ' ').slice(0, DETAIL_MAX)
      : undefined;
  } catch {
    return undefined;
  }
}

function failure(
  reason: Extract<SendResult, { ok: false }>['reason'],
  detail: string | undefined,
  extra: { retryAfterSec?: number } = {},
): SendResult {
  return { ok: false, reason, ...extra, ...(detail !== undefined ? { detail } : {}) };
}

async function answer(res: Response): Promise<SendResult> {
  if (res.status === 201) {
    try {
      const body: unknown = await res.json();
      const ref = isRecord(body) ? body['ref'] : undefined;
      if (typeof ref === 'string' && ref !== '') return { ok: true, id: ref };
    } catch {
      /* fall through */
    }
    return { ok: false, reason: 'server' };
  }
  const detail = await detailOf(res);
  if (res.status === 400) return failure('outdated', detail);
  if (res.status === 413) return failure('too-large', detail);
  if (res.status === 429) {
    const n = Number(res.headers.get('retry-after'));
    return failure('rate-limited', detail, {
      retryAfterSec: Number.isFinite(n) && n > 0 ? n : DEFAULT_RETRY_SEC,
    });
  }
  if (res.status >= 400 && res.status < 500) return failure('rejected', detail);
  return failure('server', detail);
}

export interface SendOptions {
  fetchImpl: typeof fetch;
  base: string;
  fallbackBase: string | null;
}

export async function sendMrdReport(report: MrdReport, opts: SendOptions): Promise<SendResult> {
  const { body, contentType } = encodeMultipart(report.fields, report.attachment);
  const post = (base: string): Promise<Response> =>
    opts.fetchImpl(`${base}/v1/reports`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      headers: { 'content-type': contentType },
      body,
    });

  let res: Response;
  try {
    res = await post(opts.base);
  } catch (err) {
    if (opts.fallbackBase === null || !isDnsOrTlsError(err))
      return { ok: false, reason: 'offline' };
    try {
      res = await post(opts.fallbackBase);
    } catch {
      return { ok: false, reason: 'offline' };
    }
  }
  return answer(res);
}
