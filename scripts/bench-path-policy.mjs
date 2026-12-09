#!/usr/bin/env node
// ---------------------------------------------------------------------------
// SyncVault — run path policy micro-benchmark (review round 2, N2)
// ---------------------------------------------------------------------------
// Not a test and not run in CI. Measures how many link-walk lstat's (and how
// much time) the run policy spends on a 6-deep tree × N files, the way the
// sync executor validates a copy (read path, write path, parent check):
//
//   before — every component walked on every call (the A6 behaviour; emulated
//            with `refreshRootWalks()` before each call)
//   after  — the roots' components walked once per run, the components below
//            the root on every call (N2)
//
// The host is a fake Windows filesystem (in memory) so the numbers count the
// calls the policy makes; on a real disk each lstat is a syscall, on a NAS a
// round trip. Usage (after `npm run build --workspace=@syncvault/core`):
//
//   node scripts/bench-path-policy.mjs [files=20000]
// ---------------------------------------------------------------------------

import path from 'node:path';
import { createRunPathPolicy } from '../packages/core/dist/index.js';

const files = Number(process.argv[2] ?? 20000);
const SRC = 'C:\\Users\\alice\\Documents\\src';
const DEST = 'C:\\Users\\alice\\Documents\\dest';
const SUB = 'a\\b\\c\\d\\e\\f';

const existing = new Set();
for (const root of [SRC, DEST]) {
  let cur = `${root}\\${SUB}`;
  for (;;) {
    existing.add(cur.toLowerCase());
    const parent = path.win32.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

function makeHost(counter) {
  return {
    platform: 'win32',
    env: { SystemDrive: 'C:', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\alice' },
    homedir: () => 'C:\\Users\\alice',
    realpath: (p) => {
      counter.realpath += 1;
      const key = p.toLowerCase().replace(/\\$/, '');
      if (!existing.has(key) && !/^[a-z]:$/.test(key)) throw new Error('ENOENT');
      return p;
    },
    isSymbolicLink: () => {
      counter.isLink += 1;
      return false;
    },
    linkTarget: (p) => {
      counter.lstat += 1;
      return existing.has(p.toLowerCase()) ? { kind: 'plain' } : { kind: 'missing' };
    },
  };
}

function run(label, refreshEveryCall) {
  const counter = { lstat: 0, realpath: 0, isLink: 0 };
  const policy = createRunPathPolicy(makeHost(counter));
  const allowedRoots = ['C:\\Users\\alice\\Documents'];
  const started = process.hrtime.bigint();
  for (let i = 0; i < files; i++) {
    const rel = `${SUB}\\file${i}.txt`;
    if (refreshEveryCall) policy.refreshRootWalks();
    policy.resolveSafeReadPath(`${SRC}\\${rel}`, { allowedRoots, root: SRC });
    if (refreshEveryCall) policy.refreshRootWalks();
    policy.resolveSafeWritePath(`${DEST}\\${rel}`, { allowedRoots, root: DEST });
    if (refreshEveryCall) policy.refreshRootWalks();
    policy.resolveSafeWritePath(`${DEST}\\${rel}.svtmp`, { allowedRoots, root: DEST });
  }
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  console.log(
    `${label.padEnd(7)} files=${files} lstat=${counter.lstat} (${(counter.lstat / files).toFixed(1)}/file)` +
      ` realpath=${counter.realpath} time=${ms.toFixed(0)} ms`,
  );
  return counter.lstat;
}

const before = run('before', true);
const after = run('after', false);
console.log(`lstat calls: ${((1 - after / before) * 100).toFixed(0)} % fewer`);
