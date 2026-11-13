// ---------------------------------------------------------------------------
// SyncVault — desktop app ↔ Windows Service pairing (SVC-6 / SEC-10)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { IdentityVerdict, PairingRecord } from '@syncvault/service';
import {
  connectToRunningService,
  HEALTH_PROBE_TIMEOUT_MS,
  pairWithService,
  PAIR_HARDEN_FIRST_EXIT,
  PairingFailedError,
  parseWhoamiSid,
  readAdminOwnedHandover,
  type PairingDeps,
  type StoredClient,
} from './service-pairing.js';

const SID = 'S-1-5-21-1-2-3-1001';
const BASE = 'http://127.0.0.1:7432';

function health(mode: string | undefined): Response {
  return new Response(
    JSON.stringify(mode === undefined ? { status: 'ok' } : { status: 'ok', mode }),
    {
      status: 200,
    },
  );
}

function makeDeps(
  over: Partial<PairingDeps> & { verdicts?: Record<string, IdentityVerdict> } = {},
) {
  let stored: StoredClient | null = null;
  const handovers = new Map<string, string>();
  const deps: PairingDeps & { stored: () => StoredClient | null; handovers: Map<string, string> } =
    {
      fetch: vi.fn(async () => health('service')),
      verify: async (_b, clientId) => over.verdicts?.[clientId] ?? 'verified',
      parseRecord: (raw: string): PairingRecord | null => {
        try {
          return JSON.parse(raw) as PairingRecord;
        } catch {
          return null;
        }
      },
      readStoredClient: async () => stored,
      storeClient: async (c) => {
        stored = c;
      },
      forgetStoredClient: async () => {
        stored = null;
      },
      currentUserSid: async () => SID,
      readHandover: async (sid) => handovers.get(sid) ?? null,
      deleteHandover: async (sid) => {
        handovers.delete(sid);
      },
      runElevatedPair: async () => 0,
      stored: () => stored,
      handovers,
      ...over,
    };
  return deps;
}

describe('connectToRunningService', () => {
  it('refuses to adopt another desktop app instance — its database is not ours', async () => {
    const deps = makeDeps({ fetch: (async () => health('app')) as unknown as typeof fetch });
    expect(await connectToRunningService(BASE, deps)).toEqual({
      state: 'foreign',
      reason: 'app-instance',
    });
  });

  it('treats a listener without a mode as an app instance, not the service', async () => {
    const deps = makeDeps({ fetch: (async () => health(undefined)) as unknown as typeof fetch });
    expect((await connectToRunningService(BASE, deps)).state).toBe('foreign');
  });

  it('asks for pairing when the user has no client token yet', async () => {
    expect(await connectToRunningService(BASE, makeDeps())).toEqual({ state: 'needs-pairing' });
  });

  // Fix run 5: under LocalSystem the service refuses every client token
  // (401 harden-first). A verified challenge must not make the link
  // 'paired' there — every request would fail. needs-pairing leads to the
  // notice ("Jetzt härten"), the supervisor keeps retrying, and the stored
  // token is used again once the service runs as the virtual account.
  it('is needs-pairing, keeping the stored client and hand-over, while the service runs as LocalSystem', async () => {
    const verify = vi.fn(async (): Promise<IdentityVerdict> => 'verified');
    const deps = makeDeps({
      verify,
      fetch: (async () =>
        new Response(
          JSON.stringify({ status: 'ok', mode: 'service', serviceAccount: 'localsystem' }),
          { status: 200 },
        )) as unknown as typeof fetch,
    });
    await deps.storeClient({ clientId: 'c1', token: 'tok' });
    deps.handovers.set(SID, JSON.stringify({ clientId: 'c2', token: 't2' }));
    expect(await connectToRunningService(BASE, deps)).toEqual({ state: 'needs-pairing' });
    expect(verify).not.toHaveBeenCalled();
    expect(deps.stored()).toEqual({ clientId: 'c1', token: 'tok' });
    expect(deps.handovers.has(SID)).toBe(true);
  });

  it('uses the stored client token only after the service proved itself', async () => {
    const deps = makeDeps();
    await deps.storeClient({ clientId: 'c1', token: 'tok' });
    expect(await connectToRunningService(BASE, deps)).toEqual({
      state: 'paired',
      clientId: 'c1',
      token: 'tok',
    });
  });

  it('never hands the token to a listener that fails the challenge (port squatter)', async () => {
    const deps = makeDeps({ verdicts: { c1: 'mismatch' } });
    await deps.storeClient({ clientId: 'c1', token: 'tok' });
    const link = await connectToRunningService(BASE, deps);
    expect(link).toEqual({ state: 'foreign', reason: 'identity-mismatch' });
    expect(link).not.toHaveProperty('token');
  });

  // Review 2026-11-12 #61: a hand-over record the listener cannot prove is
  // the same distrust as a stored one — never the friendlier "other session".
  it('names a failed challenge for a hand-over record an identity mismatch', async () => {
    const deps = makeDeps({ verdicts: { fresh: 'mismatch' } });
    deps.handovers.set(SID, JSON.stringify({ clientId: 'fresh', token: 't', createdAt: 'x' }));
    expect(await connectToRunningService(BASE, deps)).toEqual({
      state: 'foreign',
      reason: 'identity-mismatch',
    });
  });

  // Review 2026-11-12 #17: a listener that accepts and never answers must not
  // hold the whole start (waitReady, the link, the token) for minutes.
  describe('a listener that never answers', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    function hangingFetch(): typeof fetch {
      return vi.fn(
        (_input: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (!signal) return; // no signal: hangs forever (the defect)
            signal.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      );
    }

    it('is unreachable after the probe timeout, and no token is read', async () => {
      const readStoredClient = vi.fn(async () => null);
      const verify = vi.fn(async (): Promise<IdentityVerdict> => 'verified');
      const deps = makeDeps({ fetch: hangingFetch(), readStoredClient, verify });
      const settled = vi.fn();
      void connectToRunningService(BASE, deps).then(settled);
      await vi.advanceTimersByTimeAsync(HEALTH_PROBE_TIMEOUT_MS - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledWith({ state: 'unreachable' });
      expect(readStoredClient).not.toHaveBeenCalled();
      expect(verify).not.toHaveBeenCalled();
    });

    it('is unreachable when the headers arrive but the body never does', async () => {
      const fetchImpl = vi.fn(async (_input: unknown, init?: RequestInit) => {
        const res = new Response('', { status: 200 });
        Object.defineProperty(res, 'json', {
          value: () =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
            }),
        });
        return res;
      }) as unknown as typeof fetch;
      const settled = vi.fn();
      void connectToRunningService(BASE, makeDeps({ fetch: fetchImpl })).then(settled);
      await vi.advanceTimersByTimeAsync(HEALTH_PROBE_TIMEOUT_MS);
      expect(settled).toHaveBeenCalledWith({ state: 'unreachable' });
    });
  });

  it('keeps the stored client when the challenge could not be asked', async () => {
    const forgetStoredClient = vi.fn(async () => undefined);
    const deps = makeDeps({ verdicts: { c1: 'unreachable' }, forgetStoredClient });
    await deps.storeClient({ clientId: 'c1', token: 'tok' });
    expect(await connectToRunningService(BASE, deps)).toEqual({ state: 'unreachable' });
    expect(forgetStoredClient).not.toHaveBeenCalled();
  });

  it('drops a revoked client and picks up a fresh hand-over', async () => {
    const deps = makeDeps({ verdicts: { old: 'unknown-client' } });
    await deps.storeClient({ clientId: 'old', token: 'old-tok' });
    deps.handovers.set(SID, JSON.stringify({ clientId: 'new', token: 'new-tok', createdAt: 'x' }));
    expect(await connectToRunningService(BASE, deps)).toEqual({
      state: 'paired',
      clientId: 'new',
      token: 'new-tok',
    });
    expect(deps.stored()).toEqual({ clientId: 'new', token: 'new-tok' });
    // The plaintext hand-over file is gone once the encrypted copy exists.
    expect(deps.handovers.has(SID)).toBe(false);
  });
});

describe('pairWithService', () => {
  it('runs the elevated pairing for THIS user and connects with the result', async () => {
    const deps = makeDeps();
    const run = vi.fn(async (sid: string) => {
      deps.handovers.set(sid, JSON.stringify({ clientId: 'c9', token: 't9', createdAt: 'x' }));
      return 0;
    });
    deps.runElevatedPair = run;
    expect(await pairWithService(BASE, deps)).toEqual({
      state: 'paired',
      clientId: 'c9',
      token: 't9',
    });
    expect(run).toHaveBeenCalledWith(SID);
  });

  // Review 2026-11-12 #1: pairing a LocalSystem service is refused — no UAC
  // prompt for something the service refuses anyway.
  it('asks for no consent while the service runs as LocalSystem', async () => {
    const run = vi.fn(async () => 0);
    const deps = makeDeps({
      runElevatedPair: run,
      fetch: (async () =>
        new Response(
          JSON.stringify({ status: 'ok', mode: 'service', serviceAccount: 'localsystem' }),
          { status: 200 },
        )) as unknown as typeof fetch,
    });
    const err = await pairWithService(BASE, deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PairingFailedError);
    expect((err as PairingFailedError).exitCode).toBe(PAIR_HARDEN_FIRST_EXIT);
    expect(run).not.toHaveBeenCalled();
  });

  it('reports a declined UAC prompt instead of pretending', async () => {
    const deps = makeDeps({ runElevatedPair: async () => 1223 });
    await expect(pairWithService(BASE, deps)).rejects.toBeInstanceOf(PairingFailedError);
  });
});

describe('parseWhoamiSid', () => {
  it('reads the SID out of whoami /user /fo csv /nh', () => {
    expect(parseWhoamiSid('"desktop-1\\\\manuel","S-1-5-21-111-222-333-1001"\r\n')).toBe(
      'S-1-5-21-111-222-333-1001',
    );
    expect(parseWhoamiSid('garbage')).toBeNull();
  });
});

describe('parseWhoamiSid — Microsoft Entra ID', () => {
  it('reads an Entra ID (S-1-12-1-…) user SID', () => {
    expect(parseWhoamiSid('"azuread\\\\manuel","S-1-12-1-111-222-333-444"')).toBe(
      'S-1-12-1-111-222-333-444',
    );
  });
});

// F-app: the hand-over file is trusted only when an administrator (or the
// service) wrote it. A standard user could create %ProgramData%\SyncVault-
// pairing before the first `service pair` and plant a record there.
describe('readAdminOwnedHandover', () => {
  const FILE = 'C:\\ProgramData\\SyncVault-pairing\\' + SID + '.json';

  it.each([['S-1-5-18'], ['S-1-5-32-544']])('reads a file owned by %s', async (owner) => {
    const readOwnedFile = vi.fn(async () => ({ owner, content: '{"clientId":"c"}' }));
    await expect(readAdminOwnedHandover(FILE, { readOwnedFile })).resolves.toBe('{"clientId":"c"}');
    expect(readOwnedFile).toHaveBeenCalledWith(FILE);
  });

  // Security review 2026-10-04: owner and content come from ONE read (one
  // open handle) — a separate owner check followed by a read by path could
  // be raced by swapping the file in between.
  it('refuses content whose owner is not SYSTEM/Administrators', async () => {
    await expect(
      readAdminOwnedHandover(FILE, {
        readOwnedFile: async () => ({ owner: 'S-1-5-21-1-2-3-1001', content: 'planted' }),
      }),
    ).resolves.toBeNull();
  });

  it('is null when the file does not exist or cannot be read', async () => {
    await expect(
      readAdminOwnedHandover(FILE, { readOwnedFile: async () => null }),
    ).resolves.toBeNull();
    await expect(
      readAdminOwnedHandover(FILE, {
        readOwnedFile: async () => {
          throw new Error('powershell failed');
        },
      }),
    ).resolves.toBeNull();
  });
});
