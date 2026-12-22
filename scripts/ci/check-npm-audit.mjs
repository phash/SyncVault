#!/usr/bin/env node
// ---------------------------------------------------------------------------
// SyncVault — npm audit gate with a documented advisory allowlist
// ---------------------------------------------------------------------------
// Two audits, two thresholds:
//
//   1. `npm audit --json` (dev + prod): FAILS (exit 1) on any HIGH/CRITICAL
//      advisory EXCEPT a small, explicitly-justified allowlist. Dev tooling is
//      audited too, but only the severe advisories block.
//   2. `npm audit --omit=dev --json` (what ships in the installer): FAILS on
//      any MODERATE, HIGH or CRITICAL advisory unless it is in
//      SHIPPED_ALLOWLIST with a reason. The renderer libraries Vite bundles
//      are devDependencies, so the same threshold is applied to them and
//      their dependencies from the full report (RENDERER_BUNDLED). Review 2026-11-12 #40: a moderate
//      minimatch DoS and a basic-ftp process crash sat in the shipped tree
//      while this gate printed green, because it only ever blocked HIGH+.
//
// Allowlist policy for ALLOWLIST — an entry is only acceptable when BOTH hold:
//   (a) dev-only: it is NOT in the shipped app and NOT in the release build
//       path (`npm run dist` builds with vite, not storybook), AND
//   (b) currently unfixable without a breaking downgrade.
// SHIPPED_ALLOWLIST needs a reason why the shipped code cannot reach the
// vulnerable function. Re-evaluate on every dependency bump; remove an entry
// the moment upstream ships a fix.
// ---------------------------------------------------------------------------

import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// GHSA IDs accepted as known, dev-only, upstream-blocked HIGH/CRITICAL advisories.
export const ALLOWLIST = new Map([
  // node-tar 7.x (2026-12, WP11): every advisory below is fixed only in tar 8, a rewrite
  // with a web-stream API. node-gyp 13 (`install.js`: `pipeline(res.body, …, tar.extract({…}))`)
  // and app-builder-lib 26.18 still require `tar@^7` and use its Node-stream API, so an
  // override to 8 breaks native-module rebuilds. Build-time only: node-gyp extracts the
  // checksummed Node/Electron header tarball, app-builder-lib extracts Electron downloads
  // and packs tar targets (we ship nsis/AppImage/deb). Never shipped — the shipped-tree
  // audit does not consult this list. Remove when node-gyp + app-builder-lib move to tar 8.
  ...[
    'GHSA-25mm-r35j-6hgm',
    'GHSA-mhqm-9wj8-w7r4',
    'GHSA-jmj2-9c5q-vw73',
    'GHSA-hqgx-p3r3-2cfg',
    'GHSA-gvrf-jx37-rjv5',
    'GHSA-6wwr-g865-f46r',
    'GHSA-4pf9-5fpx-xmr6',
    'GHSA-3wwj-8j6r-q339',
    'GHSA-98v3-7xjr-fg83',
    'GHSA-wpwg-r92p-fjjh',
    'GHSA-rgjp-p5j7-w36x',
    'GHSA-qv2w-fc3h-pm27',
    'GHSA-mpg7-vg3p-wc3m',
    'GHSA-ffhw-4r4q-5cwv',
    'GHSA-7c32-79xj-j3jp',
    'GHSA-72fp-85cc-g945',
    'GHSA-xm6h-2993-3ch9',
    'GHSA-9hmx-4f52-v64x',
    'GHSA-9239-v992-p74f',
    'GHSA-5qxq-cgm8-6j7r',
    'GHSA-343g-5v7x-x325',
  ].map((id) => [
    id,
    'node-tar 7.x: fixed only in tar 8 (new web-stream API); node-gyp 13 and ' +
      'app-builder-lib 26.18 require tar@^7. Build-time only (native-module headers, ' +
      'Electron downloads), never shipped.',
  ]),
  [
    'GHSA-rwwr-mcmf-whxp',
    'plist 3.1.0: fixed only in plist 5; app-builder-lib 26.18 (the newest) pins 3.1.0. ' +
      'Build-time only, for macOS packages, which are not built; never shipped.',
  ],
]);

// Not in any list because the full-tree gate does not block MODERATE (2026-12, WP11):
// the electron-builder 26.18 build chain — @electron/asar 3.4.1 (glob 7), @electron/universal
// 2.0.3 (minimatch 9), app-builder-lib's minimatch 10, electron-builder-squirrel-windows →
// electron-winstaller → temp → rimraf 2 → glob 7 — and storybook's docgen plugin (glob 13).
// electron-builder pins those exact versions; npm's "fix" is a downgrade to 25.1.0. Re-check
// on every electron-builder bump (27.0 alpha: @electron/asar ^4.3.2, universal ^3.0.6, tar ^8).

// GHSA IDs accepted in the SHIPPED tree (moderate or worse). Empty on purpose.
export const SHIPPED_ALLOWLIST = new Map();

// Review 2026-11-12 #112 follow-up: the renderer's runtime libraries are
// devDependencies of packages/app (Vite bundles them, electron-builder need
// not copy them), so `--omit=dev` skips them — yet every installer ships
// them. They and everything they pull in are audited like the shipped tree.
// `repo-tooling.spec.ts` fails when the renderer imports a package missing
// here.
export const RENDERER_BUNDLED = new Set([
  'react',
  'react-dom',
  'i18next',
  'react-i18next',
  '@xyflow/react',
  '@dagrejs/dagre',
  'cron-parser',
]);

export const BLOCKING_ALL = new Set(['high', 'critical']);
export const BLOCKING_SHIPPED = new Set(['moderate', 'high', 'critical']);

function ghsaFromUrl(url) {
  const m = /\/(GHSA-[0-9a-z-]+)/i.exec(url || '');
  return m ? m[1] : null;
}

/**
 * The advisories in one `npm audit --json` report that block: severity in
 * `blocking` and not in `allowlist`. `accepted` lists the allowlisted ids
 * that were seen.
 */
export function evaluateAudit(report, { blocking, allowlist }) {
  const offending = [];
  const accepted = new Set();
  for (const vuln of Object.values(report.vulnerabilities ?? {})) {
    if (!blocking.has(vuln.severity)) continue;
    for (const via of vuln.via ?? []) {
      if (typeof via !== 'object') continue; // string entries just name the introducing package
      if (!blocking.has(via.severity)) continue;
      const id = ghsaFromUrl(via.url) ?? String(via.source ?? via.title);
      if (allowlist.has(id)) {
        accepted.add(id);
      } else {
        offending.push({ id, title: via.title, url: via.url, severity: via.severity });
      }
    }
  }
  return { offending, accepted };
}

/**
 * The advisories of one FULL `npm audit --json` report that reach a package
 * Vite bundles into the renderer: the bundled packages themselves, every
 * package below them (the `via` names of their entries, recursively) and
 * every copy installed inside one of their folders (`nodes`). Judged like
 * the shipped tree.
 */
export function evaluateBundledAudit(report, { bundled, blocking, allowlist }) {
  const vulns = report.vulnerabilities ?? {};
  const below = (node) =>
    [...bundled].some((name) => String(node).includes(`node_modules/${name}/node_modules/`));
  const visit = [
    ...Object.keys(vulns).filter(
      (name) => bundled.has(name) || (vulns[name].nodes ?? []).some(below),
    ),
  ];
  const seen = new Set();
  while (visit.length > 0) {
    const name = visit.pop();
    if (seen.has(name) || vulns[name] === undefined) continue;
    seen.add(name);
    for (const via of vulns[name].via ?? []) if (typeof via === 'string') visit.push(via);
  }
  const reached = {};
  for (const name of seen) reached[name] = vulns[name];
  return evaluateAudit({ vulnerabilities: reached }, { blocking, allowlist });
}

/**
 * How to start `npm audit <args> --json`. Review 2026-11-12 #109: `shell:
 * true` together with an args array is Node's DEP0190 (a warning on every
 * run today, an error in a later Node). Under `npm run` — how the gate runs —
 * npm's own CLI script is run with this Node, no shell. Otherwise one command
 * string goes through the shell (needed on Windows for npm.cmd); the args are
 * static constants of this file, never user input, so joining them is safe.
 */
export function auditCommand(args, env = process.env) {
  const npmCli = env.npm_execpath;
  if (npmCli) {
    return { file: process.execPath, args: [npmCli, 'audit', ...args, '--json'], shell: false };
  }
  return { file: ['npm', 'audit', ...args, '--json'].join(' '), args: [], shell: true };
}

// npm audit exits non-zero whenever vulnerabilities exist, so we read stdout
// regardless of exit code (spawnSync does not throw on a non-zero status).
function runAudit(args) {
  const command = auditCommand(args);
  const audit = spawnSync(command.file, command.args, {
    encoding: 'utf8',
    shell: command.shell,
    maxBuffer: 32 * 1024 * 1024,
  });
  const raw = audit.stdout ?? '';
  if (!raw.trim()) {
    console.error(`npm audit ${args.join(' ')} produced no JSON output`);
    if (audit.stderr) console.error(audit.stderr);
    process.exit(2);
  }
  return JSON.parse(raw);
}

function report(label, { offending, accepted }, allowlist, fixHint) {
  for (const id of accepted) {
    console.log(`  ⚠ allowlisted (${label}): ${id} — ${allowlist.get(id)}`);
  }
  // Nudge to prune allowlist entries upstream has since fixed.
  for (const [id, reason] of allowlist) {
    if (!accepted.has(id)) {
      console.log(`  ℹ allowlist entry no longer triggered (safe to remove): ${id} — ${reason}`);
    }
  }
  if (offending.length === 0) return true;
  const seen = new Set();
  console.error(`\n✗ ${offending.length} non-allowlisted advisory(ies) in ${label}:`);
  for (const o of offending) {
    const key = `${o.id}|${o.severity}`;
    if (seen.has(key)) continue;
    seen.add(key);
    console.error(`  - [${o.severity}] ${o.id}: ${o.title}`);
    if (o.url) console.error(`    ${o.url}`);
  }
  console.error(fixHint);
  return false;
}

function main() {
  const fullReport = runAudit([]);
  const all = evaluateAudit(fullReport, { blocking: BLOCKING_ALL, allowlist: ALLOWLIST });
  const allOk = report(
    'the full tree (HIGH/CRITICAL)',
    all,
    ALLOWLIST,
    '\nFix the advisory, or — only if dev-only AND upstream-unfixable —\n' +
      'add it to ALLOWLIST in scripts/ci/check-npm-audit.mjs with justification.',
  );
  const shipped = evaluateAudit(runAudit(['--omit=dev']), {
    blocking: BLOCKING_SHIPPED,
    allowlist: SHIPPED_ALLOWLIST,
  });
  const shippedOk = report(
    'the shipped tree (MODERATE+)',
    shipped,
    SHIPPED_ALLOWLIST,
    '\nThis code ships in the installer. Update the dependency, or add the advisory to\n' +
      'SHIPPED_ALLOWLIST with the reason the shipped code cannot reach it.',
  );
  const bundled = evaluateBundledAudit(fullReport, {
    bundled: RENDERER_BUNDLED,
    blocking: BLOCKING_SHIPPED,
    allowlist: SHIPPED_ALLOWLIST,
  });
  const bundledOk = report(
    'the renderer bundle (MODERATE+)',
    bundled,
    new Map(),
    '\nThis code is bundled into the renderer of every installer. Update the dependency, or\n' +
      'add the advisory to SHIPPED_ALLOWLIST with the reason the shipped code cannot reach it.',
  );
  if (!allOk || !shippedOk || !bundledOk) process.exit(1);
  console.log(
    '✓ npm audit: no non-allowlisted HIGH/CRITICAL advisories, shipped tree and renderer bundle clean',
  );
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
