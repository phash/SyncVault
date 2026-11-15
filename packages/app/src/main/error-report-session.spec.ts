// ---------------------------------------------------------------------------
// SyncVault — error report session (0.11.2): what the IPC channels run
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import type { ReportItem } from './error-report.js';
import {
  buildReportMeta,
  createReportServiceGet,
  createReportSession,
  parseReportInput,
  reportFileName,
} from './error-report-session.js';

const ITEMS: ReportItem[] = [
  { id: 'meta', title: 'Programminfo', available: true, text: '{}', truncated: false },
  { id: 'app-log', title: 'Programm-Protokoll', available: true, text: 'log', truncated: false },
  {
    id: 'service-log',
    title: 'Dienst-Protokoll',
    available: false,
    text: '',
    truncated: false,
    note: 'unreadable',
  },
];

function bodyOf(init: RequestInit | undefined): string {
  return typeof init?.body === 'string' ? init.body : '';
}

const META = { version: '0.11.2', platform: 'win32' };

function okResponse(id = 'SV-20261115-7K3QXZ'): Response {
  return new Response(JSON.stringify({ id }), { status: 201 });
}

function makeDeps() {
  return {
    collect: vi.fn<() => Promise<ReportItem[]>>().mockResolvedValue(ITEMS),
    meta: vi.fn<() => Record<string, string | number>>().mockReturnValue(META),
    fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(okResponse()),
    url: 'https://example.invalid/api/report',
    chooseSaveFile: vi.fn<(name: string) => Promise<string | null>>().mockResolvedValue('/x.json'),
    writeFile: vi.fn<(file: string, text: string) => Promise<void>>().mockResolvedValue(undefined),
    now: (): Date => new Date('2026-11-15T10:00:00Z'),
  };
}

function makeSession(adjust: (deps: ReturnType<typeof makeDeps>) => void = () => undefined) {
  const deps = makeDeps();
  adjust(deps);
  return { deps, session: createReportSession(deps) };
}

const INPUT = { description: 'Das Update bricht ab.', includedIds: ['meta', 'app-log'] };

describe('parseReportInput', () => {
  it('accepts strings and known ids, drops unknown ids', () => {
    expect(
      parseReportInput(
        { description: 'abc', contact: 'a@b.de', includedIds: ['meta', 'evil'] },
        ITEMS,
      ),
    ).toEqual({ description: 'abc', contact: 'a@b.de', includedIds: ['meta'] });
  });

  it.each([
    null,
    'text',
    { description: 5, includedIds: [] },
    { description: 'x', includedIds: 'meta' },
    { description: 'x', includedIds: [1] },
    { description: 'x', contact: 7, includedIds: [] },
    { description: 'x'.repeat(20_000), includedIds: [] },
    { description: 'x', includedIds: Array.from({ length: 100 }, () => 'meta') },
  ])('refuses %j', (input) => {
    expect(parseReportInput(input, ITEMS)).toBeNull();
  });
});

describe('createReportSession', () => {
  it('collect returns the items and keeps them as the snapshot', async () => {
    const { session, deps } = makeSession();
    expect(await session.collect()).toEqual(ITEMS);
    await session.send(INPUT);
    expect(deps.collect).toHaveBeenCalledTimes(1);
  });

  it('send without a collect collects first', async () => {
    const { session, deps } = makeSession();
    expect(await session.send(INPUT)).toEqual({ ok: true, id: 'SV-20261115-7K3QXZ' });
    expect(deps.collect).toHaveBeenCalledTimes(1);
  });

  it('send posts the payload built from the snapshot and its meta', async () => {
    const { session, deps } = makeSession();
    await session.collect();
    await session.send({ ...INPUT, contact: 'me@example.org' });
    const [url, init] = deps.fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://example.invalid/api/report');
    const body = JSON.parse(bodyOf(init)) as Record<string, unknown>;
    expect(body).toMatchObject({
      schema: 1,
      description: 'Das Update bricht ab.',
      contact: 'me@example.org',
      meta: META,
    });
    expect((body['items'] as Array<{ id: string }>).map((i) => i.id)).toEqual(['meta', 'app-log']);
  });

  it('meta is taken once per collect, so send carries what the preview showed', async () => {
    const { session, deps } = makeSession();
    await session.collect();
    deps.meta.mockReturnValue({ version: 'changed' });
    await session.send(INPUT);
    const body = JSON.parse(bodyOf(deps.fetchImpl.mock.calls[0]![1])) as {
      meta: unknown;
    };
    expect(body.meta).toEqual(META);
  });

  it('a second send while one is in flight does not post again', async () => {
    let release!: (r: Response) => void;
    const { session, deps } = makeSession((d) =>
      d.fetchImpl.mockReturnValue(
        new Promise<Response>((r) => {
          release = r;
        }),
      ),
    );
    const fetchImpl = deps.fetchImpl;
    await session.collect();
    const a = session.send(INPUT);
    const b = session.send(INPUT);
    await Promise.resolve();
    release(okResponse());
    expect(await a).toEqual(await b);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('invalid input is rejected without a request', async () => {
    const { session, deps } = makeSession();
    expect(await session.send({ description: 'kurz', includedIds: [] })).toEqual({
      ok: false,
      reason: 'rejected',
    });
    expect(await session.send('nonsense')).toEqual({ ok: false, reason: 'rejected' });
    expect(deps.fetchImpl).not.toHaveBeenCalled();
  });

  it('save writes the same payload JSON to the chosen file', async () => {
    const { session, deps } = makeSession();
    await session.collect();
    expect(await session.save(INPUT)).toEqual({ saved: true });
    expect(deps.chooseSaveFile).toHaveBeenCalledWith('syncvault-bericht-2026-11-15.json');
    const [file, text] = deps.writeFile.mock.calls[0]!;
    expect(file).toBe('/x.json');
    const saved = JSON.parse(text) as { schema: number; items: Array<{ id: string }> };
    expect(saved.schema).toBe(1);
    expect(saved.items.map((i) => i.id)).toEqual(['meta', 'app-log']);
    expect(deps.fetchImpl).not.toHaveBeenCalled();
  });

  it('save says whether the dialog was cancelled or the input was invalid', async () => {
    const { session, deps } = makeSession((d) => d.chooseSaveFile.mockResolvedValue(null));
    expect(await session.save(INPUT)).toEqual({ saved: false, reason: 'cancelled' });
    expect(await session.save({ description: 'x', includedIds: [] })).toEqual({
      saved: false,
      reason: 'invalid',
    });
    expect(await session.save({ ...INPUT, contact: 'keine-adresse' })).toEqual({
      saved: false,
      reason: 'invalid',
    });
    expect(deps.writeFile).not.toHaveBeenCalled();
  });
});

describe('createReportServiceGet', () => {
  const BASE = 'http://127.0.0.1:7432';

  it('rejects without a verified token and sends nothing', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const get = createReportServiceGet(BASE, async () => null, fetchImpl);
    await expect(get('/api/runs?limit=20')).rejects.toThrow();
    await expect(get('/health')).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sends the token to /api routes, never to /health', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response('{"ok":true}', { status: 200 }));
    const get = createReportServiceGet(BASE, async () => 'tok', fetchImpl);
    expect(await get('/api/runs?limit=20')).toEqual({ ok: true });
    await get('/health');
    const [runsUrl, runsInit] = fetchImpl.mock.calls[0]!;
    expect(runsUrl).toBe(`${BASE}/api/runs?limit=20`);
    expect(new Headers(runsInit?.headers).get('authorization')).toBe('Bearer tok');
    expect(runsInit?.redirect).toBe('error');
    const healthInit = fetchImpl.mock.calls[1]![1];
    expect(new Headers(healthInit?.headers).get('authorization')).toBeNull();
  });

  it('rejects on a non-2xx answer', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 401 }));
    const get = createReportServiceGet(BASE, async () => 'tok', fetchImpl);
    await expect(get('/api/runs')).rejects.toThrow();
  });
});

describe('buildReportMeta', () => {
  it('names version, platform, os, arch, electron, mode, locale and uptime', () => {
    const meta = buildReportMeta({
      version: '0.11.2',
      platform: 'win32',
      osRelease: '10.0.20348',
      arch: 'x64',
      electron: '42.11.18',
      link: 'paired',
      locale: 'de-DE',
      uptimeSec: 12.7,
    });
    expect(meta).toEqual({
      version: '0.11.2',
      platform: 'win32',
      osRelease: '10.0.20348',
      arch: 'x64',
      electron: '42.11.18',
      mode: 'service',
      link: 'paired',
      locale: 'de-DE',
      uptimeSec: 13,
    });
  });

  it('embedded is the app mode', () => {
    expect(
      buildReportMeta({
        version: '1',
        platform: 'linux',
        osRelease: '',
        arch: 'x64',
        electron: '',
        link: 'embedded',
        locale: '',
        uptimeSec: 0,
      })['mode'],
    ).toBe('app');
  });
});

describe('buildReportMeta mode', () => {
  const base = {
    version: '1',
    platform: 'linux',
    osRelease: '',
    arch: 'x64',
    electron: '',
    locale: '',
    uptimeSec: 0,
  };
  it.each([
    ['embedded', 'app'],
    ['paired', 'service'],
    ['unreachable', 'unreachable'],
    ['needs-pairing', 'needs-pairing'],
    ['foreign', 'foreign'],
  ])('link %s -> mode %s', (link, mode) => {
    expect(buildReportMeta({ ...base, link })['mode']).toBe(mode);
  });
});

describe('reportFileName', () => {
  it('uses the local date', () => {
    expect(reportFileName(new Date(2026, 0, 5, 23, 59))).toBe('syncvault-bericht-2026-01-05.json');
  });
});
