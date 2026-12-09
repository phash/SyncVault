// ---------------------------------------------------------------------------
// Run policy link walk — review round 2, N2 / security review S2
// ---------------------------------------------------------------------------
// N2 had the run policy walk the components of its ROOTS once per run (again
// only before a delete batch) and the components below a root on every call.
// S2: a root component swapped for a link onto a share mid-run was then not
// seen before the realpath of the next COPY — an SMB session as the machine
// account for the rest of the run. Every call walks every component again,
// the root's own included (they are few); a link swapped in anywhere on the
// path mid-run is seen by the next call, copy or delete.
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
  it('walks every component on every call, the root components included (S2)', () => {
    const { host: h, lstats } = host();
    const policy = createRunPathPolicy(h);
    for (let i = 0; i < 100; i++) policy.resolveSafeWritePath(`${DEEP}\\f\\file${i}.txt`, OPTS);
    // Above / at the root: fresh on every call.
    expect(lstats.get('c:\\users')).toBeGreaterThanOrEqual(100);
    expect(lstats.get(DOCS.toLowerCase())).toBeGreaterThanOrEqual(100);
    expect(lstats.get(DEST.toLowerCase())).toBeGreaterThanOrEqual(100);
    // Below the root: fresh on every call, once per call.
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

  it('sees a ROOT component swapped for a share link mid-run on the next copy (S2)', () => {
    const { host: h, links, contacted } = host();
    const policy = createRunPathPolicy(h);
    policy.resolveSafeWritePath(`${DEEP}\\f\\x.txt`, OPTS);
    policy.resolveSafeReadPath(`${DEEP}\\f\\x.txt`, OPTS);
    // No refresh, no delete batch: the very next copy validation must walk it.
    links.set(DOCS.toLowerCase(), '\\\\evil\\x');
    expect(() => policy.resolveSafeWritePath(`${DEEP}\\f\\y.txt`, OPTS)).toThrow(
      PathTraversalError,
    );
    expect(() => policy.resolveSafeReadPath(`${DEEP}\\f\\y.txt`, OPTS)).toThrow(PathTraversalError);
    links.clear();
    links.set(DEST.toLowerCase(), '\\\\evil\\x');
    expect(() => policy.resolveSafeWritePath(`${DEEP}\\f\\z.txt`, OPTS)).toThrow(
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
