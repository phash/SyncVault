// ---------------------------------------------------------------------------
// watchableRoot / watchSourceRoots — no watcher onto a network share (review A2)
// ---------------------------------------------------------------------------
// A watch root was only checked for its UNC SPELLING. A local folder that is a
// link onto \\server\share (or below one) was handed to chokidar and, for a
// link root, to realpath — both open an SMB session as the process identity
// (the computer account in service mode) with no credentialed connection.
// Roots now go through the path policy's link walk first; a refused root or
// one that resolves onto a share is not watched.
// ---------------------------------------------------------------------------

import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  hasFileEventTrigger,
  networkWatchRoot,
  resolveWatchRoots,
  watchableRoot,
  watchSourceRoots,
  WATCH_ON_NETWORK_SHARE_CODE,
} from './watch-roots.js';
import { createPathPolicy, type PathPolicyHost } from '../models/file-path-policy.js';
import { createDriveLimiter } from './watch-roots.js';

const noIgnore = (): (() => boolean) => () => false;

describe('watchableRoot (review A2)', () => {
  it('refuses a UNC spelling without asking the resolver', async () => {
    const asked: string[] = [];
    expect(
      await watchableRoot('\\\\nas\\share\\x', (p) => {
        asked.push(p);
        return Promise.resolve(p);
      }),
    ).toBeNull();
    expect(asked).toEqual([]);
  });

  it('refuses a root the policy refuses and one that resolves onto a share', async () => {
    expect(
      await watchableRoot('C:\\Users\\alice\\Documents\\nas', () =>
        Promise.reject(new Error('Path resolves to a network share (UNC)')),
      ),
    ).toBeNull();
    expect(await watchableRoot('C:\\x', () => Promise.resolve('\\\\nas\\share'))).toBeNull();
  });

  it('answers the resolved form of a local root', async () => {
    expect(await watchableRoot('C:\\j', () => Promise.resolve('D:\\Data'))).toBe('D:\\Data');
  });

  it('with the real policy: a local link onto a share is refused without a realpath through it', async () => {
    const realpaths: string[] = [];
    const host: PathPolicyHost = {
      platform: 'win32',
      env: { SystemDrive: 'C:', SystemRoot: 'C:\\Windows' },
      homedir: () => 'C:\\Users\\alice',
      realpath: (p) => {
        realpaths.push(p);
        return p;
      },
      isSymbolicLink: (p) => p.toLowerCase() === 'c:\\users\\alice\\nas',
      linkTarget: (p) =>
        p.toLowerCase() === 'c:\\users\\alice\\nas'
          ? { kind: 'link', target: '\\\\evil\\x' }
          : { kind: 'plain' },
    };
    const policy = createPathPolicy(host);
    expect(
      await watchableRoot('C:\\Users\\alice\\nas\\sub', (p) =>
        Promise.resolve().then(() => policy.resolveSafePath(p)),
      ),
    ).toBe(null);
    expect(realpaths.filter((p) => p.toLowerCase().includes('\\nas'))).toEqual([]);
  });
});

describe('watchSourceRoots (review A2)', () => {
  let tmp: string | undefined;
  afterEach(() => {
    if (tmp !== undefined) fs.rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  });

  it('does not watch a root the policy refuses', async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sv-watch-roots-')));
    const refused = path.join(tmp, 'refused');
    const fine = path.join(tmp, 'fine');
    fs.mkdirSync(refused);
    fs.mkdirSync(fine);
    const realOf = await resolveWatchRoots([refused, fine], (p) =>
      p === refused
        ? Promise.reject(new Error('Path resolves to a network share (UNC)'))
        : Promise.resolve(p),
    );
    const watcher = watchSourceRoots([refused, fine], { persistent: false }, noIgnore, realOf);
    try {
      await new Promise<void>((resolve) => watcher.once('ready', () => resolve()));
      const watched = Object.keys(watcher.getWatched());
      expect(watched).toContain(fine);
      expect(watched).not.toContain(refused);
    } finally {
      await watcher.close();
    }
  });
});

// Review C1/D1: a file-change trigger on a share folder was saved silently and
// never ran. The routes refuse it at save time with these helpers.
describe('networkWatchRoot / hasFileEventTrigger (review C1)', () => {
  it('names the first root on a share: UNC spelling or a local link onto one', async () => {
    const leads = (p: string): Promise<boolean> => Promise.resolve(p === 'C:\\link');
    expect(await networkWatchRoot(['C:\\a', '\\\\nas\\x'], leads)).toBe('\\\\nas\\x');
    expect(await networkWatchRoot(['C:\\a', 'C:\\link'], leads)).toBe('C:\\link');
    expect(await networkWatchRoot(['  //nas/x  '], leads)).toBe('  //nas/x  ');
    expect(await networkWatchRoot(['C:\\a', 'D:\\b'], leads)).toBeUndefined();
  });

  it('a link check that fails counts as "on a share" (fail closed)', async () => {
    expect(await networkWatchRoot(['C:\\a'], () => Promise.reject(new Error('EIO')))).toBe('C:\\a');
  });

  it('knows the three file-event trigger types', () => {
    expect(hasFileEventTrigger([{ type: 'cron' }])).toBe(false);
    expect(hasFileEventTrigger([{ type: 'cron' }, { type: 'file-watcher' }])).toBe(true);
    expect(hasFileEventTrigger([{ type: 'file-added' }])).toBe(true);
    expect(hasFileEventTrigger([{ type: 'file-deleted' }])).toBe(true);
    expect(hasFileEventTrigger(undefined)).toBe(false);
  });

  it('has a stable run code', () => {
    expect(WATCH_ON_NETWORK_SHARE_CODE).toBe('WATCH_ON_NETWORK_SHARE');
  });
});

// Round 3, T5: every watch-root lookup is a chain of libuv thread-pool calls
// (4 threads). Started all at once (Promise.all), lookups hanging on a
// sleeping NAS occupied the whole pool and froze every other fs call of the
// process. At most 2 lookups run at a time, at most 1 per drive.
describe('watch-root lookups are limited (T5)', () => {
  it('runs at most two at a time and one per drive, in order, and finishes all', async () => {
    const limiter = createDriveLimiter({ total: 2, perDrive: 1 });
    const running = new Map<string, () => void>();
    const started: string[] = [];
    let maxTotal = 0;
    const lookup = (p: string): Promise<string> =>
      limiter.run(p, () => {
        started.push(p);
        maxTotal = Math.max(maxTotal, running.size + 1);
        const drives = [...running.keys(), p].map((x) => x.slice(0, 2).toUpperCase());
        expect(new Set(drives).size).toBe(drives.length);
        return new Promise<string>((resolve) => running.set(p, () => resolve(p)));
      });
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const all = Promise.all(['C:\\a', 'c:\\b', 'D:\\a', 'E:\\a', 'M:\\nas'].map((p) => lookup(p)));
    await tick();
    expect(started).toEqual(['C:\\a', 'D:\\a']);
    const finish = async (p: string): Promise<void> => {
      const done = running.get(p);
      running.delete(p);
      done?.();
      await tick();
    };
    await finish('C:\\a');
    expect(started).toEqual(['C:\\a', 'D:\\a', 'c:\\b']);
    await finish('D:\\a');
    await finish('c:\\b');
    await finish('E:\\a');
    await finish('M:\\nas');
    expect(await all).toEqual(['C:\\a', 'c:\\b', 'D:\\a', 'E:\\a', 'M:\\nas']);
    expect(maxTotal).toBe(2);
  });

  it('a lookup that fails frees its slot', async () => {
    const limiter = createDriveLimiter({ total: 1, perDrive: 1 });
    await expect(limiter.run('C:\\x', () => Promise.reject(new Error('EIO')))).rejects.toThrow(
      'EIO',
    );
    await expect(limiter.run('C:\\y', () => Promise.resolve('ok'))).resolves.toBe('ok');
  });

  it('a lookup on a hanging drive leaves the other slot to the other drives', async () => {
    const limiter = createDriveLimiter({ total: 2, perDrive: 1 });
    void limiter.run('M:\\nas', () => new Promise<string>(() => undefined));
    void limiter.run('m:\\nas2', () => new Promise<string>(() => undefined));
    const local = await Promise.all([
      limiter.run('C:\\a', () => Promise.resolve('a')),
      limiter.run('D:\\b', () => Promise.resolve('b')),
    ]);
    expect(local).toEqual(['a', 'b']);
  });
});

// Round 4, U1: a lookup hanging on a sleeping NAS held its slot forever —
// two such drives and no other watch root of the process was ever resolved.
// Every lookup now answers within `timeoutMs` (rejected: unwatchable, the
// caller reports it); the drive is then skipped for `cooldownMs`. Its slot in
// the total is freed at once, but the drive stays busy until the hung call
// really settles (it still holds a libuv thread).
describe('watch-root lookups time out (U1)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const hang = (): Promise<string> => new Promise<string>(() => undefined);

  it('a hanging lookup is rejected after the timeout and frees its total slot', async () => {
    vi.useFakeTimers();
    const limiter = createDriveLimiter({
      total: 2,
      perDrive: 1,
      timeoutMs: 20_000,
      cooldownMs: 60_000,
    });
    const m = limiter.run('M:\\nas', hang);
    const n = limiter.run('N:\\nas', hang);
    const c = limiter.run('C:\\a', () => Promise.resolve('a'));
    const mErr = expect(m).rejects.toMatchObject({ code: 'WATCH_ROOT_LOOKUP_TIMEOUT' });
    const nErr = expect(n).rejects.toMatchObject({ code: 'WATCH_ROOT_LOOKUP_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(20_000);
    await mErr;
    await nErr;
    await expect(c).resolves.toBe('a');
  });

  it('a drive that timed out is skipped for the cooldown, then tried again', async () => {
    vi.useFakeTimers();
    const limiter = createDriveLimiter({
      total: 2,
      perDrive: 1,
      timeoutMs: 20_000,
      cooldownMs: 60_000,
    });
    let release: (v: string) => void = () => undefined;
    const first = limiter.run('M:\\nas', () => new Promise<string>((r) => (release = r)));
    const firstErr = expect(first).rejects.toMatchObject({ code: 'WATCH_ROOT_LOOKUP_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(20_000);
    await firstErr;
    const lookup = vi.fn(() => Promise.resolve('m'));
    await expect(limiter.run('m:\\nas2', lookup)).rejects.toMatchObject({
      code: 'WATCH_ROOT_LOOKUP_TIMEOUT',
    });
    expect(lookup).not.toHaveBeenCalled();
    release('late'); // the hung call settles; the drive is free again
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(limiter.run('M:\\nas3', lookup)).resolves.toBe('m');
  });

  it('a waiter blocked by its own drive starts the moment that drive frees (FIFO)', async () => {
    const limiter = createDriveLimiter({
      total: 2,
      perDrive: 1,
      timeoutMs: 20_000,
      cooldownMs: 60_000,
    });
    const started: string[] = [];
    const done = new Map<string, () => void>();
    const run = (p: string, hangs = false): Promise<string> =>
      limiter.run(p, () => {
        started.push(p);
        return hangs ? hang() : new Promise<string>((r) => done.set(p, () => r(p)));
      });
    const tick = () => new Promise((r) => setTimeout(r, 0));
    void run('C:\\1');
    void run('D:\\1');
    void run('c:\\2');
    void run('M:\\1', true).catch(() => undefined);
    void run('N:\\1', true).catch(() => undefined);
    await tick();
    done.get('D:\\1')?.();
    await tick();
    expect(started).toEqual(['C:\\1', 'D:\\1', 'M:\\1']);
    done.get('C:\\1')?.();
    await tick();
    // The waiter on C: goes first, never the later N:.
    expect(started).toEqual(['C:\\1', 'D:\\1', 'M:\\1', 'c:\\2']);
  });
});
