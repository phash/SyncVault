#!/usr/bin/env node
// ---------------------------------------------------------------------------
// SyncVault — npm audit gate with a documented advisory allowlist
// ---------------------------------------------------------------------------
// Runs `npm audit --json` and FAILS (exit 1) on any HIGH/CRITICAL advisory
// EXCEPT a small, explicitly-justified allowlist. This keeps FULL dev+prod
// audit coverage: any NEW or non-allowlisted HIGH/CRITICAL still breaks the
// gate — unlike `npm audit --omit=dev`, which would stop auditing dev deps
// entirely.
//
// Allowlist policy — an entry is only acceptable when BOTH hold:
//   (a) dev-only: it is NOT in the shipped app (`npm audit --omit=dev` is
//       clean) and NOT in the release build path (`npm run dist` builds with
//       vite, not storybook), AND
//   (b) currently unfixable without a breaking downgrade.
// Re-evaluate on every dependency bump; remove the entry the moment upstream
// ships a fix.
// ---------------------------------------------------------------------------

import { spawnSync } from 'node:child_process';

// GHSA IDs accepted as known, dev-only, upstream-blocked HIGH/CRITICAL advisories.
//
// Background: storybook's PRIVATE nested esbuild@0.27.7 carries two advisories —
// GHSA-gv7w-rqvm-qjhr (HIGH, Deno binary-integrity) and GHSA-g7r4-m6w7-qqqr
// (LOW, dev-server file-read). Only the HIGH one trips `--audit-level=high`, so
// only it is allowlisted; if the LOW one is ever re-rated HIGH upstream this
// gate will (correctly) fail and force a re-evaluation.
//
// Both are dev-only: `npm audit --omit=dev` is clean, and the release build
// (`npm run dist`) uses vite, not storybook. Our root `overrides.esbuild`
// ("$esbuild") already pins every other esbuild copy — including vite, the real
// build tool — to the patched 0.28.1; only storybook's nested copy resists,
// because npm overrides provably cannot rewrite it (storybook's multi-`||`
// esbuild range caps at ^0.27.0 and no storybook release yet allows 0.28).
//
// REMOVE this entry the moment `storybook` ships a release whose esbuild
// dependency allows ^0.28.1 (the gate will then print a "safe to remove" hint).
const ALLOWLIST = new Map([
  [
    'GHSA-ch52-4w7c-c8xp',
    'http-cache-semantics: no fixed release exists (every version affected). Build-time only: ' +
      'reached through got/cacheable-request in @electron/rebuild and make-fetch-happen in ' +
      'node-gyp, a single-user client cache while rebuilding native modules. Never shipped.',
  ],
]);

const BLOCKING = new Set(['high', 'critical']);

function ghsaFromUrl(url) {
  const m = /\/(GHSA-[0-9a-z-]+)/i.exec(url || '');
  return m ? m[1] : null;
}

// npm audit exits non-zero whenever vulnerabilities exist, so we read stdout
// regardless of exit code (spawnSync does not throw on a non-zero status).
// `shell: true` is required on Windows to launch npm.cmd; the args are static
// constants (no user input), so there is no shell-injection surface.
const audit = spawnSync('npm', ['audit', '--json'], {
  encoding: 'utf8',
  shell: true,
  maxBuffer: 32 * 1024 * 1024,
});
const raw = audit.stdout ?? '';
if (!raw.trim()) {
  console.error('npm audit produced no JSON output');
  if (audit.stderr) console.error(audit.stderr);
  process.exit(2);
}

const report = JSON.parse(raw);
const offending = [];
const accepted = new Set();

for (const vuln of Object.values(report.vulnerabilities ?? {})) {
  if (!BLOCKING.has(vuln.severity)) continue;
  for (const via of vuln.via ?? []) {
    if (typeof via !== 'object') continue; // string entries just name the introducing package
    if (!BLOCKING.has(via.severity)) continue;
    const id = ghsaFromUrl(via.url) ?? String(via.source ?? via.title);
    if (ALLOWLIST.has(id)) {
      accepted.add(id);
    } else {
      offending.push({ id, title: via.title, url: via.url, severity: via.severity });
    }
  }
}

for (const id of accepted) {
  console.log(`  ⚠ allowlisted: ${id} — ${ALLOWLIST.get(id)}`);
}

// Nudge to prune allowlist entries upstream has since fixed.
for (const [id, reason] of ALLOWLIST) {
  if (!accepted.has(id)) {
    console.log(`  ℹ allowlist entry no longer triggered (safe to remove): ${id} — ${reason}`);
  }
}

if (offending.length > 0) {
  const seen = new Set();
  console.error(`\n✗ ${offending.length} non-allowlisted HIGH/CRITICAL advisory(ies):`);
  for (const o of offending) {
    const key = `${o.id}|${o.severity}`;
    if (seen.has(key)) continue;
    seen.add(key);
    console.error(`  - [${o.severity}] ${o.id}: ${o.title}`);
    if (o.url) console.error(`    ${o.url}`);
  }
  console.error('\nFix the advisory, or — only if dev-only AND upstream-unfixable —');
  console.error('add it to ALLOWLIST in scripts/ci/check-npm-audit.mjs with justification.');
  process.exit(1);
}

console.log('✓ npm audit: no non-allowlisted HIGH/CRITICAL advisories');
process.exit(0);
