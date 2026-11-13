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
//      SHIPPED_ALLOWLIST with a reason. Review 2026-11-12 #40: a moderate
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
  [
    'GHSA-ch52-4w7c-c8xp',
    'http-cache-semantics: no fixed release exists (every version affected). Build-time only: ' +
      'reached through got/cacheable-request in @electron/rebuild and make-fetch-happen in ' +
      'node-gyp, a single-user client cache while rebuilding native modules. Never shipped.',
  ],
]);

// GHSA IDs accepted in the SHIPPED tree (moderate or worse). Empty on purpose.
export const SHIPPED_ALLOWLIST = new Map();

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

// npm audit exits non-zero whenever vulnerabilities exist, so we read stdout
// regardless of exit code (spawnSync does not throw on a non-zero status).
// `shell: true` is required on Windows to launch npm.cmd; the args are static
// constants (no user input), so there is no shell-injection surface.
function runAudit(args) {
  const audit = spawnSync('npm', ['audit', ...args, '--json'], {
    encoding: 'utf8',
    shell: true,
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
  const all = evaluateAudit(runAudit([]), { blocking: BLOCKING_ALL, allowlist: ALLOWLIST });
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
  if (!allOk || !shippedOk) process.exit(1);
  console.log('✓ npm audit: no non-allowlisted HIGH/CRITICAL advisories, shipped tree clean');
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
