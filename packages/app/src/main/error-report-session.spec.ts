// @vitest-environment node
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

const KEY = 'mrk_syncvault_abcdefghijklmnopqrstuvwxyz012345';
const INSTALL = '0f8fad5b-d9cb-469f-a165-70867728950e';

/** The multipart form the session posted. */
async function formOf(init: RequestInit | undefined): Promise<FormData> {
  const headers = new Headers(init?.headers);
  return new Response(init?.body as BodyInit, {
    headers: { 'content-type': headers.get('content-type') ?? '' },
  }).formData();
}

const META = { version: '0.11.2', platform: 'win32' };

function okResponse(ref = 'syncvault-7'): Response {
  return new Response(JSON.stringify({ id: 'uuid', ref, status: 'received' }), { status: 201 });
}

function makeDeps() {
  return {
    collect: vi.fn<() => Promise<ReportItem[]>>().mockResolvedValue(ITEMS),
    meta: vi.fn<() => Record<string, string | number>>().mockReturnValue(META),
    fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(okResponse()),
    mrd: {
      credential: vi.fn<() => string | null>().mockReturnValue(KEY),
      installId: vi.fn<() => Promise<string>>().mockResolvedValue(INSTALL),
      context: () => ({
        appVersion: '0.12.1',
        platform: 'win32',
        osRelease: '10.0.26100',
        arch: 'x64',
        mode: 'app',
      }),
      base: 'https://report.example',
      fallbackBase: null,
    },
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
    ).toEqual({ description: 'abc', contact: 'a@b.de', includedIds: ['meta'], kind: 'bug' });
  });

  it.each([
    null,
    'text',
    { description: 5, includedIds: [] },
    { description: 'x', includedIds: 'meta' },
    { description: 'x', includedIds: [1] },
    { description: 'x', contact: 7, includedIds: [] },
    { description: 'x'.repeat(20_000), includedIds: [] },
    { description: 'x', includedIds: [], kind: 'crash' },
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
    expect(await session.send(INPUT)).toEqual({ ok: true, id: 'syncvault-7' });
    expect(deps.collect).toHaveBeenCalledTimes(1);
  });

  it('send posts an mrd-report-1 form built from the snapshot', async () => {
    const { session, deps } = makeSession();
    await session.collect();
    await session.send({ ...INPUT, contact: 'me@example.org', kind: 'feedback' });
    const [url, init] = deps.fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://report.example/v1/reports');
    const form = await formOf(init);
    expect(form.get('protocol')).toBe('mrd-report-1');
    expect(form.get('product')).toBe('syncvault');
    expect(form.get('credential')).toBe(KEY);
    expect(form.get('install_id')).toBe(INSTALL);
    expect(form.get('kind')).toBe('feedback');
    expect(form.get('title')).toBe('Das Update bricht ab.');
    expect(form.get('description') as string).toMatch(/^Das Update bricht ab\.\n\n---- Kontext/);
    expect(form.get('contact_email')).toBe('me@example.org');
    const file = form.get('attachment') as File;
    const text = await file.text();
    expect(text).toContain('(meta)');
    expect(text).toContain('(app-log)');
    expect(text).not.toContain('(service-log)');
  });

  it('kind defaults to bug and anything else is refused', async () => {
    const { session, deps } = makeSession();
    await session.send(INPUT);
    expect((await formOf(deps.fetchImpl.mock.calls[0]![1])).get('kind')).toBe('bug');
    expect(await session.send({ ...INPUT, kind: 'crash' })).toEqual({
      ok: false,
      reason: 'rejected',
    });
  });

  it('sends nothing without a report key', async () => {
    const { session, deps } = makeSession((d) => d.mrd.credential.mockReturnValue(null));
    expect(await session.send(INPUT)).toEqual({ ok: false, reason: 'not-configured' });
    expect(deps.fetchImpl).not.toHaveBeenCalled();
    expect(deps.mrd.installId).not.toHaveBeenCalled();
  });

  it('the preview items are cleaned by the protocol rules, and that text is sent', async () => {
    const { session, deps } = makeSession((d) =>
      d.collect.mockResolvedValue([
        {
          id: 'meta',
          title: 'Programminfo',
          available: true,
          text: 'C:\\Users\\maxmuster\\AppData host 192.168.10.5',
          truncated: false,
        },
      ]),
    );
    const [item] = await session.collect();
    expect(item!.text).not.toContain('maxmuster');
    expect(item!.text).not.toContain('192.168.10.5');
    await session.send({ ...INPUT, includedIds: ['meta'] });
    const sent = await (
      (await formOf(deps.fetchImpl.mock.calls[0]![1])).get('attachment') as File
    ).text();
    expect(sent).toContain(item!.text);
  });

  it('meta is taken once per collect, so send carries what the preview showed', async () => {
    const { session, deps } = makeSession();
    await session.collect();
    deps.meta.mockReturnValue({ version: 'changed' });
    expect(await session.save(INPUT)).toEqual({ saved: true });
    const saved = JSON.parse(deps.writeFile.mock.calls[0]![1]) as { meta: unknown };
    expect(saved.meta).toEqual(META);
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

  it('a different report sent meanwhile is posted too, after the first', async () => {
    const release: Array<(r: Response) => void> = [];
    const { session, deps } = makeSession((d) =>
      d.fetchImpl.mockImplementation(() => new Promise<Response>((r) => release.push(r))),
    );
    await session.collect();
    const a = session.send(INPUT);
    const b = session.send({ ...INPUT, description: 'Ein ganz anderer Fehler.' });
    await vi.waitFor(() => expect(release).toHaveLength(1));
    release[0]!(okResponse('syncvault-1'));
    expect(await a).toEqual({ ok: true, id: 'syncvault-1' });
    await vi.waitFor(() => expect(release).toHaveLength(2));
    release[1]!(okResponse('syncvault-2'));
    expect(await b).toEqual({ ok: true, id: 'syncvault-2' });
    expect((await formOf(deps.fetchImpl.mock.calls[1]![1])).get('title')).toBe(
      'Ein ganz anderer Fehler.',
    );
  });

  it('the preview is what is sent, whatever changed since the collect', async () => {
    const { session, deps } = makeSession();
    let mode = 'app';
    const context = deps.mrd.context;
    deps.mrd.context = () => ({ ...context(), mode });
    let clock = new Date('2026-11-15T10:00:00Z');
    deps.now = () => clock;
    await session.collect();
    const input = { ...INPUT, description: 'password=hunter2 geht nicht', contact: 'me@x.org' };
    const text = (await session.preview(input))!;
    mode = 'unreachable';
    clock = new Date('2026-11-15T11:00:00Z');
    await session.send(input);
    const form = await formOf(deps.fetchImpl.mock.calls[0]![1]);
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain(KEY);
    for (const [name, value] of form.entries()) {
      if (typeof value === 'string' && name !== 'credential') expect(text).toContain(value);
    }
    expect(form.get('component')).toBe('app');
    expect(await session.preview({ ...input, contact: 'keine-adresse' })).toBeNull();
  });

  it('cleaned text is sent as previewed, not cleaned a second time', async () => {
    const { session, deps } = makeSession((d) =>
      d.collect.mockResolvedValue([{ ...ITEMS[1]!, text: 'password=hunter2' }]),
    );
    const [item] = await session.collect();
    expect(item!.text).not.toContain('hunter2');
    await session.send({ ...INPUT, includedIds: ['app-log'] });
    const form = await formOf(deps.fetchImpl.mock.calls[0]![1]);
    expect(await (form.get('attachment') as File).text()).toContain(`=====\n${item!.text}\n`);
  });

  it('an item over the limit is shortened before the preview and marked', async () => {
    const { session } = makeSession((d) =>
      d.collect.mockResolvedValue([{ ...ITEMS[1]!, text: 'zeile eins\n'.repeat(40_000) }]),
    );
    const [item] = await session.collect();
    expect(item!.truncated).toBe(true);
    expect(Buffer.byteLength(item!.text)).toBeLessThanOrEqual(200 * 1024);
  });

  it('a slow older collect does not replace a newer snapshot', async () => {
    let finishOld!: (items: ReportItem[]) => void;
    const { session, deps } = makeSession((d) =>
      d.collect
        .mockReturnValueOnce(
          new Promise((r) => {
            finishOld = r;
          }),
        )
        .mockResolvedValueOnce([{ ...ITEMS[1]!, text: 'neu' }]),
    );
    const old = session.collect();
    await session.collect();
    finishOld([{ ...ITEMS[1]!, text: 'alt' }]);
    await old;
    await session.send({ ...INPUT, includedIds: ['app-log'] });
    const form = await formOf(deps.fetchImpl.mock.calls[0]![1]);
    expect(await (form.get('attachment') as File).text()).toContain('neu');
  });

  it('a saved report holds the cleaned description', async () => {
    const { session, deps } = makeSession();
    await session.save({ ...INPUT, description: 'password=hunter2 geht nicht' });
    expect(deps.writeFile.mock.calls[0]![1]).not.toContain('hunter2');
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
      electron: '44.12.2',
      link: 'paired',
      locale: 'de-DE',
      uptimeSec: 12.7,
    });
    expect(meta).toEqual({
      version: '0.11.2',
      platform: 'win32',
      osRelease: '10.0.20348',
      arch: 'x64',
      electron: '44.12.2',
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
