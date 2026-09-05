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
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  copyFileSync,
  mkdtempSync,
  rmSync,
  existsSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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

  // ── build-host 7-Zip fallback (security residuals) ──────────────────────
  // The dockur Windows build VM has no 7-Zip on PATH and none of the
  // standard install locations, so the build stopped with the actionable
  // error above. `app-builder-lib` (already in this repo's dependency tree
  // via `electron-builder`) ships a checksum-pinned, per-platform `7za`
  // that it downloads for its own packaging use — `getPath7za()` in
  // `node_modules/app-builder-lib/out/toolsets/7zip.js`. findExtractor()
  // now tries that as a LAST resort after every on-host candidate is
  // exhausted, so the build needs nothing pre-installed on the host.
  it('falls back to the app-builder-lib bundled 7za when no on-host extractor exists, and actually extracts a verified 7za.exe', () => {
    // Placed INSIDE the repo tree (not under os.tmpdir(), unlike the other
    // scratch tests here) so that Node's bare-specifier resolution for the
    // deep `app-builder-lib` import can walk up to the repo root's
    // node_modules and actually find it. That is the whole point of this
    // test: prove the fallback runs for real, not merely that the source
    // calls it.
    const scratch = mkdtempSync(path.join(APP_DIR, '.sv-fetch7z-fallback-'));
    try {
      mkdirSync(path.join(scratch, 'scripts'));
      copyFileSync(
        path.join(APP_DIR, 'scripts', 'fetch-7zip.mjs'),
        path.join(scratch, 'scripts', 'fetch-7zip.mjs'),
      );

      // Force every earlier candidate to come up empty: no explicit
      // override, and a PATH with nothing 7-Zip-shaped on it at all (an
      // empty directory) so `7z`/`7za`/`7zz` all ENOENT — this dev host has
      // a real `7z` on PATH, so without this the fallback would never be
      // exercised.
      const emptyBin = path.join(scratch, 'empty-bin');
      mkdirSync(emptyBin);
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: emptyBin };
      delete env.SYNCVAULT_7ZIP_EXTRACTOR;

      const run = spawnSync(process.execPath, [path.join(scratch, 'scripts', 'fetch-7zip.mjs')], {
        encoding: 'utf8',
        env,
      });

      expect(run.status, `expected exit 0 — stderr:\n${run.stderr}`).toBe(0);
      expect(run.stdout).toContain('[fetch-7zip] using extractor:');
      // The chosen extractor must be the bundled fallback, not something
      // that happened to survive on PATH.
      expect(run.stdout).toMatch(/using extractor: .*(7zip|app-builder-lib)/);
      expect(run.stdout).toContain('[fetch-7zip] wrote');

      const outFile = path.join(scratch, 'resources', '7zip', 'win', '7za.exe');
      expect(existsSync(outFile)).toBe(true);

      // Reconstructed from the script's own pin, same technique as the
      // SKIP_7ZIP_FETCH tests below, so this cannot drift from the pin.
      const source = readFileSync(path.join(APP_DIR, 'scripts', 'fetch-7zip.mjs'), 'utf8');
      const pin = /const SHA256_EXE = '([0-9a-f]{64})'/.exec(source);
      expect(pin).not.toBeNull();
      const digest = createHash('sha256').update(readFileSync(outFile)).digest('hex');
      expect(digest).toBe(pin?.[1]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 60_000);

  it('still fails loudly, mentioning the fallback, when the bundled 7za fallback is also unavailable', () => {
    // Scratch lives under os.tmpdir() — OUTSIDE the repo tree, same as the
    // "names what to install" test above — so the deep `app-builder-lib`
    // import cannot resolve via Node's node_modules walk. This proves the
    // loud, actionable failure still fires when EVERY source (on-host AND
    // the bundled fallback) is exhausted, rather than the fallback
    // swallowing the error into a silent success or a raw stack trace.
    const scratch = mkdtempSync(path.join(tmpdir(), 'sv-fetch7z-nofallback-'));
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
      expect(err).toContain('app-builder-lib bundled-7za fallback did not work');
      expect(err).toContain('app-builder-lib bundled 7za (unavailable)');
      // Still actionable, still names what to install.
      expect(err).toContain('winget install 7zip.7zip');
      expect(err).toContain('SKIP_7ZIP_FETCH=1');
      // And it never spent the download to find this out.
      expect(run.stdout).not.toContain('downloading');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  // ── L11 ────────────────────────────────────────────────────────────────
  // `SKIP_7ZIP_FETCH=1` used to return BEFORE the digest gate, so a
  // `7za.exe` already at OUT_FILE — left by a build with a different version
  // pin, restored from a CI cache, or planted by anything with local write
  // access — was packaged into the installer and SIGNED without ever being
  // verified. Every other path in the script is fail-closed; this one was
  // the exception.
  function runSkipFetchAgainst(contents: string | Buffer): {
    status: number | null;
    stdout: string;
    stderr: string;
    stillThere: boolean;
    outFile: string;
  } {
    const scratch = mkdtempSync(path.join(tmpdir(), 'sv-fetch7z-skip-'));
    try {
      mkdirSync(path.join(scratch, 'scripts'));
      copyFileSync(
        path.join(APP_DIR, 'scripts', 'fetch-7zip.mjs'),
        path.join(scratch, 'scripts', 'fetch-7zip.mjs'),
      );
      // The script derives OUT_DIR from its own location.
      const outDir = path.join(scratch, 'resources', '7zip', 'win');
      mkdirSync(outDir, { recursive: true });
      const outFile = path.join(outDir, '7za.exe');
      writeFileSync(outFile, contents);

      const run = spawnSync(process.execPath, [path.join(scratch, 'scripts', 'fetch-7zip.mjs')], {
        encoding: 'utf8',
        env: { ...process.env, SKIP_7ZIP_FETCH: '1' },
      });
      return {
        status: run.status,
        stdout: run.stdout,
        stderr: run.stderr,
        stillThere: existsSync(outFile),
        outFile,
      };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  it('deletes an unverified binary under SKIP_7ZIP_FETCH instead of packaging it', () => {
    const run = runSkipFetchAgainst('MZ this is not the pinned 7za.exe');
    expect(run.status).toBe(0);
    expect(run.stderr).toContain('does NOT match the pinned digest');
    // The load-bearing assertion: nothing unverified is left for
    // electron-builder to pick up and sign.
    expect(run.stillThere).toBe(false);
  }, 30_000);

  it('keeps a binary that DOES match the pin under SKIP_7ZIP_FETCH', () => {
    // Reconstructed from the script's own pin so the test cannot drift from
    // it: whatever bytes hash to SHA256_EXE are the bytes that ship. The real
    // binary is not in the repo, so this reads the pin and asserts the
    // mismatch branch is keyed on it rather than on "any file at all".
    const source = readFileSync(path.join(APP_DIR, 'scripts', 'fetch-7zip.mjs'), 'utf8');
    const pin = /const SHA256_EXE = '([0-9a-f]{64})'/.exec(source);
    expect(pin).not.toBeNull();
    const cached = path.join(APP_DIR, 'resources', '7zip', 'win', '7za.exe');
    if (!existsSync(cached)) return; // no fetched binary on this host
    // Bytes, not a utf8 round-trip — the digest is over the real file.
    const run = runSkipFetchAgainst(readFileSync(cached));
    expect(run.stillThere).toBe(true);
    expect(run.stdout).toContain('matches the pin');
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

// ---------------------------------------------------------------------------
// The Windows build harness must not be able to report success while producing
// nothing. The 0.9.0 build did exactly that: `VER` was hardcoded to the previous
// release, so electron-builder correctly built and signed `SyncVault Setup
// 0.9.0.exe` while the collect step copied `…0.8.1.exe` (absent), the signature
// check inspected a file that did not exist, and BUILD_RESULT=SUCCESS was still
// written. A release gate that cannot detect its own failure is worse than none.
// ---------------------------------------------------------------------------
describe('.win-build/build.bat', () => {
  const buildBat = readFileSync(path.join(REPO_ROOT, '.win-build', 'build.bat'), 'utf8');

  it('derives the version from package.json instead of hardcoding it', () => {
    expect(buildBat).not.toMatch(/set\s+"VER=\d+\.\d+\.\d+"/);
    expect(buildBat).toMatch(/node -p "require\('\.\/package\.json'\)\.version"/);
    expect(buildBat).toMatch(/set \/p VER=<"%TEMP%\\sv-ver\.txt"/);
  });

  it('fails the build when a collected artifact is missing', () => {
    expect(buildBat).toMatch(/if not exist "%SHARE%\\out\\%%~A".*goto :fail/);
  });

  it('fails the build when the installer is unsigned or signed by the wrong CN', () => {
    expect(buildBat).toMatch(/CN=SyncVault/);
    expect(buildBat).toMatch(/ERROR: installer is unsigned or the signer CN is not SyncVault/);
  });
});
