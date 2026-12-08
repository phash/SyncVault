import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  createRootProber,
  probePolicyRoots,
  probeUnlessAborted,
  volumeRootOf,
  RootUnreachableError,
  ROOT_UNREACHABLE_CODE,
} from './root-reachability.js';

const win = path.win32;

function errno(code: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(code);
  err.code = code;
  return err;
}

describe('root reachability (review 2026-11-12 #0)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reduces a path to its volume root', () => {
    expect(volumeRootOf('M:\\backup\\2026', win)).toBe('M:\\');
    expect(volumeRootOf('m:\\backup', win)).toBe('M:\\');
    expect(volumeRootOf('/home/user/docs', path.posix)).toBe('/');
  });

  it('asks each volume once, however many paths lie on it', async () => {
    const stat = vi.fn(async (_p: string): Promise<void> => undefined);
    const probe = createRootProber({ stat, pathApi: win });

    const result = await probe(['M:\\a', 'M:\\b\\c', 'm:\\d', 'D:\\x']);

    expect(stat.mock.calls.map((c) => c[0]).sort()).toEqual(['D:\\', 'M:\\']);
    expect(result.unreachable).toEqual([]);
    expect(result.isReachable('M:\\anything')).toBe(true);
  });

  it('treats a missing subfolder on an answering volume as reachable', async () => {
    // Only the volume root is asked: a destination that does not exist yet
    // is the normal state before the first run.
    const stat = vi.fn(async (p: string) => {
      if (p !== 'D:\\') throw errno('ENOENT');
    });
    const probe = createRootProber({ stat, pathApi: win });

    const result = await probe(['D:\\not\\there\\yet']);

    expect(result.isReachable('D:\\not\\there\\yet')).toBe(true);
  });

  it('reports a volume whose root cannot be read as unreachable', async () => {
    vi.useFakeTimers();
    const stat = vi.fn(async (p: string) => {
      if (p === 'M:\\') throw errno('ENOENT');
    });
    const probe = createRootProber({ stat, pathApi: win });

    const pending = probe(['D:\\data', 'M:\\backup']);
    // #86: asked again until the timeout before it counts as gone.
    await vi.advanceTimersByTimeAsync(30_000);
    const result = await pending;

    expect(result.unreachable).toEqual(['M:\\']);
    expect(result.isReachable('M:\\backup')).toBe(false);
    expect(result.isReachable('D:\\data')).toBe(true);
  });

  it('counts a volume that answers "access denied" as reachable', async () => {
    // It answered: the policy call behind the probe will not block on it.
    const stat = vi.fn(async () => {
      throw errno('EACCES');
    });
    const probe = createRootProber({ stat, pathApi: win });

    expect((await probe(['D:\\data'])).unreachable).toEqual([]);
  });

  it('gives up on a volume that does not answer within the timeout', async () => {
    vi.useFakeTimers();
    const stat = vi.fn(() => new Promise<void>(() => undefined));
    const probe = createRootProber({ stat, pathApi: win, timeoutMs: 5000 });

    let settled = false;
    const pending = probe(['M:\\backup']).then((r) => {
      settled = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2);

    expect((await pending).unreachable).toEqual(['M:\\']);
  });

  // Review 2026-11-12 #185: a SystemShutdown job asks with a short budget, so
  // the quit deadline is spent on the sync, not on waking a NAS.
  it('a request may shorten the wait, never lengthen it', async () => {
    vi.useFakeTimers();
    const stat = vi.fn(() => new Promise<void>(() => undefined));
    const probe = createRootProber({ stat, pathApi: win, timeoutMs: 30_000 });

    let settled = false;
    const pending = probe(['M:\\backup'], { timeoutMs: 5000 }).then((r) => {
      settled = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect((await pending).unreachable).toEqual(['M:\\']);

    let longSettled = false;
    const long = probe(['N:\\x'], { timeoutMs: 60_000 }).then((r) => {
      longSettled = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(30_001);
    expect(longSettled).toBe(true);
    expect((await long).unreachable).toEqual(['N:\\']);
  });

  it('never starts a second request for a volume that has not answered yet', async () => {
    // A dead drive holds one thread-pool thread, not one per run.
    vi.useFakeTimers();
    let release: () => void = () => undefined;
    const stat = vi.fn(async (_p: string): Promise<void> => undefined);
    stat.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const probe = createRootProber({ stat, pathApi: win, timeoutMs: 1000 });

    const first = probe(['M:\\a']);
    const second = probe(['M:\\b']);
    await vi.advanceTimersByTimeAsync(1001);
    expect((await first).unreachable).toEqual(['M:\\']);
    expect((await second).unreachable).toEqual(['M:\\']);
    const third = probe(['M:\\c']);
    expect(stat).toHaveBeenCalledTimes(1);

    // Once it answers, the next probe asks again.
    release();
    expect((await third).unreachable).toEqual([]);
    await probe(['M:\\d']);
    expect(stat).toHaveBeenCalledTimes(2);
  });

  // Review 2026-11-12 #86: on resume from sleep, a late cron slot fires at
  // once — while Wi-Fi and the SMB redirector are still coming up, so the
  // stat of M:\\ fails at once. That fast failure counted as final.
  describe('a volume that fails fast is asked again until the timeout (#86)', () => {
    it('answers reachable once the drive comes up within the budget', async () => {
      vi.useFakeTimers();
      const stat = vi.fn(async (_p: string): Promise<void> => undefined);
      stat.mockRejectedValueOnce(errno('ENOENT')).mockRejectedValueOnce(errno('UNKNOWN'));
      const probe = createRootProber({
        stat,
        pathApi: win,
        timeoutMs: 30_000,
        retryIntervalMs: 2_000,
      });

      const pending = probe(['M:\\x']);
      await vi.advanceTimersByTimeAsync(4_000);
      const result = await pending;

      expect(result.unreachable).toEqual([]);
      expect(result.isReachable('M:\\x')).toBe(true);
      expect(stat).toHaveBeenCalledTimes(3);
    });

    it('gives up only when the timeout has passed, and asks no more after it', async () => {
      vi.useFakeTimers();
      const stat = vi.fn(async (): Promise<void> => {
        throw errno('ENOENT');
      });
      const probe = createRootProber({
        stat,
        pathApi: win,
        timeoutMs: 30_000,
        retryIntervalMs: 2_000,
      });

      let settled = false;
      const pending = probe(['M:\\x']).then((r) => {
        settled = true;
        return r;
      });
      await vi.advanceTimersByTimeAsync(29_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_001);
      expect((await pending).unreachable).toEqual(['M:\\']);
      const calls = stat.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(stat.mock.calls.length).toBe(calls);
    });

    it('does not ask again after "access denied"', async () => {
      const stat = vi.fn(async (): Promise<void> => {
        throw errno('EACCES');
      });
      const probe = createRootProber({ stat, pathApi: win });

      expect((await probe(['M:\\x'])).unreachable).toEqual([]);
      expect(stat).toHaveBeenCalledTimes(1);
    });

    it('two probes during the retries share one sequence of requests', async () => {
      vi.useFakeTimers();
      const stat = vi.fn(async (_p: string): Promise<void> => undefined);
      stat.mockRejectedValueOnce(errno('ENOENT'));
      const probe = createRootProber({ stat, pathApi: win, retryIntervalMs: 2_000 });

      const first = probe(['M:\\a']);
      const second = probe(['M:\\b']);
      await vi.advanceTimersByTimeAsync(2_000);

      expect((await first).unreachable).toEqual([]);
      expect((await second).unreachable).toEqual([]);
      expect(stat).toHaveBeenCalledTimes(2);
    });

    it('a cancel stops waiting during the retries', async () => {
      vi.useFakeTimers();
      const stat = vi.fn(async (): Promise<void> => {
        throw errno('ENOENT');
      });
      const probe = createRootProber({ stat, pathApi: win });
      const controller = new AbortController();

      const waiting = probeUnlessAborted(probe, ['M:\\x'], controller.signal);
      await vi.advanceTimersByTimeAsync(3_000);
      controller.abort();
      await expect(waiting).resolves.toBeUndefined();
    });
  });

  // Review 2026-11-12 #87: an allowlisted folder on a dead NAS that no step
  // of this run uses held every run for the full 30 s.
  describe('optional volumes get a short wait (#87)', () => {
    const silentM = (p: string): Promise<void> =>
      p === 'M:\\' ? new Promise<void>(() => undefined) : Promise.resolve();

    it('settles after the short timeout when only an optional volume is silent', async () => {
      vi.useFakeTimers();
      const probe = createRootProber({
        stat: vi.fn(silentM),
        pathApi: win,
        optionalTimeoutMs: 2_000,
      });

      let settled = false;
      const pending = probe(['C:\\a'], { optional: ['M:\\granted'] }).then((r) => {
        settled = true;
        return r;
      });
      await vi.advanceTimersByTimeAsync(2_001);
      expect(settled).toBe(true);
      const result = await pending;
      expect(result.unreachable).toEqual(['M:\\']);
      expect(result.isReachable('C:\\a')).toBe(true);
      expect(result.isReachable('M:\\granted')).toBe(false);
    });

    it('a volume that is also required gets the full timeout', async () => {
      vi.useFakeTimers();
      const probe = createRootProber({
        stat: vi.fn(silentM),
        pathApi: win,
        timeoutMs: 30_000,
        optionalTimeoutMs: 2_000,
      });

      let settled = false;
      const pending = probe(['M:\\backup'], { optional: ['M:\\granted'] }).then((r) => {
        settled = true;
        return r;
      });
      await vi.advanceTimersByTimeAsync(2_001);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(28_000);
      expect((await pending).unreachable).toEqual(['M:\\']);
    });

    it('a required probe joining an optional request still waits the full timeout', async () => {
      vi.useFakeTimers();
      let answer: () => void = () => undefined;
      const stat = vi.fn((p: string): Promise<void> => {
        if (p !== 'M:\\') return Promise.resolve();
        return new Promise<void>((resolve) => {
          answer = resolve;
        });
      });
      const probe = createRootProber({
        stat,
        pathApi: win,
        timeoutMs: 30_000,
        optionalTimeoutMs: 2_000,
      });

      void probe([], { optional: ['M:\\granted'] });
      const required = probe(['M:\\backup']);
      await vi.advanceTimersByTimeAsync(10_000);
      answer();
      expect((await required).unreachable).toEqual([]);
    });

    it('remembers a silent optional volume for a while, never for a required one', async () => {
      vi.useFakeTimers();
      const stat = vi.fn(silentM);
      const probe = createRootProber({
        stat,
        pathApi: win,
        timeoutMs: 30_000,
        optionalTimeoutMs: 2_000,
      });

      const first = probe(['C:\\a'], { optional: ['M:\\granted'] });
      await vi.advanceTimersByTimeAsync(2_001);
      expect((await first).unreachable).toEqual(['M:\\']);

      // Answered at once from memory: nothing to wait for.
      let settled = false;
      const again = probe(['C:\\a'], { optional: ['M:\\granted'] }).then((r) => {
        settled = true;
        return r;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(true);
      expect((await again).unreachable).toEqual(['M:\\']);

      // A run whose own folder is on M:\\ still gets the full wait.
      let requiredSettled = false;
      void probe(['M:\\backup']).then(() => {
        requiredSettled = true;
      });
      await vi.advanceTimersByTimeAsync(2_001);
      expect(requiredSettled).toBe(false);
    });
  });

  it('carries a stable code in its error', () => {
    const err = new RootUnreachableError('M:\\');
    expect(err.code).toBe(ROOT_UNREACHABLE_CODE);
    expect(err.message).toContain('M:\\');
    expect(err.message).toContain(ROOT_UNREACHABLE_CODE);
  });
});

// Review 2026-11-12 #0 (routes): the folder check, the allowlist grant and
// the job / Sicherung save ask the drives before the synchronous policy call.
// There the question is only "would realpath block?" — a root that fails at
// once (an unplugged USB drive) fails the realpath at once too, so it must not
// wait out the #86 retries and turn a save into a 409.
describe('anyReply prober (#0, routes)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts a root that fails at once as answering, without asking again', async () => {
    const stat = vi.fn(async () => {
      throw errno('ENOENT');
    });
    const probe = createRootProber({ stat, pathApi: win, anyReply: true });

    const result = await probe(['E:\\usb\\backup']);

    expect(result.unreachable).toEqual([]);
    expect(stat).toHaveBeenCalledTimes(1);
  });

  it('still reports a root that does not answer in time', async () => {
    vi.useFakeTimers();
    const stat = vi.fn((p: string) =>
      p === 'M:\\' ? new Promise<void>(() => undefined) : Promise.resolve(),
    );
    const probe = createRootProber({ stat, pathApi: win, anyReply: true });

    const pending = probe(['M:\\nas', 'D:\\data'], { timeoutMs: 5_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;

    expect(result.unreachable).toEqual(['M:\\']);
    expect(result.isReachable('D:\\data')).toBe(true);
  });

  it('is exported as the routes’ default prober', () => {
    expect(typeof probePolicyRoots).toBe('function');
  });
});

describe('probeUnlessAborted', () => {
  it('stops waiting for a silent drive when the run is cancelled', async () => {
    const controller = new AbortController();
    const waiting = probeUnlessAborted(
      () => new Promise(() => undefined),
      ['M:\\'],
      controller.signal,
    );
    controller.abort();
    await expect(waiting).resolves.toBeUndefined();
  });

  it('passes the answer through while the run goes on', async () => {
    const answer = { unreachable: [], isReachable: (): boolean => true };
    await expect(
      probeUnlessAborted(() => Promise.resolve(answer), ['M:\\'], new AbortController().signal),
    ).resolves.toBe(answer);
  });
});

// WP10 / SEC-7: a network share is contacted only when the allowlist names it
// (`optional`) — a registered share. Any other UNC volume is left to the
// policy, which refuses it lexically without I/O; asking it here would make
// the machine account authenticate against whatever server a job names.
describe('UNC volumes (WP10)', () => {
  it('asks a share only when the allowlist names it', async () => {
    const stat = vi.fn(async (_p: string): Promise<void> => undefined);
    const probe = createRootProber({ stat, pathApi: win, uncConnected: () => true });

    const result = await probe(['\\\\nas\\backup\\praxis', '\\\\evil\\loot\\x', 'D:\\x'], {
      optional: ['\\\\NAS\\Backup'],
    });

    expect(stat.mock.calls.map((c) => c[0]).sort()).toEqual(['D:\\', '\\\\NAS\\BACKUP\\']);
    expect(result.isReachable('\\\\evil\\loot\\x')).toBe(true);
  });

  it('never asks a share when nothing is allowlisted', async () => {
    const stat = vi.fn(async (_p: string): Promise<void> => undefined);
    const probe = createRootProber({ stat, pathApi: win });
    await probe(['\\\\evil\\loot\\x']);
    expect(stat).not.toHaveBeenCalled();
  });

  // WP10 10c: even a registered share is asked only once THIS process has
  // connected it with its credentials — a stat before that is the machine
  // account's NTLM logon at the server.
  it('never asks a registered share that is not connected (left to the run, counts as reachable)', async () => {
    const stat = vi.fn(async (_p: string): Promise<void> => undefined);
    const probe = createRootProber({ stat, pathApi: win, uncConnected: () => false });
    const result = await probe(['\\\\nas\\backup\\praxis', 'D:\\x'], {
      optional: ['\\\\NAS\\Backup', '\\\\nas\\other'],
    });
    expect(stat.mock.calls.map((c) => c[0])).toEqual(['D:\\']);
    expect(result.isReachable('\\\\nas\\backup\\praxis')).toBe(true);
  });

  it('asks the gate with the share volume', async () => {
    const stat = vi.fn(async (_p: string): Promise<void> => undefined);
    const uncConnected = vi.fn((p: string) => p.toLowerCase().startsWith('\\\\nas\\backup'));
    const probe = createRootProber({ stat, pathApi: win, uncConnected });
    await probe(['\\\\nas\\backup\\praxis', '\\\\nas\\other\\x'], {
      optional: ['\\\\NAS\\Backup', '\\\\nas\\other'],
    });
    expect(stat.mock.calls.map((c) => c[0])).toEqual(['\\\\NAS\\BACKUP\\']);
  });
});
