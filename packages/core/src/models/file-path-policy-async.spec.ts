// ---------------------------------------------------------------------------
// resolveSafePathAsync / linkLeadsOntoShareAsync — review round 2, N1
// ---------------------------------------------------------------------------
// The A2 fix put the watch roots and the folders a Sicherung writes to through
// the synchronous policy (`realpathSync.native`). In embedded mode that runs on
// the Electron main process: a sleeping NAS behind a mapped drive (the field
// install: `M:`) froze the whole app until the server woke up. The async
// variant runs the SAME policy (same link walk first, realpath only after it)
// with every filesystem call made through promises, so the event loop stays
// free while a drive wakes up.
// ---------------------------------------------------------------------------

import { describe, it, expect, afterEach, vi } from 'vitest';
import path from 'node:path';
import {
  createPathPolicy,
  linkLeadsOntoShareAsync,
  resolveSafePathAsync,
  PathTraversalError,
  type AsyncPathPolicyHost,
  type LinkProbe,
  type PathPolicyHost,
} from './file-path-policy.js';

const DOCS = 'C:\\Users\\alice\\Documents';
const ROOTS = { allowedRoots: [DOCS, 'M:\\', 'D:\\Data'] };

/** Existing folders (every ancestor implied) and raw link targets. */
function fakeFs(links: Record<string, string>): {
  exists: (p: string) => boolean;
  link: (p: string) => string | undefined;
} {
  const existing = new Set<string>();
  for (const e of [`${DOCS}\\plain\\a.txt`, 'D:\\Data\\x', 'M:\\backup']) {
    let cur = e;
    for (;;) {
      existing.add(cur.toLowerCase());
      const parent = path.win32.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  const map = new Map(Object.entries(links).map(([k, v]) => [k.toLowerCase(), v] as const));
  return {
    exists: (p) => existing.has(p.toLowerCase().replace(/\\$/, '')) || /^[a-z]:\\$/i.test(p),
    link: (p) => map.get(p.toLowerCase()),
  };
}

const ENV = { SystemDrive: 'C:', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\alice' };

/** An async host; `slowM` makes every realpath on `M:` wait `ms` (a sleeping NAS). */
function asyncHost(
  links: Record<string, string>,
  opts: { slowM?: number } = {},
): { host: AsyncPathPolicyHost; realpaths: string[] } {
  const f = fakeFs(links);
  const realpaths: string[] = [];
  const follow = (p: string): string => {
    for (const [from, to] of Object.entries(links)) {
      if (p.toLowerCase() === from.toLowerCase()) return to;
      if (p.toLowerCase().startsWith(from.toLowerCase() + '\\')) return to + p.slice(from.length);
    }
    return p;
  };
  const host: AsyncPathPolicyHost = {
    platform: 'win32',
    env: ENV,
    homedir: () => 'C:\\Users\\alice',
    realpath: async (p) => {
      realpaths.push(p);
      if (/^m:/i.test(p) && opts.slowM !== undefined) {
        await new Promise((r) => setTimeout(r, opts.slowM));
        // M: is a plain local-looking drive in this fake (not mapped).
      }
      const t = follow(p);
      if (t.startsWith('\\\\')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      if (!f.exists(t)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return t;
    },
    linkTarget: async (p): Promise<LinkProbe> => {
      const target = f.link(p);
      if (target !== undefined) return { kind: 'link', target };
      return f.exists(p) ? { kind: 'plain' } : { kind: 'missing' };
    },
  };
  return { host, realpaths };
}

/** The same fake, synchronous — the policy as it was. */
function syncHostOf(links: Record<string, string>): PathPolicyHost {
  const f = fakeFs(links);
  const follow = (p: string): string => {
    for (const [from, to] of Object.entries(links)) {
      if (p.toLowerCase() === from.toLowerCase()) return to;
      if (p.toLowerCase().startsWith(from.toLowerCase() + '\\')) return to + p.slice(from.length);
    }
    return p;
  };
  return {
    platform: 'win32',
    env: ENV,
    homedir: () => 'C:\\Users\\alice',
    realpath: (p) => {
      const t = follow(p);
      if (t.startsWith('\\\\') || !f.exists(t)) throw new Error('ENOENT');
      return t;
    },
    isSymbolicLink: (p) => f.link(p) !== undefined,
    linkTarget: (p): LinkProbe => {
      const target = f.link(p);
      if (target !== undefined) return { kind: 'link', target };
      return f.exists(p) ? { kind: 'plain' } : { kind: 'missing' };
    },
  };
}

describe('resolveSafePathAsync (review N1)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a drive that takes 5 s to answer blocks nothing: other paths resolve meanwhile', async () => {
    vi.useFakeTimers();
    const { host } = asyncHost({}, { slowM: 5000 });
    let slowDone = false;
    const slow = resolveSafePathAsync('M:\\backup', ROOTS, host).then((r) => {
      slowDone = true;
      return r;
    });
    // The call returned at once (a promise); the local path is answered while
    // M: is still asleep.
    await expect(resolveSafePathAsync(`${DOCS}\\plain`, ROOTS, host)).resolves.toBe(
      `${DOCS}\\plain`,
    );
    expect(slowDone).toBe(false);
    // Each lookup on M: waits 5 s (drive root, then the folder).
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(slow).resolves.toBe('M:\\backup');
  });

  it('refuses a local link onto a share without a realpath through it (A2 kept)', async () => {
    const { host, realpaths } = asyncHost({ [`${DOCS}\\nas`]: '\\\\evil\\x' });
    await expect(resolveSafePathAsync(`${DOCS}\\nas\\sub`, ROOTS, host)).rejects.toThrow(
      PathTraversalError,
    );
    expect(realpaths.filter((p) => p.toLowerCase().includes('\\nas'))).toEqual([]);
  });

  it('answers exactly what the synchronous policy answers', async () => {
    const links = { [`${DOCS}\\j`]: 'D:\\Data', [`${DOCS}\\r`]: 'j' };
    const { host } = asyncHost(links);
    const sync = createPathPolicy(syncHostOf(links));
    for (const p of [`${DOCS}\\j\\x`, `${DOCS}\\r\\x\\new`, `${DOCS}\\plain`, `${DOCS}\\nope`]) {
      await expect(resolveSafePathAsync(p, ROOTS, host)).resolves.toBe(
        sync.resolveSafePath(p, ROOTS),
      );
    }
    await expect(resolveSafePathAsync('C:\\Windows\\x', ROOTS, host)).rejects.toThrow();
  });

  it('linkLeadsOntoShareAsync walks without any realpath below the drive root', async () => {
    const { host, realpaths } = asyncHost({
      [`${DOCS}\\nas`]: '\\\\evil\\x',
      [`${DOCS}\\j`]: 'D:\\Data',
    });
    await expect(linkLeadsOntoShareAsync(`${DOCS}\\nas\\p`, host)).resolves.toBe(true);
    await expect(linkLeadsOntoShareAsync(`${DOCS}\\j\\x`, host)).resolves.toBe(false);
    await expect(linkLeadsOntoShareAsync(`${DOCS}\\plain`, host)).resolves.toBe(false);
    expect(realpaths.filter((p) => !/^[A-Za-z]:\\$/.test(p))).toEqual([]);
  });
});
