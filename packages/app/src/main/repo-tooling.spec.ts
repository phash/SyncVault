// ---------------------------------------------------------------------------
// SyncVault — packaging / build-script / repo-tooling guards
// ---------------------------------------------------------------------------
// Configuration that is never exercised by ordinary code, so nothing else
// notices when it drifts. Two of these only ever show up in a released
// installer, which is the worst possible place to find them:
//
//   1. npm's `pre` hook fires ONLY for the exactly-named script. `dist:nsis`
//      and `dist:portable` therefore skipped `predist` entirely — no
//      `fetch-7zip.mjs`, no `copy-workspace-deps.mjs` — so an installer built
//      either way carried no `7za.exe` and every Sicherung in the DEFAULT
//      format failed on a user machine without 7-Zip installed.
//   2. `fetch-7zip.mjs` shells out to a 7-Zip on the BUILD host to unpack the
//      downloaded `.7z`. Windows builds must run on Windows, and a Windows
//      build host usually has no `7z` on PATH — the build died with a bare
//      `spawnSync 7z ENOENT` in the middle of `predist`.
//
// The third is the commit-msg hook: CLAUDE.md states that Conventional
// Commits are "enforced via commitlint", but only a `pre-commit` hook existed,
// so message types were never actually checked — a `build(app):` commit landed
// on this very branch and had to be caught by hand.
//
// Lives under `src/` because the vitest `app` project only includes
// `src/**/*.spec.ts`; it tests repo configuration, not the main process.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { tmpdir } from 'node:os';

const APP_DIR = path.resolve(__dirname, '..', '..');
const REPO_ROOT = path.resolve(APP_DIR, '..', '..');

function scripts(): Record<string, string> {
  const raw = readFileSync(path.join(APP_DIR, 'package.json'), 'utf8');
  // Test-only cast: this is the repo's own package.json, read from disk one
  // line above, not untrusted input.
  const parsed = JSON.parse(raw) as { scripts: Record<string, string> };
  return parsed.scripts;
}

describe('dist scripts all run predist', () => {
  it('gives every dist* variant a pre-hook, so none can skip the predist chain', () => {
    // Derived from the script list rather than a hard-coded pair, so a future
    // `dist:msi` fails here instead of shipping an installer without 7za.exe.
    const all = scripts();
    const distScripts = Object.keys(all).filter((k) => k === 'dist' || k.startsWith('dist:'));
    expect(distScripts.length).toBeGreaterThan(1);

    for (const name of distScripts) {
      const hook = all[`pre${name}`];
      expect(hook, `"${name}" has no "pre${name}" hook — it would skip predist`).toBeDefined();
    }
  });

  it('makes each variant hook actually reach fetch-7zip and copy-workspace-deps', () => {
    // A hook that exists but does something else would satisfy the test above
    // and still ship a broken installer.
    const all = scripts();
    const predist = all['predist'] ?? '';
    expect(predist).toContain('fetch-7zip.mjs');
    expect(predist).toContain('copy-workspace-deps.mjs');

    for (const name of ['dist:nsis', 'dist:portable']) {
      expect(all[`pre${name}`]).toContain('predist');
    }
  });
});

describe('fetch-7zip.mjs build-host extractor', () => {
  it('names what to install and stops BEFORE downloading when no extractor exists', () => {
    // Run against a scratch copy: the script derives its output directory from
    // its own location, so a copy in a temp dir has no cached 7za.exe and
    // therefore actually reaches the extractor check.
    const scratch = mkdtempSync(path.join(tmpdir(), 'sv-fetch7z-'));
    try {
      mkdirSync(path.join(scratch, 'scripts'));
      copyFileSync(
        path.join(APP_DIR, 'scripts', 'fetch-7zip.mjs'),
        path.join(scratch, 'scripts', 'fetch-7zip.mjs'),
      );

      const run = spawnSync(process.execPath, [path.join(scratch, 'scripts', 'fetch-7zip.mjs')], {
        encoding: 'utf8',
        env: {
          ...process.env,
          SYNCVAULT_7ZIP_EXTRACTOR: path.join(scratch, 'no-such-7z'),
        },
      });

      expect(run.status).toBe(1);
      const err = run.stderr;
      expect(err).toContain('no 7-Zip extractor found');
      // Actionable, per platform — a bare ENOENT told the operator nothing.
      expect(err).toContain('winget install 7zip.7zip');
      expect(err).toContain('apt install p7zip-full');
      expect(err).toContain('brew install sevenzip');
      expect(err).toContain('SKIP_7ZIP_FETCH=1');
      // And it never spent the download to find this out.
      expect(run.stdout).not.toContain('downloading');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('commit-msg hook (CLAUDE.md says commitlint is enforced)', () => {
  it('installs a commit-msg hook that runs commitlint', () => {
    // Without this file husky never runs commitlint on a message, and the
    // documented enforcement is a claim rather than a fact.
    const hook = readFileSync(path.join(REPO_ROOT, '.husky', 'commit-msg'), 'utf8');
    expect(hook).toContain('commitlint');
    expect(hook).toContain('--edit');
  });

  it('rejects a type outside .commitlintrc.json type-enum', () => {
    // `build(app):` is the exact type that slipped through on this branch.
    const scratch = mkdtempSync(path.join(tmpdir(), 'sv-commitlint-'));
    try {
      const msg = path.join(scratch, 'COMMIT_EDITMSG');
      writeFileSync(msg, 'build(app): bundle the 7-Zip console\n');
      const run = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, 'node_modules', '@commitlint', 'cli', 'cli.js'), '--edit', msg],
        { encoding: 'utf8', cwd: REPO_ROOT },
      );
      expect(run.status).not.toBe(0);
      expect(`${run.stdout}${run.stderr}`).toContain('type-enum');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('accepts a type that IS in the enum', () => {
    const scratch = mkdtempSync(path.join(tmpdir(), 'sv-commitlint-'));
    try {
      const msg = path.join(scratch, 'COMMIT_EDITMSG');
      writeFileSync(msg, 'chore(app): bundle the 7-Zip console\n');
      const run = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, 'node_modules', '@commitlint', 'cli', 'cli.js'), '--edit', msg],
        { encoding: 'utf8', cwd: REPO_ROOT },
      );
      expect(run.status).toBe(0);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});
