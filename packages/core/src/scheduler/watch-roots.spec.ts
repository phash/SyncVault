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

import { describe, it, expect, afterEach } from 'vitest';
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
