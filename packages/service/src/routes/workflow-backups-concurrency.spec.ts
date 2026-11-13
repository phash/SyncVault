// ---------------------------------------------------------------------------
// SyncVault — backup-history fan-out test (M4)
// ---------------------------------------------------------------------------
// Its own file because it mocks `node:fs`'s `promises.stat`, and that must
// not leak into the rest of `workflow-routes.spec.ts`.
//
// What it pins: the route resolves `exists` with a BOUNDED number of
// `fs.promises.stat` calls in flight (`access` before #98). It runs on the
// libuv threadpool — four threads by default, and nothing in this repo raises
// `UV_THREADPOOL_SIZE` — so the previous `Promise.all(rows.map(…))` fired one
// stat per row at once. Against an offline SMB share, which is exactly what
// this product tells users to point a Sicherung at, four of those hold the
// whole pool for the network-stat timeout and every other async `fs`, `dns`
// and `crypto` operation in the process queues behind them, a running backup
// included.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const probe = vi.hoisted(() => ({ inFlight: 0, peak: 0, calls: 0, delayMs: 5, hang: false }));

vi.mock('node:fs', async (importOriginal) => {
  // Node's builtin namespace carries a `default` export at runtime that the
  // `typeof import('node:fs')` type omits; the mock forwards it unchanged.
  const actual = await importOriginal<
    typeof import('node:fs') & { default: typeof import('node:fs') }
  >();
  return {
    ...actual,
    default: actual.default,
    promises: {
      ...actual.promises,
      // Review 2026-11-12 #98: the route stats the artifact (its size is
      // compared with the ledger) — before, it called `access`.
      stat: async (
        ...args: Parameters<typeof actual.promises.stat>
      ): ReturnType<typeof actual.promises.stat> => {
        probe.calls += 1;
        probe.inFlight += 1;
        probe.peak = Math.max(probe.peak, probe.inFlight);
        try {
          // Long enough that every task the route starts overlaps with the
          // others — a stand-in for the offline share, minus the wait. With
          // `hang` (the dead NAS) the delay outlasts the route's deadline;
          // the real answer that follows is then ignored by the route, so
          // the test process still exits.
          await new Promise((resolve) => setTimeout(resolve, probe.delayMs));
          return await actual.promises.stat(...args);
        } finally {
          probe.inFlight -= 1;
        }
      },
    },
  };
});

const { createTestServer } = await import('../test-helpers.js');
const {
  BACKUP_HISTORY_STAT_CONCURRENCY,
  BACKUP_HISTORY_MAX_LIMIT,
  BACKUP_HISTORY_STAT_TIMEOUT_MS,
} = await import('../constants.js');
const path = (await import('node:path')).default;
const os = (await import('node:os')).default;
const fsSync = (await import('node:fs')).default;

type Server = Awaited<ReturnType<typeof createTestServer>>;

describe('GET /workflows/:id/backups — fan-out (M4)', () => {
  let app: Server;
  let tmp: string;

  beforeEach(async () => {
    probe.inFlight = 0;
    probe.peak = 0;
    probe.calls = 0;
    probe.delayMs = 5;
    probe.hang = false;
    tmp = fsSync.mkdtempSync(path.join(os.tmpdir(), 'sv-backups-conc-'));
    app = await createTestServer();
    for (let i = 0; i < BACKUP_HISTORY_MAX_LIMIT; i++) {
      app.repos.backupArtifacts.insert({
        id: `row-${i}`,
        workflowId: 'wf-conc',
        runId: 'r',
        path: path.join(tmp, `row-${i}.7z`),
        kind: 'archive',
        namePrefix: 'sich_',
        destDir: tmp,
        size: 1,
        createdAt: i,
      });
    }
  });

  afterEach(async () => {
    await app.close();
    fsSync.rmSync(tmp, { recursive: true, force: true });
  });

  it('never has more than BACKUP_HISTORY_STAT_CONCURRENCY stats in flight', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/workflows/wf-conc/backups' });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ data: unknown[] }>().data.length).toBe(BACKUP_HISTORY_MAX_LIMIT);

    // Every row was checked...
    expect(probe.calls).toBe(BACKUP_HISTORY_MAX_LIMIT);
    // ...but never all at once. Reverting to `Promise.all(rows.map(…))` makes
    // this peak at BACKUP_HISTORY_MAX_LIMIT.
    expect(probe.peak).toBeLessThanOrEqual(BACKUP_HISTORY_STAT_CONCURRENCY);
    // And the work really was overlapped, not serialised.
    expect(probe.peak).toBeGreaterThan(1);
  });
});

// ---------------------------------------------------------------------------
// M4, second round
// ---------------------------------------------------------------------------
// Two things the first round left open, both stated in the finding and
// neither implemented:
//
//   * the bound was PER REQUEST. `RATE_LIMIT_BACKUP_HISTORY_MAX` allows 30
//     requests inside one second, so thirty bounds of four were 120
//     concurrent `access()` calls against a four-thread libuv pool.
//   * there was no per-row deadline, so a 25-row page against a dead NAS
//     held the request open for as long as the OS took to give up.
// ---------------------------------------------------------------------------

describe('GET /workflows/:id/backups — process-wide fan-out (M4)', () => {
  let app: Server;
  let tmp: string;

  beforeEach(async () => {
    probe.inFlight = 0;
    probe.peak = 0;
    probe.calls = 0;
    probe.delayMs = 5;
    probe.hang = false;
    tmp = fsSync.mkdtempSync(path.join(os.tmpdir(), 'sv-backups-conc2-'));
    app = await createTestServer();
    for (let i = 0; i < BACKUP_HISTORY_MAX_LIMIT; i++) {
      app.repos.backupArtifacts.insert({
        id: `row-${i}`,
        workflowId: 'wf-many',
        runId: 'r',
        path: path.join(tmp, `row-${i}.7z`),
        kind: 'archive',
        namePrefix: 'sich_',
        destDir: tmp,
        size: 1,
        createdAt: i,
      });
    }
  });

  afterEach(async () => {
    await app.close();
    fsSync.rmSync(tmp, { recursive: true, force: true });
  });

  it('bounds the stats across CONCURRENT requests, not just within one', async () => {
    const responses = await Promise.all(
      Array.from({ length: 4 }, () =>
        app.inject({ method: 'GET', url: '/api/workflows/wf-many/backups' }),
      ),
    );
    for (const res of responses) expect(res.statusCode).toBe(200);

    expect(probe.calls).toBe(4 * BACKUP_HISTORY_MAX_LIMIT);
    // Without the module-level gate this peaks at 4 × the per-request width.
    expect(probe.peak).toBeLessThanOrEqual(BACKUP_HISTORY_STAT_CONCURRENCY);
  });

  it('answers "not checkable" instead of hanging on a dead destination', async () => {
    probe.hang = true;
    probe.delayMs = BACKUP_HISTORY_STAT_TIMEOUT_MS * 4;

    const started = Date.now();
    const res = await app.inject({ method: 'GET', url: '/api/workflows/wf-many/backups' });
    const elapsed = Date.now() - started;

    expect(res.statusCode).toBe(200);
    const { data } = res.json<{ data: Array<{ exists: boolean | null }> }>();
    expect(data).toHaveLength(BACKUP_HISTORY_MAX_LIMIT);
    // `null`, never `false`: a slow share is not evidence that the user's
    // backup is gone, and saying so would be a confident wrong answer.
    for (const row of data) expect(row.exists).toBeNull();
    // The deadline covers waiting for the gate too — otherwise every row past
    // the first `BACKUP_HISTORY_STAT_CONCURRENCY` would queue behind the full
    // stall before its own clock even started.
    expect(elapsed).toBeLessThan(BACKUP_HISTORY_STAT_TIMEOUT_MS * 3);
  }, 30_000);
});
