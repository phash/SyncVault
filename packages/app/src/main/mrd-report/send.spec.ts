// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { ReportPayload } from '../error-report.js';
import {
  buildMrdReport,
  encodeMultipart,
  isDnsOrTlsError,
  reportTitle,
  sendMrdReport,
  type MrdReportContext,
} from './send.js';

const KEY = 'mrk_syncvault_abcdefghijklmnopqrstuvwxyz012345';
const INSTALL = '0f8fad5b-d9cb-469f-a165-70867728950e';

const payload = (over: Partial<ReportPayload> = {}): ReportPayload => ({
  schema: 1,
  description: 'Das Update bricht ab.\nZweite Zeile mit Details.',
  contact: 'tester@example.org',
  meta: { version: '0.12.1' },
  items: [
    { id: 'meta', title: 'Programminfo', text: '{ "version": "0.12.1" }' },
    { id: 'app-log', title: 'Programm-Protokoll', text: 'line 1\nline 2' },
  ],
  ...over,
});

const ctx = (over: Partial<MrdReportContext> = {}): MrdReportContext => ({
  kind: 'bug',
  credential: KEY,
  installId: INSTALL,
  appVersion: '0.12.1',
  platform: 'win32',
  osRelease: '10.0.26100',
  arch: 'x64',
  mode: 'app',
  now: new Date('2026-12-12T12:00:00.000Z'),
  ...over,
});

function field(report: ReturnType<typeof buildMrdReport>, name: string): string | undefined {
  return report.fields.find(([k]) => k === name)?.[1];
}

describe('reportTitle', () => {
  it('is the first non-empty line of the description', () => {
    expect(reportTitle('\n\n  Sicherung hängt  \nmehr')).toBe('Sicherung hängt');
  });

  it('is cut to 200 characters with a mark', () => {
    const t = reportTitle('x'.repeat(500));
    expect(t.length).toBeLessThanOrEqual(200);
    expect(t.endsWith('…')).toBe(true);
  });
});

describe('buildMrdReport', () => {
  it('fills every required mrd-report-1 field', () => {
    const r = buildMrdReport(payload(), ctx());
    expect(field(r, 'protocol')).toBe('mrd-report-1');
    expect(field(r, 'product')).toBe('syncvault');
    expect(field(r, 'credential')).toBe(KEY);
    expect(field(r, 'install_id')).toBe(INSTALL);
    expect(field(r, 'kind')).toBe('bug');
    expect(field(r, 'title')).toBe('Das Update bricht ab.');
    expect(field(r, 'app_version')).toBe('0.12.1');
    expect(field(r, 'channel')).toBe('stable');
    expect(field(r, 'component')).toBe('app');
    expect(field(r, 'contact_email')).toBe('tester@example.org');
    expect(field(r, 'os')!.length).toBeLessThanOrEqual(32);
  });

  it('appends the context block to the description', () => {
    const d = field(buildMrdReport(payload(), ctx()), 'description')!;
    expect(d.startsWith('Das Update bricht ab.\nZweite Zeile mit Details.\n\n')).toBe(true);
    expect(d).toContain('---- Kontext (automatisch) ----');
    expect(d).toContain('Produkt: SyncVault 0.12.1 (stable)');
    expect(d).toContain('System: win32 10.0.26100/x64, Installationsart: desktop');
    expect(d).toContain('Zeit: 2026-12-12T12:00:00.000Z');
    expect(d.length).toBeLessThanOrEqual(20_000);
  });

  it('marks a prerelease as beta', () => {
    const r = buildMrdReport(payload(), ctx({ appVersion: '0.13.0-beta.1' }));
    expect(field(r, 'channel')).toBe('beta');
  });

  it('sends feedback as kind feedback', () => {
    expect(field(buildMrdReport(payload(), ctx({ kind: 'feedback' })), 'kind')).toBe('feedback');
  });

  it('leaves contact_email out when the user gave none', () => {
    const r = buildMrdReport(payload({ contact: undefined }), ctx());
    expect(field(r, 'contact_email')).toBeUndefined();
  });

  it('puts every chosen item into ONE .txt attachment, in order', () => {
    const r = buildMrdReport(payload(), ctx());
    expect(r.attachment?.name).toBe('syncvault-bericht.txt');
    const text = r.attachment!.text;
    expect(text.indexOf('Programminfo')).toBeLessThan(text.indexOf('Programm-Protokoll'));
    expect(text).toContain('line 1\nline 2');
  });

  it('never puts the credential into the description or the attachment', () => {
    const r = buildMrdReport(payload(), ctx());
    expect(field(r, 'description')).not.toContain(KEY);
    expect(r.attachment!.text).not.toContain(KEY);
  });
});

describe('encodeMultipart', () => {
  it('writes text fields and the file with a boundary found nowhere in them', async () => {
    const enc = encodeMultipart(
      [
        ['title', 'Ä ö --x'],
        ['kind', 'bug'],
      ],
      { name: 'syncvault-bericht.txt', text: 'log' },
    );
    const boundary = /boundary=(.+)$/.exec(enc.contentType)![1]!;
    const body = Buffer.from(enc.body).toString('utf8');
    expect(body).toContain(
      `--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\nÄ ö --x\r\n`,
    );
    expect(body).toContain(
      'Content-Disposition: form-data; name="attachment"; filename="syncvault-bericht.txt"\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nlog\r\n',
    );
    expect(body.endsWith(`--${boundary}--\r\n`)).toBe(true);
    // The real parser reads it back.
    const parsed = await new Response(enc.body, {
      headers: { 'content-type': enc.contentType },
    }).formData();
    expect(parsed.get('title')).toBe('Ä ö --x');
    const file = parsed.get('attachment') as File;
    expect(file.name).toBe('syncvault-bericht.txt');
    expect(await file.text()).toBe('log');
  });
});

describe('isDnsOrTlsError', () => {
  it.each([
    new TypeError('net::ERR_NAME_NOT_RESOLVED'),
    new TypeError('net::ERR_CERT_AUTHORITY_INVALID'),
    new TypeError('net::ERR_SSL_PROTOCOL_ERROR'),
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }),
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'EAI_AGAIN' } }),
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'CERT_HAS_EXPIRED' } }),
    Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' },
    }),
  ])('%s is a DNS / TLS error', (err) => {
    expect(isDnsOrTlsError(err)).toBe(true);
  });

  it.each([
    new TypeError('net::ERR_CONNECTION_REFUSED'),
    new TypeError('net::ERR_CONNECTION_RESET'),
    Object.assign(new Error('timeout'), { name: 'TimeoutError' }),
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }),
  ])('%s is not', (err) => {
    expect(isDnsOrTlsError(err)).toBe(false);
  });
});

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('sendMrdReport', () => {
  const report = buildMrdReport(payload(), ctx());
  const opts = (fetchImpl: typeof fetch) => ({
    fetchImpl,
    base: 'https://report.example',
    fallbackBase: 'https://fallback.example',
  });

  it('POSTs multipart to <base>/v1/reports and answers the ref', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(201, { id: 'uuid', ref: 'syncvault-7', status: 'received' }),
    );
    const res = await sendMrdReport(report, opts(fetchImpl));
    expect(res).toEqual({ ok: true, id: 'syncvault-7' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://report.example/v1/reports');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(new Headers(init.headers).get('content-type')).toMatch(
      /^multipart\/form-data; boundary=/,
    );
  });

  it('tries the fallback host exactly once on a DNS error', async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('net::ERR_NAME_NOT_RESOLVED'))
      .mockResolvedValueOnce(jsonResponse(201, { ref: 'syncvault-8' }));
    const res = await sendMrdReport(report, opts(fetchImpl));
    expect(res).toEqual({ ok: true, id: 'syncvault-8' });
    expect(fetchImpl.mock.calls[1]![0]).toBe('https://fallback.example/v1/reports');
  });

  it('does not try the fallback after a refused connection or a timeout', async () => {
    for (const err of [
      new TypeError('net::ERR_CONNECTION_REFUSED'),
      Object.assign(new Error('t'), { name: 'TimeoutError' }),
    ]) {
      const fetchImpl = vi.fn().mockRejectedValue(err);
      const res = await sendMrdReport(report, opts(fetchImpl));
      expect(res).toEqual({ ok: false, reason: 'offline' });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it('never switches host on an HTTP status', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(503, { detail: 'busy' }));
    await sendMrdReport(report, opts(fetchImpl));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('stays offline when the fallback fails too, after one fallback try', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError('net::ERR_NAME_NOT_RESOLVED'));
    const res = await sendMrdReport(report, opts(fetchImpl));
    expect(res).toEqual({ ok: false, reason: 'offline' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    [400, { detail: 'Unbekanntes Protokoll' }, 'outdated'],
    [403, { detail: 'Meldeschlüssel ungültig' }, 'rejected'],
    [413, {}, 'too-large'],
    [422, { detail: "Feld 'title' fehlt" }, 'rejected'],
    [429, { detail: 'Zu viele Meldungen von dieser Installation' }, 'rate-limited'],
    [503, { detail: 'Meldeannahme ausgelastet, bitte erneut senden' }, 'server'],
    [507, { detail: 'Tageskontingent für Anhänge erschöpft' }, 'server'],
    [502, 'proxy', 'server'],
    [404, {}, 'rejected'],
  ] as const)('%i → %s', async (status, body, reason) => {
    const fetchImpl = vi.fn(async () => jsonResponse(status, body));
    const res = await sendMrdReport(report, opts(fetchImpl));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe(reason);
  });

  it('passes the server detail on, without control characters', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(422, { detail: "Feld 'x'\u0007 fehlt" }));
    const res = await sendMrdReport(report, opts(fetchImpl));
    expect(res).toEqual({ ok: false, reason: 'rejected', detail: "Feld 'x'  fehlt" });
  });

  it('reads Retry-After on 429, else assumes an hour', async () => {
    const withHeader = vi.fn(async () => jsonResponse(429, {}, { 'retry-after': '120' }));
    expect(await sendMrdReport(report, opts(withHeader as unknown as typeof fetch))).toMatchObject({
      retryAfterSec: 120,
    });
    const without = vi.fn(async () => jsonResponse(429, {}));
    expect(await sendMrdReport(report, opts(without as unknown as typeof fetch))).toMatchObject({
      retryAfterSec: 3600,
    });
  });

  it('treats a 201 without ref as a server error', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(201, { id: 'x' }));
    expect(await sendMrdReport(report, opts(fetchImpl as unknown as typeof fetch))).toEqual({
      ok: false,
      reason: 'server',
    });
  });

  it('has no fallback when none is configured', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError('net::ERR_NAME_NOT_RESOLVED'));
    await sendMrdReport(report, {
      fetchImpl: fetchImpl,
      base: 'http://127.0.0.1:9',
      fallbackBase: null,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
