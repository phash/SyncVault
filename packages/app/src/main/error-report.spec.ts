import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  scrubReportText,
  readTail,
  collectReportItems,
  buildReportPayload,
  sendReport,
  ReportInputError,
  ITEM_TAIL_BYTES,
  PAYLOAD_MAX_BYTES,
  type ReportItem,
} from './error-report.js';

const dirs: string[] = [];
async function tmp(): Promise<string> {
  const d = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sv-report-'));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) await fs.promises.rm(d, { recursive: true, force: true });
});

describe('scrubReportText', () => {
  it.each([
    ['Bearer abc.def', 'abc.def'],
    ['{"token":"x1y2z3"}', 'x1y2z3'],
    ['token=x1y2z3', 'x1y2z3'],
    ['password: hunter22', 'hunter22'],
    ['smtp_pass=hunter22', 'hunter22'],
    ['{"apiKey":"k9k9k9"}', 'k9k9k9'],
    ['ai_mistral_key=k9k9k9', 'k9k9k9'],
    ['Authorization: Basic dXNlcjpwdw', 'dXNlcjpwdw'],
    [`client ${'a1'.repeat(32)} done`, 'a1a1a1a1'],
  ])('removes the secret in %s', (input, secret) => {
    const out = scrubReportText(input);
    expect(out).not.toContain(secret);
    expect(out).toContain('[entfernt]');
  });

  it('removes secrets inside escaped JSON and values with escaped quotes', () => {
    expect(scrubReportText('{"m":"{\\"password\\":\\"hunter2\\"}"}')).not.toContain('hunter2');
    const q = scrubReportText('{"password":"a\\"b-hunter2"}');
    expect(q).not.toContain('hunter2');
    expect(q).not.toContain('b-');
    const nested = scrubReportText('{"msg":"login {\\"smtp_pass\\":\\"hunter2\\"}"}');
    expect(nested).not.toContain('hunter2');
    expect(nested).toContain('login');
  });

  it('redacts values containing backslashes completely', () => {
    expect(scrubReportText('password=ab\\cd')).not.toContain('cd');
    const win = scrubReportText('smtp_pass=C:\\temp\\x');
    expect(win).toBe('smtp_pass=[entfernt]');
    const nested = scrubReportText(String.raw`{"msg":"x {\"password\":\"Zq9\\x7\\\"Y8w\"}"}`);
    for (const frag of ['Zq9', 'x7', 'Y8w']) expect(nested).not.toContain(frag);
  });

  it('matches secret keys of any prefix length', () => {
    const long = scrubReportText(`${'a_very_long_vendor_'.repeat(3)}api_key=supersecret`);
    expect(long).not.toContain('supersecret');
    const json = scrubReportText(`{"${'x_'.repeat(30)}token":"abc"}`);
    expect(json).not.toContain('abc');
  });

  it('ends values with an escape-aware scan', () => {
    const a = scrubReportText(String.raw`pass=\"a\\\" rest, tail\"`);
    expect(a).not.toContain('rest');
    expect(a).not.toContain('tail');
    expect(scrubReportText(String.raw`token='a\'b'`)).not.toContain('b');
    const kept = scrubReportText(String.raw`{"apiKey":"x\\\\", "other":"keep"}`);
    expect(kept).toContain('"other":"keep"');
    expect(kept).not.toContain('x\\');
    expect(scrubReportText('password="never closed\nnext line')).toBe(
      'password="[entfernt]"\nnext line',
    );
  });

  it('scrubs adversarial backslash/quote input quickly', () => {
    const inputs = [
      '\\"'.repeat(100_000),
      'password:\\"'.repeat(18_000),
      'password=\\'.repeat(25_000),
      'a.'.repeat(100_000),
      'key '.repeat(50_000),
      `key${' '.repeat(200_000)}`,
      'a@a.'.repeat(50_000),
      ('x@' + '-'.repeat(255)).repeat(780),
      'password:\\"x '.repeat(15_000),
      'password:\\"x\\"y'.repeat(14_000),
      ('password:\\"' + 'q'.repeat(20)).repeat(9_000),
    ];
    for (const input of inputs) {
      const t0 = performance.now();
      scrubReportText(input);
      expect(performance.now() - t0).toBeLessThan(250);
    }
  });

  it('keeps paths and account names', () => {
    const t = 'copy D:\\praxisdaten\\file.txt as PRAXIS\\Administrator';
    expect(scrubReportText(t)).toBe(t);
  });

  it('replaces e-mail addresses except the reply address', () => {
    expect(scrubReportText('mail a@b.de')).toBe('mail [e-mail]');
    expect(scrubReportText('a@b.de and c@d.de', 'a@b.de')).toBe('a@b.de and [e-mail]');
  });
});

describe('readTail', () => {
  it('returns the last <=200 KB from a line boundary using a positional read', async () => {
    const dir = await tmp();
    const file = path.join(dir, 'big.log');
    const line = 'x'.repeat(99) + '\n';
    const content = line.repeat(Math.ceil((5 * 1024 * 1024) / line.length));
    await fs.promises.writeFile(file, content);
    const size = (await fs.promises.stat(file)).size;

    const realOpen = fs.promises.open.bind(fs.promises);
    const positions: Array<number | null | undefined> = [];
    vi.spyOn(fs.promises, 'open').mockImplementation(
      async (...args: Parameters<typeof realOpen>) => {
        const h = await realOpen(...args);
        const realRead = h.read.bind(h) as (...a: unknown[]) => Promise<unknown>;
        (h as unknown as { read: unknown }).read = (...a: unknown[]) => {
          const last = a[a.length - 1];
          positions.push(typeof last === 'number' ? last : undefined);
          return realRead(...a);
        };
        return h;
      },
    );

    const r = await readTail(file, ITEM_TAIL_BYTES);
    expect(r.truncated).toBe(true);
    expect(Buffer.byteLength(r.text)).toBeLessThanOrEqual(ITEM_TAIL_BYTES);
    expect(Buffer.byteLength(r.text)).toBeGreaterThan(ITEM_TAIL_BYTES - 200);
    expect(r.text.startsWith('x'.repeat(99) + '\n')).toBe(true);
    expect(content.endsWith(r.text)).toBe(true);
    expect(positions.length).toBeGreaterThan(0);
    for (const p of positions) expect(p).toBeGreaterThanOrEqual(size - ITEM_TAIL_BYTES);
  });

  it('keeps multi-byte characters valid across the cut', async () => {
    const dir = await tmp();
    const file = path.join(dir, 'u.log');
    const line = 'ä€😀ä€😀ä€😀\n';
    await fs.promises.writeFile(file, line.repeat(500));
    for (const max of [1001, 1002, 1003, 1004, 1005]) {
      const r = await readTail(file, max);
      expect(r.truncated).toBe(true);
      expect(r.text).not.toContain('\uFFFD');
      expect(r.text.length % line.length).toBe(0);
    }
  });

  it('returns empty text, truncated, for one line longer than the limit', async () => {
    const dir = await tmp();
    const file = path.join(dir, 'one.log');
    await fs.promises.writeFile(file, 'z'.repeat(5000));
    expect(await readTail(file, 1000)).toEqual({ text: '', truncated: true });
  });

  it('returns a small file whole and not truncated', async () => {
    const dir = await tmp();
    const file = path.join(dir, 's.log');
    await fs.promises.writeFile(file, 'a\nb\n');
    expect(await readTail(file, 1000)).toEqual({ text: 'a\nb\n', truncated: false });
  });
});

describe('collectReportItems', () => {
  async function setup() {
    const appLogDir = await tmp();
    const old = path.join(appLogDir, 'app-1.log');
    const fresh = path.join(appLogDir, 'app-2.log');
    await fs.promises.writeFile(old, 'old log');
    await fs.promises.writeFile(fresh, 'new log password=hunter22');
    await fs.promises.utimes(old, new Date(2020, 0, 1), new Date(2020, 0, 1));
    return { appLogDir };
  }
  const meta = () => ({ version: '0.11.1', platform: 'win32' });

  it('picks the newest app log, scrubs, and keeps runs columns only', async () => {
    const { appLogDir } = await setup();
    const serviceGet = vi.fn(async (p: string) =>
      p.startsWith('/api/runs')
        ? {
            data: [
              {
                id: 'r1',
                jobId: 'j1',
                status: 'error',
                errorCode: 'E1',
                errorMessage: 'boom a@b.de',
                startedAt: 1,
                finishedAt: 2,
                remainingPlan: 'SECRET',
                filesCopied: 4,
              },
            ],
          }
        : { status: 'ok' },
    );
    const items = await collectReportItems({
      appLogDir,
      setupLogPath: path.join(appLogDir, 'nope.log'),
      serviceGet,
      meta,
      serviceLogDir: null,
    });
    expect(items.map((i) => i.id)).toEqual([
      'meta',
      'app-log',
      'setup-log',
      'service-health',
      'recent-runs',
      'service-log',
    ]);
    const byId = Object.fromEntries(items.map((i) => [i.id, i]));
    expect(byId['app-log']?.text).toContain('new log');
    expect(byId['app-log']?.text).not.toContain('hunter22');
    expect(byId['setup-log']).toMatchObject({ available: false, note: 'missing' });
    expect(byId['service-log']?.available).toBe(false);
    expect(serviceGet).toHaveBeenCalledWith('/health');
    expect(serviceGet).toHaveBeenCalledWith('/api/runs?limit=20');
    const runs = JSON.parse(byId['recent-runs']?.text ?? '[]') as Array<Record<string, unknown>>;
    expect(Object.keys(runs[0] ?? {}).sort()).toEqual(
      ['errorCode', 'errorMessage', 'finishedAt', 'kind', 'ownerId', 'startedAt', 'status'].sort(),
    );
    expect(runs[0]).toMatchObject({ ownerId: 'j1', kind: 'job' });
    expect(byId['recent-runs']?.text).not.toContain('a@b.de');
    expect(byId['recent-runs']?.text).not.toContain('SECRET');
  });

  it('marks service items unavailable when the service rejects, keeps the rest', async () => {
    const { appLogDir } = await setup();
    const items = await collectReportItems({
      appLogDir,
      setupLogPath: null,
      serviceGet: async () => {
        throw new Error('down');
      },
      meta,
      serviceLogDir: null,
    });
    const byId = Object.fromEntries(items.map((i) => [i.id, i]));
    expect(byId['service-health']?.available).toBe(false);
    expect(byId['recent-runs']?.available).toBe(false);
    expect(byId['app-log']?.available).toBe(true);
    expect(byId['meta']?.available).toBe(true);
  });

  it('reads the newest service log when readable', async () => {
    const { appLogDir } = await setup();
    const serviceLogDir = await tmp();
    await fs.promises.writeFile(path.join(serviceLogDir, 'svc.log'), 'svc line token=abc123');
    const items = await collectReportItems({
      appLogDir,
      setupLogPath: null,
      serviceGet: async () => ({}),
      meta,
      serviceLogDir,
    });
    const svc = items.find((i) => i.id === 'service-log');
    expect(svc?.available).toBe(true);
    expect(svc?.text).toContain('svc line');
    expect(svc?.text).not.toContain('abc123');
  });
});

function item(id: string, text: string, available = true): ReportItem {
  return { id, title: id, available, text, truncated: false };
}

describe('buildReportPayload', () => {
  const desc = 'something went wrong';
  it('includes only the chosen ids', () => {
    const p = buildReportPayload([item('a', 'A'), item('b', 'B')], ['b'], desc, undefined, {
      v: 1,
    });
    expect(p.schema).toBe(1);
    expect(p.items.map((i) => i.id)).toEqual(['b']);
    expect(p.contact).toBeUndefined();
  });

  it('trims the oldest lines of the largest item above 2 MB', () => {
    const big = Array.from({ length: 30000 }, (_, i) => `line ${i} ${'y'.repeat(90)}`).join('\n');
    const huge = big + '\n' + big;
    const p = buildReportPayload(
      [item('small', 'tiny'), item('big', huge)],
      ['small', 'big'],
      desc,
      undefined,
      {},
    );
    expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThanOrEqual(PAYLOAD_MAX_BYTES);
    const b = p.items.find((i) => i.id === 'big');
    expect(b?.text.startsWith('…[gekürzt]')).toBe(true);
    expect(b?.text.endsWith('line 29999 ' + 'y'.repeat(90))).toBe(true);
    expect(p.items.find((i) => i.id === 'small')?.text).toBe('tiny');
  });

  it('caps every included item at 200 KB, marked', () => {
    const rows = Array.from({ length: 12000 }, (_, i) => `{"row":${i},"pad":"${'p'.repeat(110)}"}`);
    const big = rows.join('\n');
    expect(Buffer.byteLength(big)).toBeGreaterThan(1_400_000);
    const p = buildReportPayload([item('recent-runs', big)], ['recent-runs'], desc, undefined, {});
    const t = p.items[0]?.text ?? '';
    expect(Buffer.byteLength(t)).toBeLessThanOrEqual(ITEM_TAIL_BYTES);
    expect(t.startsWith('…[gekürzt]')).toBe(true);
    expect(t.endsWith(rows[rows.length - 1] ?? 'x')).toBe(true);
  });

  it('rejects bad description and contact, clamps meta', () => {
    expect(() => buildReportPayload([], [], 'too short', undefined, {})).toThrow(ReportInputError);
    expect(() => buildReportPayload([], [], 'x'.repeat(5001), undefined, {})).toThrow(
      ReportInputError,
    );
    expect(() => buildReportPayload([], [], desc, 'not-an-email', {})).toThrow(ReportInputError);
    const meta: Record<string, string | number> = {};
    for (let i = 0; i < 40; i++) meta[`k${i}`] = 'v'.repeat(900);
    const p = buildReportPayload([], [], desc, 'me@example.org', meta);
    expect(p.contact).toBe('me@example.org');
    expect(Object.keys(p.meta).length).toBe(30);
    expect(String(p.meta['k0']).length).toBe(500);
  });
});

describe('sendReport', () => {
  const payload = buildReportPayload([], [], 'something went wrong', undefined, {
    version: '9.9.9',
  });
  const res = (status: number, body: unknown = {}, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers });

  it('posts JSON with the expected request shape', async () => {
    const f = vi.fn(async () => res(201, { id: 'SV-1' }));
    const r = await sendReport(payload, f, 'https://x.test/api/report');
    expect(r).toEqual({ ok: true, id: 'SV-1' });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://x.test/api/report');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const h = new Headers(init.headers);
    expect(h.get('content-type')).toBe('application/json');
    expect(h.get('x-syncvault-version')).toBe('9.9.9');
    expect(JSON.parse(init.body as string)).toEqual(payload);
  });

  it.each([
    [429, { ok: false, reason: 'rate-limited', retryAfterSec: 120 }],
    [413, { ok: false, reason: 'too-large' }],
    [400, { ok: false, reason: 'rejected' }],
    [408, { ok: false, reason: 'offline' }],
    [500, { ok: false, reason: 'server' }],
  ])('maps status %i', async (status, expected) => {
    const f = async () => res(status, {}, { 'retry-after': '120' });
    expect(await sendReport(payload, f as unknown as typeof fetch, 'u')).toEqual(expected);
  });

  it('maps a throwing fetch to offline', async () => {
    const f = async () => {
      throw new TypeError('fetch failed');
    };
    expect(await sendReport(payload, f as unknown as typeof fetch, 'u')).toEqual({
      ok: false,
      reason: 'offline',
    });
  });
});

describe('control characters (receiver contract)', () => {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  const CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
  it('replaces C0 controls in description and contact, keeps tab, LF, CR', () => {
    const p = buildReportPayload([], [], 'se\u001b[31mrious\fproblem\v\tx\r\ny', undefined, {});
    expect(p.description).toBe('se [31mrious problem \tx\r\ny');
    expect(CTRL.test(p.description)).toBe(false);
  });
  it('controls are replaced BEFORE the length check (blank after trim is too short)', () => {
    expect(() => buildReportPayload([], [], '\u0001'.repeat(9) + 'ab', undefined, {})).toThrow(
      ReportInputError,
    );
  });
  it('a control inside the contact becomes a space and the address is refused', () => {
    expect(() => buildReportPayload([], [], 'something went wrong', 'a\u0007@b.de', {})).toThrow(
      ReportInputError,
    );
  });
  it('item titles and meta strings carry no controls', () => {
    const it1 = { ...item('a', 'x'), title: 'Ti\u001btle' };
    const p = buildReportPayload([it1], ['a'], 'something went wrong', undefined, {
      k: 'v\u0000al',
    });
    expect(p.items[0]?.title).toBe('Ti tle');
    expect(p.meta['k']).toBe('v al');
  });
});
