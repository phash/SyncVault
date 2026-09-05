// ---------------------------------------------------------------------------
// SyncVault — backup-history fan-out test (M4)
// ---------------------------------------------------------------------------
// Its own file because it mocks `node:fs`'s `promises.access`, and that must
// not leak into the rest of `workflow-routes.spec.ts`.
//
// What it pins: the route resolves `exists` with a BOUNDED number of
// `fs.promises.access` calls in flight. `fs.promises.access` runs on the
// libuv threadpool — four threads by default, and nothing in this repo raises
// `UV_THREADPOOL_SIZE` — so the previous `Promise.all(rows.map(…))` fired one
// stat per row at once. Against an offline SMB share, which is exactly what
// this product tells users to point a Sicherung at, four of those hold the
// whole pool for the network-stat timeout and every other async `fs`, `dns`
// and `crypto` operation in the process queues behind them, a running backup
// included.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const probe = vi.hoisted(() => ({ inFlight: 0, peak: 0, calls: 0 }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: actual.default,
    promises: {
      ...actual.promises,
      access: async (...args: Parameters<typeof actual.promises.access>): Promise<void> => {
        probe.calls += 1;
        probe.inFlight += 1;
        probe.peak = Math.max(probe.peak, probe.inFlight);
        try {
          // Long enough that every task the route starts overlaps with the
          // others — a stand-in for the offline share, minus the wait.
          await new Promise((resolve) => setTimeout(resolve, 5));
          return await actual.promises.access(...args);
        } finally {
          probe.inFlight -= 1;
        }
      },
    },
  };
});

const { createTestServer } = await import('../test-helpers.js');
const { BACKUP_HISTORY_STAT_CONCURRENCY, BACKUP_HISTORY_MAX_LIMIT } =
  await import('../constants.js');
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
