import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  createRootProber,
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
    const stat = vi.fn(async (p: string) => {
      if (p === 'M:\\') throw errno('ENOENT');
    });
    const probe = createRootProber({ stat, pathApi: win });

    const result = await probe(['D:\\data', 'M:\\backup']);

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

  it('carries a stable code in its error', () => {
    const err = new RootUnreachableError('M:\\');
    expect(err.code).toBe(ROOT_UNREACHABLE_CODE);
    expect(err.message).toContain('M:\\');
    expect(err.message).toContain(ROOT_UNREACHABLE_CODE);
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
