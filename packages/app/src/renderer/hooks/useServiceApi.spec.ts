// ---------------------------------------------------------------------------
// SyncVault — useServiceApi hook tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { JobType, ConflictStrategy } from '@syncvault/core';
import { ServiceApiError, useServiceApi } from './useServiceApi.js';

/** A fetch body as the JSON string these tests send — never `[object Object]`. */
function bodyText(body: unknown): string {
  return typeof body === 'string' ? body : '';
}

// ---------------------------------------------------------------------------
// Auth token mock helpers
// ---------------------------------------------------------------------------

// TST-29: stub the preload bridge, never `window` itself — replacing jsdom's
// window with a plain object drops `document` and breaks every
// testing-library query in the same file.
function mockAuthToken(token: string | null): void {
  vi.stubGlobal('syncvault', {
    service: {
      getAuthToken: vi.fn().mockResolvedValue(token),
    },
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mockFetch(response: Partial<Response> & { json?: () => Promise<unknown> }) {
  const fn = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: () => Promise.resolve({}),
    text: () => Promise.resolve(''),
    ...response,
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('useServiceApi', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // -- fetchJobs ------------------------------------------------------------

  describe('fetchJobs', () => {
    it('should fetch jobs from /api/jobs', async () => {
      const jobs = [{ id: '1', name: 'Test Job' }];
      const fetchMock = mockFetch({ json: () => Promise.resolve(jobs) });

      const { result } = renderHook(() => useServiceApi());

      let data: unknown;
      await act(async () => {
        data = await result.current.fetchJobs();
      });

      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:7432/api/jobs',
        expect.objectContaining({
          headers: {},
        }),
      );
      expect(data).toEqual(jobs);
    });

    it('should throw ServiceApiError on non-OK response', async () => {
      mockFetch({
        ok: false,
        status: 500,
        text: () => Promise.resolve('Internal Server Error'),
      });

      const { result } = renderHook(() => useServiceApi());

      await expect(result.current.fetchJobs()).rejects.toThrow('Internal Server Error');
    });
  });

  // -- createJob ------------------------------------------------------------

  describe('createJob', () => {
    it('should POST to /api/jobs with body', async () => {
      const newJob = { id: '2', name: 'New Job' };
      const fetchMock = mockFetch({ json: () => Promise.resolve(newJob) });

      const { result } = renderHook(() => useServiceApi());

      const payload = {
        name: 'New Job',
        type: JobType.Backup,
        source: { type: 'local' as const, path: '/src' },
        destination: { type: 'local' as const, path: '/dst' },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: ConflictStrategy.NewerWins,
          deleteOrphans: false,
        },
      };

      let data: unknown;
      await act(async () => {
        data = await result.current.createJob(payload);
      });

      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:7432/api/jobs',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify(payload),
        }),
      );
      expect(data).toEqual(newJob);
    });
  });

  // -- updateJob ------------------------------------------------------------

  describe('updateJob', () => {
    it('should PUT to /api/jobs/:id', async () => {
      const updated = { id: '1', name: 'Updated' };
      const fetchMock = mockFetch({ json: () => Promise.resolve(updated) });

      const { result } = renderHook(() => useServiceApi());

      await act(async () => {
        await result.current.updateJob('1', { name: 'Updated' });
      });

      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:7432/api/jobs/1',
        expect.objectContaining({ method: 'PUT' }),
      );
    });
  });

  // -- deleteJob ------------------------------------------------------------

  describe('deleteJob', () => {
    it('should DELETE to /api/jobs/:id', async () => {
      const fetchMock = mockFetch({ status: 204, json: undefined });

      const { result } = renderHook(() => useServiceApi());

      await act(async () => {
        await result.current.deleteJob('1');
      });

      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:7432/api/jobs/1',
        expect.objectContaining({ method: 'DELETE' }),
      );
    });

    it('asks to keep the Undo copies when told to (#46 follow-up)', async () => {
      const fetchMock = mockFetch({ status: 204, json: undefined });
      const { result } = renderHook(() => useServiceApi());
      await act(async () => {
        await result.current.deleteJob('1', { keepUndo: true });
        await result.current.deleteWorkflow('w', { keepUndo: true });
      });
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:7432/api/jobs/1?keepUndo=true',
        expect.objectContaining({ method: 'DELETE' }),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:7432/api/workflows/w?keepUndo=true',
        expect.objectContaining({ method: 'DELETE' }),
      );
    });
  });

  // -- verifyWorkflowBackup (#98) -------------------------------------------

  describe('verifyWorkflowBackup', () => {
    it('POSTs to the backup verify route and returns the result', async () => {
      const fetchMock = mockFetch({
        json: () => Promise.resolve({ data: { result: 'mismatch' } }),
      });
      const { result } = renderHook(() => useServiceApi());
      let answer: string | undefined;
      await act(async () => {
        answer = await result.current.verifyWorkflowBackup('wf 1', 'a/1');
      });
      expect(answer).toBe('mismatch');
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:7432/api/workflows/wf%201/backups/a%2F1/verify',
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });

  // -- runJob ---------------------------------------------------------------

  describe('runJob', () => {
    it('should POST to /api/jobs/:id/run', async () => {
      const runResult = { runId: 'run-1' };
      const fetchMock = mockFetch({ json: () => Promise.resolve(runResult) });

      const { result } = renderHook(() => useServiceApi());

      let data: unknown;
      await act(async () => {
        data = await result.current.runJob('1');
      });

      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:7432/api/jobs/1/run',
        expect.objectContaining({ method: 'POST' }),
      );
      expect(data).toEqual(runResult);
    });
  });

  // -- cancelJob ------------------------------------------------------------

  describe('cancelJob', () => {
    it('should POST to /api/jobs/:id/cancel', async () => {
      const fetchMock = mockFetch({ status: 204, json: undefined });

      const { result } = renderHook(() => useServiceApi());

      await act(async () => {
        await result.current.cancelJob('1');
      });

      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:7432/api/jobs/1/cancel',
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });

  // -- fetchRuns ------------------------------------------------------------

  describe('fetchRuns', () => {
    it('should fetch runs from /api/runs', async () => {
      const runs = [{ id: 'run-1', jobId: '1', status: 'success' }];
      mockFetch({ json: () => Promise.resolve(runs) });

      const { result } = renderHook(() => useServiceApi());

      let data: unknown;
      await act(async () => {
        data = await result.current.fetchRuns();
      });

      expect(data).toEqual(runs);
    });

    it('should pass only limit and offset query params (backend-supported)', async () => {
      const fetchMock = mockFetch({ json: () => Promise.resolve([]) });

      const { result } = renderHook(() => useServiceApi());

      await act(async () => {
        await result.current.fetchRuns({ jobId: 'j1', limit: 10, offset: 20 });
      });

      const calledUrl = fetchMock.mock.calls[0]![0] as string;
      // jobId, status, from, to are NOT sent — client-side filtering in LogsPage
      expect(calledUrl).not.toContain('jobId=');
      expect(calledUrl).toContain('limit=10');
      expect(calledUrl).toContain('offset=20');
    });
  });

  // -- fetchRunDetails -------------------------------------------------------

  describe('fetchRunDetails', () => {
    it('should fetch run details with logs from /api/runs/:id', async () => {
      const runWithLogs = {
        data: {
          id: 'run-1',
          jobId: 'job-1',
          status: 'success',
          startedAt: 1709380392000,
          finishedAt: 1709380394000,
          logs: [
            {
              id: 1,
              runId: 'run-1',
              level: 'info',
              message: 'Sync started',
              filePath: null,
              timestamp: 1709380392000,
            },
          ],
        },
      };
      const fetchMock = mockFetch({ json: () => Promise.resolve(runWithLogs) });

      const { result } = renderHook(() => useServiceApi());

      let data: unknown;
      await act(async () => {
        data = await result.current.fetchRunDetails('run-1');
      });

      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:7432/api/runs/run-1',
        expect.objectContaining({ headers: expect.any(Object) }),
      );
      expect((data as { logs: unknown[] }).logs).toHaveLength(1);
    });

    // Review 2026-11-12 #59: the modal needs the totals and can filter.
    it('passes the level filter and returns the totals', async () => {
      const fetchMock = mockFetch({
        json: () =>
          Promise.resolve({
            data: { id: 'run-1', status: 'warning', logs: [] },
            pagination: { limit: 200, offset: 0, total: 4 },
            problemCount: 4,
          }),
      });
      const { result } = renderHook(() => useServiceApi());
      let data: { total?: number; problemCount?: number } | undefined;
      await act(async () => {
        data = await result.current.fetchRunDetails('run-1', {
          limit: 200,
          offset: 0,
          levels: ['warn', 'error'],
        });
      });
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:7432/api/runs/run-1?limit=200&offset=0&level=warn%2Cerror',
        expect.anything(),
      );
      expect(data?.total).toBe(4);
      expect(data?.problemCount).toBe(4);
    });
  });

  // -- fetchSettings / updateSettings ---------------------------------------

  describe('settings', () => {
    it('should fetch settings from /api/settings', async () => {
      const settings = { language: 'de', theme: 'dark' };
      mockFetch({ json: () => Promise.resolve(settings) });

      const { result } = renderHook(() => useServiceApi());

      let data: unknown;
      await act(async () => {
        data = await result.current.fetchSettings();
      });

      expect(data).toEqual(settings);
    });

    it('should PUT to /api/settings', async () => {
      const fetchMock = mockFetch({ status: 204, json: undefined });

      const { result } = renderHook(() => useServiceApi());

      await act(async () => {
        await result.current.updateSettings({ language: 'en' });
      });

      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:7432/api/settings',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ language: 'en' }),
        }),
      );
    });
  });

  describe('allowed roots', () => {
    it('should fetch the allowlist from /api/settings/allowed-roots', async () => {
      const roots = ['C:\\Users\\m\\Documents', 'E:\\T2medBackup'];
      mockFetch({ json: () => Promise.resolve({ data: roots }) });

      const { result } = renderHook(() => useServiceApi());

      let data: unknown;
      await act(async () => {
        data = await result.current.fetchAllowedRoots();
      });

      expect(data).toEqual(roots);
    });

    it('should PUT the full list to /api/settings/allowed-roots', async () => {
      const fetchMock = mockFetch({ status: 204, json: undefined });
      const roots = ['C:\\Users\\m\\Documents', 'E:\\T2medBackup'];

      const { result } = renderHook(() => useServiceApi());

      await act(async () => {
        await result.current.saveAllowedRoots(roots);
      });

      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:7432/api/settings/allowed-roots',
        expect.objectContaining({ method: 'PUT', body: JSON.stringify({ roots }) }),
      );
    });

    it('should POST the path to the check endpoint and return its status', async () => {
      const fetchMock = mockFetch({
        json: () => Promise.resolve({ data: { status: 'not-allowed' } }),
      });

      const { result } = renderHook(() => useServiceApi());

      let status: unknown;
      await act(async () => {
        status = await result.current.checkPathAllowed('E:\\T2medBackup');
      });

      expect(status).toBe('not-allowed');
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:7432/api/settings/allowed-roots/check',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ path: 'E:\\T2medBackup' }),
        }),
      );
    });

    // The check is a convenience, not a gate — the engine enforces the policy
    // regardless. A service hiccup must not block the user from picking a
    // folder, so a failed check reports 'unknown' rather than throwing.
    it('should report unknown instead of throwing when the check request fails', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 500,
          text: () => Promise.resolve('boom'),
        }),
      );

      const { result } = renderHook(() => useServiceApi());

      let status: unknown;
      await act(async () => {
        status = await result.current.checkPathAllowed('E:\\T2medBackup');
      });

      expect(status).toBe('unknown');
    });

    // Guards against a response shape the client does not recognise turning
    // into a warning on a perfectly usable folder. Anything but the three
    // known verdicts means "we do not know".
    it('should report unknown for a status the client does not recognise', async () => {
      mockFetch({ json: () => Promise.resolve({ id: 'job-1' }) });

      const { result } = renderHook(() => useServiceApi());

      let status: unknown;
      await act(async () => {
        status = await result.current.checkPathAllowed('E:\\T2medBackup');
      });

      expect(status).toBe('unknown');
    });

    // Review 2026-11-12 #100: status and access come from ONE request.
    it('checkPath returns status and access from one request', async () => {
      const fetchMock = mockFetch({
        json: () => Promise.resolve({ data: { status: 'allowed', access: 'missing' } }),
      });
      const { result } = renderHook(() => useServiceApi());
      let check: unknown;
      await act(async () => {
        check = await result.current.checkPath('E:\\T2medBackup');
      });
      expect(check).toEqual({ status: 'allowed', access: 'missing' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // Review 2026-11-12 #0: the folder's drive did not reply — the service
    // did not look at the folder at all.
    it('checkPath passes on unreachable', async () => {
      mockFetch({ json: () => Promise.resolve({ data: { status: 'unreachable' } }) });
      const { result } = renderHook(() => useServiceApi());
      let check: unknown;
      await act(async () => {
        check = await result.current.checkPath('M:\\Sicherung');
      });
      expect(check).toEqual({ status: 'unreachable', access: 'unknown' });
    });

    it('checkPath maps unknown or missing fields to unknown', async () => {
      mockFetch({ json: () => Promise.resolve({ data: { status: 'maybe' } }) });
      const { result } = renderHook(() => useServiceApi());
      let check: unknown;
      await act(async () => {
        check = await result.current.checkPath('E:\\T2medBackup');
      });
      expect(check).toEqual({ status: 'unknown', access: 'unknown' });
    });

    it('checkPath reports unknown for both instead of throwing on a failed request', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
      const { result } = renderHook(() => useServiceApi());
      let check: unknown;
      await act(async () => {
        check = await result.current.checkPath('E:\\T2medBackup');
      });
      expect(check).toEqual({ status: 'unknown', access: 'unknown' });
    });

    it('should fetch per-root usage from /api/settings/allowed-roots/usage', async () => {
      const usage = [
        { root: 'E:\\T2medBackup', entities: [{ id: 'j1', name: 'Praxis', kind: 'job' }] },
      ];
      mockFetch({ json: () => Promise.resolve({ data: usage }) });

      const { result } = renderHook(() => useServiceApi());

      let data: unknown;
      await act(async () => {
        data = await result.current.fetchAllowedRootsUsage();
      });

      expect(data).toEqual(usage);
    });
  });

  describe('work folder for archives (0.10.4 §C)', () => {
    it('should GET /api/settings/backup-staging', async () => {
      const info = { stored: null, effective: 'C:\\temp', defaultPath: 'C:\\temp' };
      const fetchMock = mockFetch({ json: () => Promise.resolve({ data: info }) });
      const { result } = renderHook(() => useServiceApi());

      let data: unknown;
      await act(async () => {
        data = await result.current.fetchBackupStaging();
      });

      expect(data).toEqual(info);
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:7432/api/settings/backup-staging',
        expect.anything(),
      );
    });

    it('should refuse a response that is not a work-folder description', async () => {
      mockFetch({ json: () => Promise.resolve({ data: ['C:\\temp'] }) });
      const { result } = renderHook(() => useServiceApi());

      await act(async () => {
        await expect(result.current.fetchBackupStaging()).rejects.toThrow();
      });
    });

    it('should PUT the chosen folder, and null to reset', async () => {
      const fetchMock = mockFetch({ status: 204, json: undefined });
      const { result } = renderHook(() => useServiceApi());

      await act(async () => {
        await result.current.saveBackupStaging('D:\\Arbeitsordner');
        await result.current.saveBackupStaging(null);
      });

      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        'http://127.0.0.1:7432/api/settings/backup-staging',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ path: 'D:\\Arbeitsordner' }),
        }),
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        'http://127.0.0.1:7432/api/settings/backup-staging',
        expect.objectContaining({ method: 'PUT', body: JSON.stringify({ path: null }) }),
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Auth header attachment
// ---------------------------------------------------------------------------

describe('useServiceApi — auth header', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('attaches Authorization header when a token is available', async () => {
    mockAuthToken('test-token-abc');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve([]),
      text: () => Promise.resolve(''),
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useServiceApi());

    await act(async () => {
      await result.current.fetchJobs();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:7432/api/jobs',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer test-token-abc',
        }),
      }),
    );
  });

  it('sends request without Authorization header when no token is available', async () => {
    mockAuthToken(null);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve([]),
      text: () => Promise.resolve(''),
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useServiceApi());

    await act(async () => {
      await result.current.fetchJobs();
    });

    const calledHeaders = (fetchMock.mock.calls[0]![1] as RequestInit).headers as Record<
      string,
      string
    >;
    expect(calledHeaders['Authorization']).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// APP-9 — dedicated e-mail routes (secrets never go through PUT /settings)
// ---------------------------------------------------------------------------

describe('useServiceApi — e-mail settings', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetchEmailConfig GETs /api/settings/email and unwraps data', async () => {
    const fetchMock = mockFetch({
      json: () => Promise.resolve({ data: { smtp_host: 'h', enabled: true } }),
    });
    const { result } = renderHook(() => useServiceApi());
    let cfg: unknown;
    await act(async () => {
      cfg = await result.current.fetchEmailConfig();
    });
    expect(fetchMock.mock.calls[0]![0]).toBe('http://127.0.0.1:7432/api/settings/email');
    expect(cfg).toEqual({ smtp_host: 'h', enabled: true });
  });

  it('saveEmailConfig PUTs the config to /api/settings/email', async () => {
    const fetchMock = mockFetch({ json: () => Promise.resolve({ data: null }) });
    const { result } = renderHook(() => useServiceApi());
    await act(async () => {
      await result.current.saveEmailConfig({
        smtp_host: 'h',
        smtp_port: 587,
        smtp_user: 'u',
        notification_email: 'a@b.cd',
        enabled: true,
      });
    });
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:7432/api/settings/email');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(bodyText(init.body))).toMatchObject({ smtp_port: 587 });
  });

  it('testEmail POSTs /api/settings/test-email and returns the result', async () => {
    const fetchMock = mockFetch({
      json: () => Promise.resolve({ data: { success: false, error: 'nope' } }),
    });
    const { result } = renderHook(() => useServiceApi());
    let res: unknown;
    await act(async () => {
      res = await result.current.testEmail();
    });
    expect(fetchMock.mock.calls[0]![0]).toBe('http://127.0.0.1:7432/api/settings/test-email');
    expect((fetchMock.mock.calls[0]![1] as RequestInit).method).toBe('POST');
    expect(res).toEqual({ success: false, error: 'nope' });
  });
});

// ---------------------------------------------------------------------------
// Review 2026-11-12 #29 — a request that never answers must end
// ---------------------------------------------------------------------------
// A listener that accepts the connection and then says nothing (a service
// that is shutting down, a blocked event loop, a foreign program on the port)
// left the page on its spinner for good: no error, no "Retry".
// ---------------------------------------------------------------------------

describe('useServiceApi — a request that never answers', () => {
  /** A fetch that only ever ends when its signal is aborted. */
  function hangingFetch(): ReturnType<typeof vi.fn> {
    const fn = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        }),
    );
    vi.stubGlobal('fetch', fn);
    return fn;
  }

  /** Settle state of a promise without awaiting it. */
  function track(promise: Promise<unknown>): {
    state: 'pending' | 'resolved' | 'rejected';
    error?: unknown;
  } {
    const tracked: { state: 'pending' | 'resolved' | 'rejected'; error?: unknown } = {
      state: 'pending',
    };
    promise.then(
      () => {
        tracked.state = 'resolved';
      },
      (error: unknown) => {
        tracked.state = 'rejected';
        tracked.error = error;
      },
    );
    return tracked;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    mockAuthToken('tok');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('a read ends after 30 seconds with the code "timeout"', async () => {
    hangingFetch();
    const { result } = renderHook(() => useServiceApi());
    const call = track(result.current.fetchJobs());

    await vi.advanceTimersByTimeAsync(29_000);
    expect(call.state).toBe('pending');

    await vi.advanceTimersByTimeAsync(1_500);
    expect(call.state).toBe('rejected');
    expect(call.error).toBeInstanceOf(ServiceApiError);
    expect((call.error as ServiceApiError).code).toBe('timeout');
    expect((call.error as ServiceApiError).status).toBe(0);
  });

  it('also when the answer starts but its body never arrives', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => ({
        ok: true,
        status: 200,
        json: () =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            });
          }),
      })),
    );
    const { result } = renderHook(() => useServiceApi());
    const call = track(result.current.fetchRuns());

    await vi.advanceTimersByTimeAsync(31_000);
    expect((call.error as ServiceApiError | undefined)?.code).toBe('timeout');
  });

  it('an answer in time is not touched and leaves no timer behind', async () => {
    mockFetch({ json: () => Promise.resolve([{ id: '1' }]) });
    const { result } = renderHook(() => useServiceApi());

    await expect(result.current.fetchJobs()).resolves.toEqual([{ id: '1' }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  // Aborting these would show an error for work the service goes on doing.
  it('does not cut off the comparison or anything that changes data', async () => {
    const fetchMock = hangingFetch();
    const { result } = renderHook(() => useServiceApi());
    const calls = [
      track(result.current.fetchComparePreview('job-1')),
      track(result.current.runJob('job-1')),
      track(result.current.restoreUndoItem('undo-1')),
      track(result.current.updateSettings({ theme: 'dark' })),
    ];

    await vi.advanceTimersByTimeAsync(120_000);

    expect(calls.map((c) => c.state)).toEqual(['pending', 'pending', 'pending', 'pending']);
    for (const [, init] of fetchMock.mock.calls) {
      expect((init as RequestInit | undefined)?.signal?.aborted ?? false).toBe(false);
    }
  });

  // In service mode the token call waits for an identity check. If that
  // never comes back, the request goes out WITHOUT a token (fail closed: the
  // service answers 401) instead of waiting for good.
  it('does not wait for the token for ever, and then sends none', async () => {
    vi.stubGlobal('syncvault', {
      service: { getAuthToken: vi.fn(() => new Promise<string>(() => undefined)) },
    });
    const fetchMock = mockFetch({
      ok: false,
      status: 401,
      text: () => Promise.resolve('{"code":"unauthorized"}'),
    });
    const { result } = renderHook(() => useServiceApi());
    const call = track(result.current.fetchJobs());

    await vi.advanceTimersByTimeAsync(24_000);
    expect(fetchMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const headers = (fetchMock.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    expect(headers['Authorization']).toBeUndefined();
    expect(call.state).toBe('rejected');
    expect((call.error as ServiceApiError).status).toBe(401);
  });
});
