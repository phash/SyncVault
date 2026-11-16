// ---------------------------------------------------------------------------
// Error report core (0.11.2): collect, scrub, build the payload, send it.
// Pure of Electron: the service client and `net.fetch` are injected.
// The preview shows the SCRUBBED text, so what the user sees is what is sent.
// ---------------------------------------------------------------------------
import fs from 'node:fs';
import path from 'node:path';

export interface ReportItem {
  id: string;
  title: string;
  available: boolean;
  text: string;
  truncated: boolean;
  note?: string;
}

export interface ReportPayload {
  schema: 1;
  description: string;
  contact?: string;
  meta: Record<string, string | number>;
  items: { id: string; title: string; text: string }[];
}

export const ITEM_TAIL_BYTES = 200 * 1024;
export const PAYLOAD_MAX_BYTES = 2 * 1024 * 1024;

const TRUNCATION_MARK = '…[gekürzt]';
const REDACTED = '[entfernt]';
const META_MAX_FIELDS = 30;
const META_MAX_VALUE = 500;
const DESCRIPTION_MIN = 10;
const DESCRIPTION_MAX = 5000;
const CONTACT_MAX = 200;
const RUN_ROWS = 20;
const SEND_TIMEOUT_MS = 30_000;

// C0 controls except \t \n \r, and DEL: the receiver refuses them (validate.mjs).
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

function stripControls(s: string): string {
  return s.replace(CONTROL_CHARS, ' ');
}

export class ReportInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReportInputError';
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function errnoCode(err: unknown): string | undefined {
  return isRecord(err) && typeof err['code'] === 'string' ? err['code'] : undefined;
}

// ── Scrub ───────────────────────────────────────────────────────────────────

// Mirrors the key classes of logger-config.ts (LOGGER_REDACT_PATHS) and
// SENSITIVE_KEYS (smtp_pass, ai_*_key): token, password/pass, secret, *key.
const AUTH_HEADER =
  /(authorization["']?\s*[:=]\s*["']?)(?:(?:Basic|Bearer|Token)\s+)?[^\s"',;}]+/gi;
const BEARER = /\bBearer\s+[\w.~+/=-]+/gi;
// The regex only FINDS a secret keyword and its `:`/`=` separator; the key's own
// prefix is irrelevant (no `\b`, no length cap: `monkey=` is over-scrubbed on
// purpose). A backslash is allowed before each quote (escaped JSON
// `\"password\":\"x\"`). Where the value ENDS is decided by `valueEnd`, a
// linear escape-aware scan.
const SECRET_KEY = /(?:token|password|passwd|passphrase|pass|secret|key)\\?["']?\s*[:=]\s*/gi;

/** End (exclusive) of the secret value starting at `i`, and its quote. */
function valueEnd(text: string, i: number): { end: number; quote: string } {
  const n = text.length;
  const c = text[i];
  if (c === '"' || c === "'") {
    let j = i + 1;
    while (j < n) {
      const d = text[j];
      if (d === '\\') j += 2;
      else if (d === c) return { end: j + 1, quote: c };
      else if (d === '\n') return { end: j, quote: c };
      else j++;
    }
    return { end: Math.min(j, n), quote: c };
  }
  if (c === '\\' && text[i + 1] === '"') {
    // One escape level: the value closes at a quote preceded by exactly ONE
    // backslash; a longer run (`\\\"`) is an escaped quote inside the value.
    let j = i + 2;
    while (j < n) {
      const d = text[j];
      if (d === '\n') return { end: j, quote: '\\"' };
      if (d !== '\\') {
        j++;
        continue;
      }
      let k = j;
      while (text[k] === '\\') k++;
      if (text[k] === '"') {
        if (k - j === 1) return { end: k + 1, quote: '\\"' };
        j = k + 1;
      } else j = k;
    }
    return { end: n, quote: '\\"' };
  }
  let j = i;
  while (j < n) {
    const d = text[j];
    if (d === undefined || /[\s,;}&"']/.test(d)) break;
    if (d === '\\' && (text[j + 1] === '"' || text[j + 1] === "'")) break;
    j++;
  }
  return { end: j, quote: '' };
}

function scrubSecretPairs(text: string): string {
  if (!/token|pass|secret|key/i.test(text)) return text; // cheap exit: linear
  SECRET_KEY.lastIndex = 0;
  let out = '';
  let last = 0;
  for (let m = SECRET_KEY.exec(text); m !== null; m = SECRET_KEY.exec(text)) {
    const start = m.index + m[0].length;
    const { end, quote } = valueEnd(text, start);
    if (end <= start) continue;
    out += `${text.slice(last, start)}${quote}${REDACTED}${quote}`;
    last = end;
    SECRET_KEY.lastIndex = end;
  }
  return out + text.slice(last);
}

// The client / master token format: 32 random bytes as hex.
const HEX_TOKEN = /\b[a-f0-9]{64}\b/gi;
const EMAIL_LOCAL = /[A-Za-z0-9._%+-]/;

/**
 * Replaces e-mail addresses (except `keep`). Anchored on each `@` and scanning
 * outwards, so the cost is linear (a single regex over `a.a.a.…` is quadratic).
 */
function scrubEmails(text: string, keep: string | undefined): string {
  let out = '';
  let last = 0;
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    let s = at;
    while (s > last && at - s < 64 && EMAIL_LOCAL.test(text.charAt(s - 1))) s--;
    let e = at + 1;
    while (e < text.length && e - at <= 255 && /[A-Za-z0-9.-]/.test(text.charAt(e))) e++;
    if (s === at) continue;
    // The address ends after the TLD: the last dot followed by 2+ letters.
    let domainEnd = -1;
    for (let d = e - 1; d > at + 1 && domainEnd === -1; d--) {
      if (text.charAt(d) !== '.') continue;
      let t = d + 1;
      while (t < e && /[A-Za-z]/.test(text.charAt(t))) t++;
      if (t - d - 1 >= 2) domainEnd = t;
    }
    if (domainEnd === -1) continue;
    const addr = text.slice(s, domainEnd);
    out +=
      text.slice(last, s) + (keep !== undefined && addr.toLowerCase() === keep ? addr : '[e-mail]');
    last = domainEnd;
  }
  return out + text.slice(last);
}

export function scrubReportText(text: string, keepEmail?: string): string {
  const keep = keepEmail?.trim().toLowerCase();
  const withoutSecrets = scrubSecretPairs(
    text
      .replace(AUTH_HEADER, (_m, head: string) => `${head}${REDACTED}`)
      .replace(BEARER, `Bearer ${REDACTED}`),
  ).replace(HEX_TOKEN, REDACTED);
  return scrubEmails(withoutSecrets, keep);
}

// ── Reading ─────────────────────────────────────────────────────────────────

export async function readTail(
  file: string,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buf = Buffer.alloc(length);
    let got = 0;
    while (got < length) {
      const { bytesRead } = await handle.read(buf, got, length - got, start + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    let chunk = buf.subarray(0, got);
    if (start > 0) {
      // Cut mid-line (and possibly mid-character): start after the first newline.
      const nl = chunk.indexOf(0x0a);
      chunk = nl === -1 ? Buffer.alloc(0) : chunk.subarray(nl + 1);
    }
    return { text: chunk.toString('utf8'), truncated: start > 0 };
  } finally {
    await handle.close();
  }
}

async function newestFile(dir: string): Promise<string | null> {
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return null;
  }
  let best: { file: string; mtime: number } | null = null;
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const st = await fs.promises.stat(file);
      if (st.isFile() && (best === null || st.mtimeMs > best.mtime))
        best = { file, mtime: st.mtimeMs };
    } catch {
      /* vanished or unreadable: skip */
    }
  }
  return best?.file ?? null;
}

// ── Collect ─────────────────────────────────────────────────────────────────

export interface CollectDeps {
  appLogDir: string;
  setupLogPath: string | null;
  serviceGet: (path: string) => Promise<unknown>;
  meta: () => Record<string, string | number>;
  serviceLogDir: string | null;
}

function unavailable(id: string, title: string, note: string): ReportItem {
  return { id, title, available: false, text: '', truncated: false, note };
}

async function fileItem(
  id: string,
  title: string,
  file: string | null,
  emptyNote: string,
): Promise<ReportItem> {
  if (file === null) return unavailable(id, title, emptyNote);
  try {
    const { text, truncated } = await readTail(file, ITEM_TAIL_BYTES);
    return { id, title, available: true, text: scrubReportText(text), truncated };
  } catch (err) {
    const code = errnoCode(err);
    return unavailable(id, title, code === 'ENOENT' ? 'missing' : 'unreadable');
  }
}

function pick(row: unknown): Record<string, unknown> {
  const r = isRecord(row) ? row : {};
  // A run belongs to a job OR a workflow: `ownerId` is that UUID (not a name).
  const workflowId = r['workflowId'];
  const hasWorkflow = typeof workflowId === 'string' && workflowId !== '';
  return {
    ownerId: hasWorkflow ? workflowId : (r['jobId'] ?? null),
    kind: hasWorkflow ? 'workflow' : 'job',
    status: r['status'] ?? null,
    errorCode: r['errorCode'] ?? null,
    errorMessage: r['errorMessage'] ?? null,
    startedAt: r['startedAt'] ?? null,
    finishedAt: r['finishedAt'] ?? null,
  };
}

export async function collectReportItems(deps: CollectDeps): Promise<ReportItem[]> {
  const meta = clampMeta(deps.meta());
  const metaItem: ReportItem = {
    id: 'meta',
    title: 'Programminfo',
    available: true,
    text: scrubReportText(JSON.stringify(meta, null, 2)),
    truncated: false,
  };

  const appLog = await fileItem(
    'app-log',
    'Programm-Protokoll',
    await newestFile(deps.appLogDir),
    'missing',
  );
  const setupLog = await fileItem('setup-log', 'Setup-Protokoll', deps.setupLogPath, 'missing');

  let health: ReportItem;
  try {
    health = {
      id: 'service-health',
      title: 'Dienst-Status',
      available: true,
      text: scrubReportText(JSON.stringify(await deps.serviceGet('/health'), null, 2)),
      truncated: false,
    };
  } catch {
    health = unavailable('service-health', 'Dienst-Status', 'unreachable');
  }

  let runs: ReportItem;
  try {
    const body = await deps.serviceGet(`/api/runs?limit=${RUN_ROWS}`);
    const data = isRecord(body) ? body['data'] : undefined;
    const rows = Array.isArray(data) ? data.slice(0, RUN_ROWS).map(pick) : [];
    runs = {
      id: 'recent-runs',
      title: 'Letzte Läufe',
      available: true,
      text: scrubReportText(JSON.stringify(rows, null, 2)),
      truncated: false,
    };
  } catch {
    runs = unavailable('recent-runs', 'Letzte Läufe', 'unreachable');
  }

  const serviceLog =
    deps.serviceLogDir === null
      ? unavailable('service-log', 'Dienst-Protokoll', 'unreadable')
      : await fileItem(
          'service-log',
          'Dienst-Protokoll',
          await newestFile(deps.serviceLogDir),
          'unreadable',
        );

  return [metaItem, appLog, setupLog, health, runs, serviceLog];
}

// ── Payload ─────────────────────────────────────────────────────────────────

function clampMeta(meta: Record<string, string | number>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(meta).slice(0, META_MAX_FIELDS)) {
    out[stripControls(k)] = typeof v === 'string' ? stripControls(v.slice(0, META_MAX_VALUE)) : v;
  }
  return out;
}

const CONTACT_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function size(p: ReportPayload): number {
  return Buffer.byteLength(JSON.stringify(p), 'utf8');
}

/** Drops about `excess` bytes of the oldest lines of `text`, marking the cut. */
function trimOldest(text: string, excess: number): string {
  const body = text.startsWith(TRUNCATION_MARK) ? text.slice(TRUNCATION_MARK.length + 1) : text;
  const buf = Buffer.from(body, 'utf8');
  const cutAt = Math.min(buf.length, excess + Buffer.byteLength(TRUNCATION_MARK) + 2);
  const nl = buf.indexOf(0x0a, cutAt);
  const rest = nl === -1 ? Buffer.alloc(0) : buf.subarray(nl + 1);
  return `${TRUNCATION_MARK}\n${rest.toString('utf8')}`;
}

export function buildReportPayload(
  items: ReportItem[],
  includedIds: string[],
  description: string,
  contact: string | undefined,
  meta: Record<string, string | number>,
): ReportPayload {
  const desc = stripControls(description).trim();
  if (desc.length < DESCRIPTION_MIN || desc.length > DESCRIPTION_MAX) {
    throw new ReportInputError(
      `description must be ${DESCRIPTION_MIN}-${DESCRIPTION_MAX} characters`,
    );
  }
  const mail = contact === undefined ? undefined : stripControls(contact).trim();
  if (mail !== undefined && mail !== '' && (mail.length > CONTACT_MAX || !CONTACT_RE.test(mail))) {
    throw new ReportInputError('contact is not a valid e-mail address');
  }
  const keep = mail === '' ? undefined : mail;

  const payload: ReportPayload = {
    schema: 1,
    description: desc,
    ...(keep !== undefined ? { contact: keep } : {}),
    meta: clampMeta(meta),
    items: items
      .filter((i) => includedIds.includes(i.id) && i.available)
      .map((i) => {
        const text = scrubReportText(i.text, keep);
        const over = Buffer.byteLength(text, 'utf8') - ITEM_TAIL_BYTES;
        // Every item is capped like a log tail: the receiver refuses larger ones.
        return {
          id: i.id,
          title: stripControls(i.title),
          text: over > 0 ? trimOldest(text, over) : text,
        };
      }),
  };

  for (let guard = 0; guard < 50; guard++) {
    const excess = size(payload) - PAYLOAD_MAX_BYTES;
    if (excess <= 0) break;
    let largest = payload.items[0];
    for (const it of payload.items)
      if (largest === undefined || it.text.length > largest.text.length) largest = it;
    if (largest === undefined || largest.text.length === 0) break;
    largest.text = trimOldest(largest.text, excess);
  }
  return payload;
}

// ── Transport ───────────────────────────────────────────────────────────────

export type SendResult =
  | { ok: true; id: string }
  | {
      ok: false;
      reason: 'offline' | 'rate-limited' | 'too-large' | 'rejected' | 'server';
      retryAfterSec?: number;
    };

export async function sendReport(
  payload: ReportPayload,
  fetchImpl: typeof fetch,
  url: string,
): Promise<SendResult> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      headers: {
        'content-type': 'application/json',
        'x-syncvault-version': String(
          payload.meta['version'] ?? payload.meta['appVersion'] ?? 'unknown',
        ),
      },
      body: JSON.stringify(payload),
    });
  } catch {
    return { ok: false, reason: 'offline' };
  }
  if (res.status === 201 || res.status === 200) {
    try {
      const body: unknown = await res.json();
      const id = isRecord(body) ? body['id'] : undefined;
      if (typeof id === 'string') return { ok: true, id };
    } catch {
      /* fall through */
    }
    return { ok: false, reason: 'server' };
  }
  if (res.status === 429) {
    const n = Number(res.headers.get('retry-after'));
    return Number.isFinite(n) && n > 0
      ? { ok: false, reason: 'rate-limited', retryAfterSec: n }
      : { ok: false, reason: 'rate-limited' };
  }
  if (res.status === 413) return { ok: false, reason: 'too-large' };
  // The receiver's body timeout: a slow uplink, not a bad report.
  if (res.status === 408) return { ok: false, reason: 'offline' };
  if (res.status >= 400 && res.status < 500) return { ok: false, reason: 'rejected' };
  return { ok: false, reason: 'server' };
}
