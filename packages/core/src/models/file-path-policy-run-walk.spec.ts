// ---------------------------------------------------------------------------
// Run policy link walk — review round 2, N2
// ---------------------------------------------------------------------------
// A6 dropped every cache from the link walk: each validation lstat'ed every
// component from the drive root down — depth × validations per copied file
// (100k files × depth 6 × ~5 validations ≈ 3M lstat). Now a run policy walks
// the components of its ROOTS (allowed roots, the write / read root) once per
// run and only the components BELOW a root on every call. Links swapped in
// below the root mid-run are still seen at once; the root components are
// walked again whenever the executor calls `refreshRootWalks()` — before
// every delete batch, where a swapped root would do the damage.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import path from 'node:path';
import {
  createPathPolicy,
  createRunPathPolicy,
  PathTraversalError,
  type LinkProbe,
  type PathPolicyHost,
} from './file-path-policy.js';

const DOCS = 'C:\\Users\\alice\\Documents';
const DEST = `${DOCS}\\dest`;
const DEEP = `${DEST}\\a\\b\\c\\d\\e`;

function host(): {
  host: PathPolicyHost;
  lstats: Map<string, number>;
  links: Map<string, string>;
  contacted: string[];
} {
  const existing = new Set<string>();
  let cur = `${DEEP}\\f`;
  for (;;) {
    existing.add(cur.toLowerCase());
    const parent = path.win32.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  existing.add('d:\\elsewhere');
  existing.add('d:\\');
  const links = new Map<string, string>();
  const lstats = new Map<string, number>();
  const contacted: string[] = [];
  const follow = (p: string): string => {
    for (const [from, to] of links) {
      if (p.toLowerCase() === from) return to;
      if (p.toLowerCase().startsWith(from + '\\')) return to + p.slice(from.length);
    }
    return p;
  };
  const h: PathPolicyHost = {
    platform: 'win32',
    env: { SystemDrive: 'C:', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\alice' },
    homedir: () => 'C:\\Users\\alice',
    realpath: (p) => {
      const t = follow(p);
      if (t.startsWith('\\\\')) {
        contacted.push(p);
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      if (!existing.has(t.toLowerCase().replace(/\\$/, '')) && !/^[a-z]:\\$/i.test(t)) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return t;
    },
    isSymbolicLink: (p) => links.has(p.toLowerCase()),
    linkTarget: (p): LinkProbe => {
      const key = p.toLowerCase();
      lstats.set(key, (lstats.get(key) ?? 0) + 1);
      const target = links.get(key);
      if (target !== undefined) return { kind: 'link', target };
      return existing.has(key) ? { kind: 'plain' } : { kind: 'missing' };
    },
  };
  return { host: h, lstats, links, contacted };
}

const OPTS = { allowedRoots: [DOCS], root: DEST };

describe('run policy link walk (review N2)', () => {
  it('walks the root components once per run, the components below the root every call', () => {
    const { host: h, lstats } = host();
    const policy = createRunPathPolicy(h);
    for (let i = 0; i < 100; i++) policy.resolveSafeWritePath(`${DEEP}\\f\\file${i}.txt`, OPTS);
    // Above / at the root: once (the root's own walk).
    expect(lstats.get('c:\\users')).toBe(1);
    expect(lstats.get(DOCS.toLowerCase())).toBe(1);
    expect(lstats.get(DEST.toLowerCase())).toBe(1);
    // Below the root: fresh on every call.
    expect(lstats.get(`${DEST}\\a`.toLowerCase())).toBe(100);
    expect(lstats.get(`${DEEP}\\f`.toLowerCase())).toBe(100);
  });

  it('still sees a link swapped in BELOW the root mid-run, without opening it', () => {
    const { host: h, links, contacted } = host();
    const policy = createRunPathPolicy(h);
    expect(policy.resolveSafeWritePath(`${DEEP}\\f\\x.txt`, OPTS)).toBe(`${DEEP}\\f\\x.txt`);
    links.set(`${DEST}\\a\\b`.toLowerCase(), '\\\\evil\\x');
    expect(() => policy.resolveSafeWritePath(`${DEEP}\\f\\x.txt`, OPTS)).toThrow(
      PathTraversalError,
    );
    expect(contacted).toEqual([]);
  });

  it('walks the root components again after refreshRootWalks (before a delete batch)', () => {
    const { host: h, links, contacted } = host();
    const policy = createRunPathPolicy(h);
    policy.resolveSafeWritePath(`${DEEP}\\f\\x.txt`, OPTS);
    links.set(DOCS.toLowerCase(), '\\\\evil\\x');
    policy.refreshRootWalks();
    expect(() => policy.resolveSafeWritePath(`${DEEP}\\f\\x.txt`, OPTS)).toThrow(
      PathTraversalError,
    );
    expect(contacted).toEqual([]);
  });

  it('a root that does not exist yet is walked again on the next call (never cached)', () => {
    const { host: h, lstats } = host();
    const policy = createRunPathPolicy(h);
    const missingRoot = `${DOCS}\\new-dest`;
    for (let i = 0; i < 3; i++) {
      policy.resolveSafeWritePath(`${missingRoot}\\f${i}.txt`, {
        allowedRoots: [DOCS],
        root: missingRoot,
      });
    }
    expect(lstats.get(missingRoot.toLowerCase())).toBeGreaterThanOrEqual(3);
  });

  it('a one-shot policy keeps walking every component on every call (A6)', () => {
    const { host: h, lstats } = host();
    const policy = createPathPolicy(h);
    for (let i = 0; i < 5; i++) policy.resolveSafeWritePath(`${DEEP}\\f\\file${i}.txt`, OPTS);
    expect(lstats.get('c:\\users')).toBeGreaterThanOrEqual(5);
  });
});
