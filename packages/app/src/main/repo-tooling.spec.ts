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

// ---------------------------------------------------------------------------
// Windows Service mode — packaging invariants (defects 2 + 3)
// ---------------------------------------------------------------------------
// Both were found by running the real signed 0.9.0 installer in a Windows 11
// VM, and neither is reachable from any other test in this repo:
//
//   2. `syncvault service install` died with `ENOTDIR, not a directory`,
//      because node-windows creates its `daemon` folder next to the service
//      script and that script is inside `app.asar`. The fix points
//      node-windows somewhere real (`resolveServiceDaemonRoot` in
//      packages/service/src/cli/cli.ts) instead of unpacking the service
//      package — unpacking would strand `service-main.js` away from every one
//      of its imports and drag the whole dependency tree out of the archive.
//      An `asarUnpack: '@syncvault/service'` added later "to fix service mode"
//      would unpack thousands of files AND still not work; this pins the
//      decision.
//   3. The installer shipped no `syncvault` command at all, so the invocation
//      the docs have described since v0.2.3 could not be typed. `extraFiles`
//      puts `syncvault.cmd` next to SyncVault.exe.
// ---------------------------------------------------------------------------
describe('Windows Service mode packaging (defects 2 + 3)', () => {
  const builderYml = readFileSync(path.join(APP_DIR, 'electron-builder.yml'), 'utf8');
  /** Just the `asarUnpack:` list items, without the surrounding commentary. */
  const asarUnpackEntries = ((): string[] => {
    const lines = builderYml.split(/\r?\n/);
    const start = lines.findIndex((l) => l.startsWith('asarUnpack:'));
    expect(start, 'electron-builder.yml has no asarUnpack block').toBeGreaterThan(-1);
    const entries: string[] = [];
    for (const line of lines.slice(start + 1)) {
      if (!line.startsWith('  -')) break;
      entries.push(line);
    }
    return entries;
  })();

  it('keeps @syncvault/service and node-windows INSIDE app.asar', () => {
    // The service runs from the archive under ELECTRON_RUN_AS_NODE; only
    // node-windows's scratch directory has to be a real one, and that is
    // redirected in code, not unpacked.
    expect(asarUnpackEntries.join('\n')).not.toMatch(/@syncvault\/service|node-windows/);
  });

  it('unpacks only native binaries and the offline manual', () => {
    // A new entry here is a new pile of megabytes in a 120 MB installer, so it
    // should have to be argued for rather than appear.
    for (const entry of asarUnpackEntries) {
      expect(entry, `unexpected asarUnpack entry: ${entry}`).toMatch(/\*\.node|docs\/manual/);
    }
  });

  it('ships syncvault.cmd next to SyncVault.exe, and only on Windows', () => {
    // `extraFiles` (install root), NOT `extraResources` (resources/) — the
    // shim resolves SyncVault.exe and the CLI relative to its own directory.
    expect(builderYml).toMatch(
      /extraFiles:\s*\n\s*- from: build\/syncvault\.cmd\s*\n\s*to: syncvault\.cmd/,
    );
    // Scoped under `win:`. A top-level entry is additive across every platform
    // target in electron-builder and would land a .cmd in the AppImage/.deb.
    const winBlockStart = builderYml.indexOf('\nwin:\n');
    const nsisBlockStart = builderYml.indexOf('\nnsis:\n');
    const extraFilesAt = builderYml.indexOf('extraFiles:');
    expect(winBlockStart).toBeGreaterThan(-1);
    expect(extraFilesAt).toBeGreaterThan(winBlockStart);
    expect(extraFilesAt).toBeLessThan(nsisBlockStart);
  });

  it('gives the shim a CLI path that matches where the CLI is actually built', () => {
    const shim = readFileSync(path.join(APP_DIR, 'build', 'syncvault.cmd'), 'utf8');
    // `@syncvault/service`'s package.json "main" is dist/index.js; the CLI is
    // its sibling. If the build layout ever moves, this catches the shim.
    expect(shim).toContain(
      'resources\\app.asar\\node_modules\\@syncvault\\service\\dist\\cli\\cli.js',
    );
    // Without this the SCM/console would launch the Electron GUI instead of
    // the CLI, and nothing could read the CLI out of the archive.
    expect(shim).toContain('ELECTRON_RUN_AS_NODE=1');
    // A batch file with LF endings is a well-known way to lose the last line
    // of a command; keep it CRLF.
    expect(readFileSync(path.join(APP_DIR, 'build', 'syncvault.cmd')).includes('\r\n')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// .win-test/run-test.bat — the harness must not damage the machine it tests
// ---------------------------------------------------------------------------
describe('.win-test/run-test.bat', () => {
  const runBat = readFileSync(path.join(REPO_ROOT, '.win-test', 'run-test.bat'), 'utf8');

  it('guards the step-9 icacls on the data directory existing', () => {
    // When step 7 failed, C:\ProgramData\SyncVault did not exist and
    // `icacls "C:\ProgramData\SyncVault" /setowner … /T /C` walked
    // C:\ProgramData itself, emitting a wall of "Access is denied". It changed
    // nothing — but a test harness that reaches for the whole of ProgramData
    // when its subject is missing is one permission away from doing damage.
    // Asserted on the INTENT, not on one spelling of the path: the icacls
    // that carries /T must never be reachable without an existence check on
    // the data directory above it.
    const icacls = runBat.indexOf('icacls "%DATADIR%" /setowner');
    expect(icacls, 'the step-9 icacls line').toBeGreaterThan(-1);
    const before = runBat.slice(0, icacls);
    expect(before).toMatch(/if not exist "%DATADIR%"[\s\S]*goto :done/);
  });

  it('installs the service through the shipped syncvault.cmd', () => {
    // The point of defect 3: test the invocation a user can actually type.
    expect(runBat).toContain('syncvault.cmd');
  });
});

// ---------------------------------------------------------------------------
// .win-test/run-test.bat — ask the SCM about the name it actually has
// ---------------------------------------------------------------------------
// winsw's <id> is the SCM SERVICE name and <name> is only the DISPLAY name.
// node-windows derives <id> as `id + '.exe'`, so `SyncVault` is registered as
// `syncvault.exe`. `sc` and `Win32_Service` take the SERVICE name; `net start`
// accepts either.
//
// The harness asked `sc query SyncVault` and `Win32_Service Name='SyncVault'`.
// Both return nothing for a service that is registered AND running, so every
// STATE and identity line in the result file came back blank — and a run in
// which the service installed and started fine read as a failed install. An
// hour went into the wrong hypothesis before the name was the answer.
//
// The same mistake is in the shipped CLI (see `scmServiceName` in
// packages/service/src/cli/cli.ts) where it is worse: it exits non-zero before
// `svc.start()`, so a correctly registered service is never started.
describe('.win-test/run-test.bat service naming', () => {
  const runTest = readFileSync(path.join(REPO_ROOT, '.win-test', 'run-test.bat'), 'utf8');
  /** Comment lines document the trap deliberately — only real commands count. */
  const commands = runTest
    .split('\n')
    .filter((line) => !/^\s*REM\b/i.test(line))
    .join('\n');

  it('never asks sc about the display name', () => {
    expect(commands).not.toMatch(/\bsc\s+(query|qc|start|stop|delete)\s+"?SyncVault"?\s*$/im);
  });

  it('never filters Win32_Service on the display name', () => {
    expect(commands).not.toMatch(/Name='SyncVault'/);
  });

  it('uses the real service key for the SCM queries', () => {
    expect(commands).toMatch(/set\s+"SVCKEY=syncvault\.exe"/);
    expect(commands).toMatch(/Name='%SVCKEY%'/);
  });

  it('clears the winsw logs before each start it then reads back', () => {
    // They rotate and are never truncated, so an error from an earlier boot is
    // indistinguishable from an error from this start. A stale SQLITE_CANTOPEN
    // was nearly attributed to a run that had in fact succeeded.
    const clears = commands.match(/del \/Q "!DAEMONDIR!\\\*\.err\.log"/g) ?? [];
    const starts = commands.match(/^sc start "%SVCKEY%"/gm) ?? [];
    expect(starts.length).toBeGreaterThan(0);
    expect(clears.length).toBe(starts.length);
  });

  it('closes the GUI before starting the service — both bind 7432', () => {
    expect(commands).toMatch(/taskkill \/F \/IM SyncVault\.exe/);
  });

  it('deletes a pre-existing registration so the install path is really tested', () => {
    // "Service with id 'syncvault.exe' already exists" made `service install`
    // exit 1 on every boot after the first, so the install never ran again.
    expect(commands).toMatch(/sc delete "%SVCKEY%"/);
  });
});

// ---------------------------------------------------------------------------
// build/installer.nsh — an update must get past a running Windows Service
// ---------------------------------------------------------------------------
// electron-builder's stock `_CHECK_APP_RUNNING` (allowOnlyOneInstallerInstance
// .nsh) does not look for SyncVault.exe alone: it kills EVERY process whose
// path starts with $INSTDIR. In service mode that includes the winsw wrapper
// in `<install>\resources\daemon\syncvault.exe` and the SyncVault.exe child it
// runs as SYSTEM under ELECTRON_RUN_AS_NODE. Kill the child and winsw
// restarts it; kill the wrapper and the SCM restarts that. The check never
// sees an empty install dir, so the 0.10.0 installer aborted on every machine
// with the service installed: "SyncVault kann nicht geschlossen werden".
//
// Second half of the same trap: during an update the OLD uninstaller wipes
// $INSTDIR — including the `daemon` folder that holds the winsw wrapper and
// its XML. The service registration survives and points at a deleted exe, so
// the update would "succeed" with a dead backup service. The installer must
// carry the folder across and start the service again.
describe('build/installer.nsh service-mode update', () => {
  const nsh = readFileSync(path.join(APP_DIR, 'build', 'installer.nsh'), 'utf8');
  /** Comment lines explain the trap — only real NSIS statements count. */
  const code = nsh
    .split('\n')
    .filter((line) => !/^\s*;/.test(line))
    .join('\n');
  const macroBody = (name: string): string => {
    const m = new RegExp(`!macro ${name}\\b([\\s\\S]*?)!macroend`).exec(code);
    expect(m, `installer.nsh defines no ${name} macro`).not.toBeNull();
    return m?.[1] ?? '';
  };

  it('addresses the service by its SCM key, the one cli.ts registers', () => {
    // node-windows registers display name `SyncVault` as `syncvault.exe`
    // (see scmServiceName in packages/service/src/cli/cli.ts). `sc` only
    // understands the key; asking for `SyncVault` reports 1060 and the
    // installer would believe no service exists.
    const cli = readFileSync(
      path.join(REPO_ROOT, 'packages', 'service', 'src', 'cli', 'cli.ts'),
      'utf8',
    );
    expect(cli).toMatch(/WINDOWS_SERVICE_DISPLAY_NAME = 'SyncVault'/);
    expect(code).toMatch(/!define SYNCVAULT_SERVICE_KEY "syncvault\.exe"/);
    expect(code).not.toMatch(/\b(sc|sc\.exe")\s+\w+\s+"?SyncVault"?\s/i);
  });

  it('stops the service before closing the app, then stashes the daemon folder', () => {
    const body = macroBody('customCheckAppRunning');
    const stop = body.indexOf('net.exe" stop');
    const find = body.indexOf('!insertmacro FIND_PROCESS');
    const stash = body.indexOf('CopyFiles /SILENT "$INSTDIR\\resources\\daemon');
    expect(stop, 'no service stop in customCheckAppRunning').toBeGreaterThan(-1);
    // A GUI instance must still be closed, or it holds files open.
    expect(body).toContain('!insertmacro IS_POWERSHELL_AVAILABLE');
    expect(find).toBeGreaterThan(stop);
    // Stashed only once every process is gone.
    expect(stash).toBeGreaterThan(find);
  });

  // Service-mode review: the stock check's `Quit` (Cancel on "app is
  // running", or giving up) left the service stopped and backups dead.
  it('starts the service again on every way out that quits', () => {
    const body = macroBody('customCheckAppRunning');
    expect(body).not.toMatch(/!insertmacro _CHECK_APP_RUNNING/);
    expect(body).not.toMatch(/^\s*Quit\s*$/m);
    expect(body.match(/!insertmacro svRestoreAndQuit/g)?.length).toBeGreaterThanOrEqual(2);
    expect(macroBody('svRestoreAndQuit')).toMatch(/svRestoreDaemonAndService/);
    // …and on a failure later in the install.
    expect(code).toMatch(/Function \.onInstFailed\s*\n\s*!insertmacro svRestoreDaemonAndService/);
  });

  it('carries the daemon folder across the old uninstaller and restarts the service', () => {
    const check = macroBody('customCheckAppRunning');
    expect(check).toMatch(/CopyFiles[^\n]*\$INSTDIR\\resources\\daemon/);
    expect(macroBody('customInstall')).toMatch(/!insertmacro svRestoreDaemonAndService/);
    const restore = macroBody('svRestoreDaemonAndService');
    expect(restore).toMatch(/CopyFiles[^\n]*DAEMON_STASH[^\n]*\$INSTDIR\\resources/);
    // Restart only what was running before — an operator who stopped the
    // service on purpose must not find it running after an update.
    expect(restore).toMatch(/\$\{If\} \$SvServiceWasRunning == "1"/);
    expect(restore).toMatch(/net\.exe" start/);
  });

  it('declares what the stock check needs once customCheckAppRunning exists', () => {
    // allowOnlyOneInstallerInstance.nsh wraps `!include "getProcessInfo.nsh"`
    // and `Var pid` in `!ifmacrondef customCheckAppRunning`. We still insert
    // its _CHECK_APP_RUNNING, so without these makensis stops with
    // `Invalid command: "${GetProcessInfo}"` — only in a Windows build, which
    // no vitest run ever performs.
    expect(code).toMatch(/!include "getProcessInfo\.nsh"/);
    expect(code).toMatch(/^Var pid$/m);
  });

  it('removes the registration on a real uninstall, keeps it on an update', () => {
    const body = macroBody('customUnInstall');
    expect(body).toMatch(
      /\$\{IfNot\} \$\{isUpdated\}\s*\n\s*nsExec::Exec `"\$SYSDIR\\sc\.exe" delete/,
    );
  });

  it('snapshots the database to the Desktop on a real uninstall only', () => {
    // An update leaves every data dir alone; a backup folder per update (and
    // per silent auto-update) only litters the Desktop.
    const body = macroBody('customUnInstall');
    const guard = body.indexOf('${IfNot} ${isUpdated}', body.indexOf('sc.exe" delete'));
    expect(guard, 'no isUpdated guard around the Desktop backup').toBeGreaterThan(-1);
    expect(body.indexOf('$DESKTOP\\SyncVault-Backup')).toBeGreaterThan(guard);
    // No empty folder when there is nothing to back up.
    const firstCreate = body.indexOf('CreateDirectory "$R0"');
    expect(firstCreate).toBeGreaterThan(body.indexOf('${If} ${FileExists} "$APPDATA'));
  });

  it('parks the daemon folder somewhere only administrators can write (SEC-9)', () => {
    // $PLUGINSDIR is in the elevating user's own %TEMP%: any unelevated
    // process of that user could swap the wrapper before `net start` runs it
    // as the service account. The one use allowed is the display-only list of
    // blocking processes (svListBlockers): text for a dialog, never executed
    // and never used as a path.
    const outsideBlockerList = code.replace(/!macro svListBlockers\b[\s\S]*?!macroend/, '');
    expect(outsideBlockerList).not.toMatch(/\$PLUGINSDIR/);
    expect(code).toMatch(/!define SYNCVAULT_DAEMON_STASH "\$INSTDIR\.daemon-update"/);
    // Same location on both sides, or the restore silently finds nothing.
    expect(macroBody('customCheckAppRunning')).toMatch(
      /CopyFiles[^\n]*\$INSTDIR\\resources\\daemon\\\*\.\*" "\$\{SYNCVAULT_DAEMON_STASH\}"/,
    );
    const restore = macroBody('svRestoreDaemonAndService');
    expect(restore).toMatch(
      /CopyFiles[^\n]*"\$\{SYNCVAULT_DAEMON_STASH\}\\\*\.\*" "\$INSTDIR\\resources\\daemon"/,
    );
    expect(restore).toMatch(/RMDir \/r "\$\{SYNCVAULT_DAEMON_STASH\}"/);
  });

  it('asks whether the service runs BEFORE stopping it (INST-4)', () => {
    // `net stop` exits 2 for "not started" AND for "could not be stopped".
    const body = macroBody('customCheckAppRunning');
    const query = body.indexOf("Get-Service -Name '${SYNCVAULT_SERVICE_KEY}'");
    const stop = body.indexOf('net.exe" stop');
    expect(query, 'no Get-Service status query').toBeGreaterThan(-1);
    expect(stop).toBeGreaterThan(query);
  });

  it('never copies the service database (token, SMTP secret) to the Desktop (SEC-22)', () => {
    const body = macroBody('customUnInstall');
    expect(body).not.toMatch(/\$R0\\programdata/);
    // The folder comes from the locking helper; nothing is copied unless it
    // returned one.
    const lock = body.indexOf('!insertmacro svCreateLockedBackupDir "$R8" "$R9"');
    const guard = body.indexOf('${If} $R9 != ""', lock);
    const copy = body.indexOf('CopyFiles /SILENT "$R8\\SyncVault\\syncvault.db" "$R9"');
    expect(lock, 'the backup folder is not locked down').toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(lock);
    expect(copy).toBeGreaterThan(guard);
  });

  // Owner decision 2026-10-03: an UPDATE does not switch the service account
  // (user folders, shares and AI keys would break); the app offers it.
  it('does not switch the service account during an update', () => {
    expect(macroBody('customInstall')).not.toMatch(/service reconfigure/);
  });

  // Service-mode review: the 0.10.0 uninstaller running during this update
  // copies the service database (token, SMTP secret) to the Desktop.
  it('moves service database copies off the Desktop into a locked folder', () => {
    const relocate = macroBody('svRelocateDesktopServiceBackups');
    expect(macroBody('customInstall')).toMatch(/svRelocateDesktopServiceBackups/);
    expect(relocate).toMatch(/\$DESKTOP\\SyncVault-Backup-\*/);
    expect(relocate).toMatch(/svCreateLockedBackupDir/);
    expect(relocate).toMatch(/RMDir \/r "\$DESKTOP\\\$R7\\programdata"/);
  });

  // F7 (review 2026-10-04): CreateDirectory + a separate icacls left the
  // folder with ProgramData's inherited `Users:(CI)(AD)` in between, under a
  // predictable name — a user could pre-create (or junction) it and read the
  // copied database. The folder is now created WITH its protected ACL in one
  // call, under a random name, and refused unless SYSTEM/Administrators own it
  // and it is not a reparse point.
  describe('locked backup folder (F7)', () => {
    const create = (): string => macroBody('svCreateLockedBackupDir');
    const encoded = (): string => {
      const m = /!define SV_LOCKED_DIR_PS "([A-Za-z0-9+/=]+)"/.exec(code);
      expect(m, 'no SV_LOCKED_DIR_PS define').not.toBeNull();
      return Buffer.from(m?.[1] ?? '', 'base64').toString('utf16le');
    };

    // Found in the Windows 11 VM: the folder was created but stayed EMPTY.
    // nsExec::ExecToStack merges stderr into the output, and Windows
    // PowerShell writes `#< CLIXML` progress records there — the returned
    // path never matched. The installer now picks the (random) name itself
    // and judges the script by its exit code alone.
    it('names the folder itself (GUID) and judges the script by exit code, not output', () => {
      expect(create()).toMatch(/CoCreateGuid/);
      expect(create()).toMatch(/SetEnvironmentVariable\(t "SV_BACKUP_DIR"/);
      expect(create()).toMatch(/nsExec::Exec `[^\n]*-EncodedCommand \$\{SV_LOCKED_DIR_PS\}/);
      expect(create()).not.toMatch(/ExecToStack/);
      expect(create()).not.toMatch(/CreateDirectory "\$\{OUT\}"/);
      expect(create()).not.toMatch(/icacls/);
    });

    it('creates atomically with a protected ACL, silently', () => {
      const ps = encoded();
      expect(ps).toContain('$env:SV_BACKUP_DIR');
      expect(ps).toContain("$ProgressPreference = 'SilentlyContinue'");
      expect(ps).not.toMatch(/Console\]::Out|Write-Output/);
      expect(ps).toMatch(/SetAccessRuleProtection\(\$true, \$false\)/);
      expect(ps).toMatch(/\[System\.IO\.Directory\]::CreateDirectory\(\$dir, \$acl\)/);
      // An existing folder is never reused.
      expect(ps.indexOf('Test-Path')).toBeGreaterThan(-1);
      expect(ps.indexOf('Test-Path')).toBeLessThan(ps.indexOf('CreateDirectory'));
    });

    it('refuses a folder that is a reparse point or not owned by SYSTEM/Administrators', () => {
      const ps = encoded();
      const created = ps.indexOf('CreateDirectory');
      expect(ps.indexOf('ReparsePoint')).toBeGreaterThan(created);
      expect(ps.indexOf('GetOwner')).toBeGreaterThan(created);
      expect(ps).toContain("'S-1-5-32-544'");
      expect(ps).toContain("'S-1-5-18'");
      expect(ps).not.toMatch(/'S-1-5-32-545'/);
    });

    it('documents the encoded script verbatim next to it', () => {
      // The define is unreadable; the comment block above it is what a
      // reviewer reads, so the two must not drift.
      const doc = /; SV_LOCKED_DIR_PS source:\n((?:; {2}.*\n)+)/.exec(nsh);
      expect(doc, 'no "; SV_LOCKED_DIR_PS source:" comment block').not.toBeNull();
      const source = (doc?.[1] ?? '')
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => l.slice(3))
        .join('\n');
      expect(encoded()).toBe(source);
    });

    it('skips the copy, out loud, when no folder could be created', () => {
      const body = macroBody('customUnInstall');
      expect(body).toMatch(/NOT backed up/);
    });
  });

  // F4 (review 2026-10-04): `daemon\*.*` is true for an empty or partial
  // folder, so the restore was skipped and the stash deleted anyway; and a
  // failed CopyFiles went unnoticed. Both files winsw needs are checked by
  // name, copy errors are caught, and the stash is deleted only once both
  // files are verified in place.
  describe('daemon stash integrity (F4)', () => {
    it('decides the restore on syncvault.exe AND syncvault.xml, not on any file', () => {
      const restore = macroBody('svRestoreDaemonAndService');
      expect(restore).not.toMatch(/daemon\\\*\.\*"\s*$/m);
      expect(restore).toMatch(/\$INSTDIR\\resources\\daemon\\syncvault\.exe/);
      expect(restore).toMatch(/\$INSTDIR\\resources\\daemon\\syncvault\.xml/);
      expect(restore).toMatch(/SYNCVAULT_DAEMON_STASH\}\\syncvault\.exe/);
      expect(restore).toMatch(/SYNCVAULT_DAEMON_STASH\}\\syncvault\.xml/);
    });

    it('checks for errors after copying the stash back', () => {
      const restore = macroBody('svRestoreDaemonAndService');
      expect(restore).toMatch(
        /ClearErrors\s*\n\s*CopyFiles[^\n]*SYNCVAULT_DAEMON_STASH[^\n]*\n\s*\$\{If\} \$\{Errors\}/,
      );
    });

    it('deletes the stash only after both files are verified in the install dir', () => {
      const restore = macroBody('svRestoreDaemonAndService');
      const rm = restore.indexOf('RMDir /r "${SYNCVAULT_DAEMON_STASH}"');
      const verify = restore.lastIndexOf('$INSTDIR\\resources\\daemon\\syncvault.xml', rm);
      expect(rm).toBeGreaterThan(-1);
      expect(verify).toBeGreaterThan(restore.indexOf('CopyFiles'));
      // Kept — and said — when they are not there.
      expect(restore).toMatch(/MessageBox[^\n]*SYNCVAULT_DAEMON_STASH/);
    });

    it('aborts the update (service restarted) when the stash itself cannot be written', () => {
      const check = macroBody('customCheckAppRunning');
      expect(check).toMatch(
        /ClearErrors\s*\n\s*CopyFiles[^\n]*\$INSTDIR\\resources\\daemon[^\n]*\n\s*\$\{If\} \$\{Errors\}/,
      );
      const err = check.indexOf('${If} ${Errors}');
      expect(check.indexOf('!insertmacro svRestoreAndQuit', err)).toBeGreaterThan(err);
    });
  });

  // F3 (review 2026-10-04): when the OLD uninstaller fails, electron-builder's
  // handleUninstallResult shows a message and QUITS — .onInstFailed is never
  // reached, so the stopped service stayed stopped (and its daemon folder
  // possibly half-deleted). customUnInstallCheck replaces that check.
  describe('failed old uninstaller (F3)', () => {
    for (const name of ['customUnInstallCheck', 'customUnInstallCheckCurrentUser']) {
      it(`${name} restores the daemon and restarts the service before quitting`, () => {
        const body = macroBody(name);
        const inner = body.includes('svUninstallCheck') ? macroBody('svUninstallCheck') : body;
        expect(inner).toMatch(/\$R0 != 0/);
        const restore = inner.indexOf('!insertmacro svRestoreDaemonAndService');
        expect(restore).toBeGreaterThan(-1);
        expect(inner.indexOf('Quit')).toBeGreaterThan(restore);
        expect(inner).toMatch(/SetErrorLevel 2/);
        // electron-builder's own behaviour on a launch error is kept.
        expect(inner).toMatch(/\$\{Errors\}/);
      });
    }

    it('documents the extraction-cancel path it cannot reach', () => {
      expect(nsh).toMatch(/;[^\n]*(extract|7za)[^\n]*/i);
    });
  });

  it('says so out loud when the service does not come back', () => {
    // A backup service that silently stays down after an update is exactly
    // the silent misbehaviour CLAUDE.md forbids.
    expect(macroBody('svRestoreDaemonAndService')).toMatch(/MessageBox[^\n]*\/SD IDOK/);
  });

  // A real user hit "SyncVault kann nicht geschlossen werden" on a 0.10.0 →
  // 0.10.1 update, and nobody could tell WHICH process blocked it. The dialog
  // now names them (at most five), found with the very rule FIND_PROCESS uses.
  // The list is display-only: when it cannot be built, the dialog is exactly
  // what it was before — this must never make the installer worse.
  describe('blocking processes named in the "cannot be closed" dialog', () => {
    const list = (): string => macroBody('svListBlockers');
    const encoded = (): string => {
      const m = /!define SV_BLOCKERS_PS "([A-Za-z0-9+/=]+)"/.exec(code);
      expect(m, 'no SV_BLOCKERS_PS define').not.toBeNull();
      return Buffer.from(m?.[1] ?? '', 'base64').toString('utf16le');
    };

    it('documents the encoded script verbatim next to it', () => {
      const doc = /; SV_BLOCKERS_PS source:\n((?:; {2}.*\n)+)/.exec(nsh);
      expect(doc, 'no "; SV_BLOCKERS_PS source:" comment block').not.toBeNull();
      const source = (doc?.[1] ?? '')
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => l.slice(3))
        .join('\n');
      expect(encoded()).toBe(source);
    });

    it('takes its inputs only from SV_INSTDIR and SV_BLOCKERS_OUT', () => {
      const ps = encoded();
      expect([...new Set(ps.match(/\$env:\w+/g) ?? [])].sort()).toEqual([
        '$env:SV_BLOCKERS_OUT',
        '$env:SV_INSTDIR',
      ]);
      expect(ps).not.toMatch(/\$args|param\s*\(/i);
      // Nothing is spliced into the script text: the define goes in as is.
      expect(list()).toMatch(/-EncodedCommand \$\{SV_BLOCKERS_PS\}`/);
    });

    it('selects with the FIND_PROCESS rule, at most five processes', () => {
      const ps = encoded();
      expect(ps).toContain('Get-CimInstance -ClassName Win32_Process');
      expect(ps).toContain("$_.Path -and $_.Path.StartsWith($dir, 'CurrentCultureIgnoreCase')");
      expect(ps).toContain('Select-Object -First 5');
      // Drift guard: the rule mirrored here is electron-builder's.
      const builder = readFileSync(
        path.join(
          REPO_ROOT,
          'node_modules',
          'app-builder-lib',
          'templates',
          'nsis',
          'include',
          'allowOnlyOneInstallerInstance.nsh',
        ),
        'utf8',
      );
      expect(builder).toContain(
        "$$_.Path -and $$_.Path.StartsWith('$INSTDIR', 'CurrentCultureIgnoreCase')",
      );
      // Only where FIND_PROCESS itself used that rule (not its tasklist
      // fallback) — otherwise the list could name other processes.
      expect(list()).toMatch(/\$\{If\} \$IsPowerShellAvailable == 0/);
    });

    it('writes one line per process, UTF-16LE without BOM, never through an existing name', () => {
      const ps = encoded();
      expect(ps).toContain("$ErrorActionPreference = 'Stop'");
      expect(ps).toContain("$ProgressPreference = 'SilentlyContinue'");
      expect(ps).toContain("'{0} (PID {1}, {2}) - {3}' -f $p.Name, $p.ProcessId, $who, $p.Path");
      // The owner lookup may fail (process gone, access denied) without
      // failing the list.
      expect(ps).toMatch(/try \{[^\n]*Invoke-CimMethod -InputObject \$p -MethodName GetOwner/);
      expect(ps).toContain('New-Object System.Text.UnicodeEncoding($false, $false)');
      expect(ps).toContain('-join "`r`n"');
      // The file sits in the elevating user's %TEMP%: a name planted there
      // beforehand (file, hard link, symlink) fails the script instead of
      // being written through by an elevated process.
      expect(ps).toContain('[System.IO.FileMode]::CreateNew');
      expect(ps).not.toMatch(/Out-File|Set-Content|WriteAllText|Console\]::Out|Write-Output/);
      expect(ps.trimEnd().endsWith('exit 0')).toBe(true);
    });

    it('passes its inputs as environment variables and clears them after the call', () => {
      const body = list();
      const exec = body.indexOf('-EncodedCommand ${SV_BLOCKERS_PS}');
      expect(exec, 'no -EncodedCommand ${SV_BLOCKERS_PS}').toBeGreaterThan(-1);
      for (const name of ['SV_INSTDIR', 'SV_BLOCKERS_OUT']) {
        const set = body.search(new RegExp(`SetEnvironmentVariable\\(t "${name}", t [^)]+\\)`));
        const clear = body.indexOf(`SetEnvironmentVariable(t "${name}", p 0)`);
        expect(set, `${name} is never set`).toBeGreaterThan(-1);
        expect(set).toBeLessThan(exec);
        expect(clear, `${name} is never cleared`).toBeGreaterThan(exec);
      }
      expect(body).toMatch(
        /nsExec::Exec `"\$SYSDIR\\WindowsPowerShell\\v1\.0\\powershell\.exe" -NoProfile -NonInteractive -EncodedCommand \$\{SV_BLOCKERS_PS\}`/,
      );
    });

    it('judges the script by exit code, then reads at most five lines and deletes the file', () => {
      const body = list();
      // Never parse nsExec output: stderr carries `#< CLIXML` records.
      expect(body).not.toMatch(/ExecToStack/);
      const pop = /nsExec::Exec[^\n]*\n\s*Pop (\$\w+)/.exec(body);
      expect(pop, 'exit code not popped right after nsExec::Exec').not.toBeNull();
      const gate = body.indexOf(`\${If} ${pop?.[1] ?? '?'} == 0`);
      const open = body.indexOf('FileOpen');
      expect(gate).toBeGreaterThan(body.indexOf('nsExec::Exec'));
      expect(open).toBeGreaterThan(gate);
      // $PLUGINSDIR exists in the uninstaller only after InitPluginsDir.
      expect(body.indexOf('InitPluginsDir')).toBeGreaterThan(-1);
      expect(body.indexOf('InitPluginsDir')).toBeLessThan(body.indexOf('$PLUGINSDIR'));
      expect(body).toMatch(/FileReadUTF16LE/);
      expect(body).toMatch(/\$\{LoopUntil\} \$\w+ >= 5/);
      expect(body).toMatch(/DetailPrint/);
      expect(body.lastIndexOf('Delete')).toBeGreaterThan(body.indexOf('FileClose'));
      // A failed script leaves nothing from an earlier retry in the list.
      // (macroBody starts with the parameter list: ` OUT`.)
      expect(body).toMatch(/^\s*OUT\s*\n\s*StrCpy \$\{OUT\} ""/);
      // Display-only: the content is never executed, copied or used as a path.
      expect(body).not.toMatch(/CopyFiles|ExecWait|ExecShell|Rename/);
    });

    it('clears the line buffer before every read and stops on an empty one', () => {
      // A read that returns nothing must never repeat a stale value. Found by
      // running this macro under wine: built with the Linux makensis from
      // electron-builder's cache (a newer snapshot than its 3.04 stubs),
      // FileReadUTF16LE neither read nor set the error flag, and the dialog
      // listed the register's old content five times — on Windows that is
      // the installer's own process name, from GetProcessInfo.
      const body = list();
      const read = /FileReadUTF16LE \$\w+ (\$\w+)/.exec(body);
      expect(read, 'no FileReadUTF16LE').not.toBeNull();
      const line = (read?.[1] ?? '').replace('$', '\\$');
      const at = read?.index ?? -1;
      const clear = body.lastIndexOf(`StrCpy ${read?.[1] ?? '?'} ""`, at);
      expect(clear, 'line buffer not cleared before the read').toBeGreaterThan(
        body.lastIndexOf('${Do}', at),
      );
      expect(body.slice(at)).toMatch(
        new RegExp(
          `\\$\\{If\\} \\$\\{Errors\\}\\s*\\n\\s*\\$\\{OrIf\\} ${line} == ""\\s*\\n\\s*\\$\\{Break\\}`,
        ),
      );
    });

    it('leaves the retry loop registers alone and restores what it borrows', () => {
      const body = list();
      // $R0 is FIND_PROCESS's result, $R1 the retry counter.
      expect(body).not.toMatch(/\$R\d/);
      const pushed = [...body.matchAll(/^\s*Push (\$\d)\s*$/gm)].map((m) => m[1]);
      expect(pushed.length).toBeGreaterThan(0);
      const pops = [...body.matchAll(/^\s*Pop (\$\d)\s*$/gm)].map((m) => m[1]);
      expect(pops.slice(-pushed.length)).toEqual([...pushed].reverse());
    });

    it('adds the list to the appCannotBeClosed dialog only when there is one, Retry/Cancel unchanged', () => {
      const body = macroBody('customCheckAppRunning');
      expect(code).toMatch(/^Var SvBlockers$/m);
      const retry = body.indexOf('${If} $R1 > 3');
      const collect = body.indexOf('!insertmacro svListBlockers $SvBlockers');
      const box = body.indexOf(
        'MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)$SvBlockers" /SD IDCANCEL IDRETRY svWaitApp',
      );
      expect(retry).toBeGreaterThan(-1);
      expect(collect).toBeGreaterThan(retry);
      expect(box).toBeGreaterThan(collect);
      expect(body).toMatch(
        /\$\{If\} \$SvBlockers != ""\s*\n\s*StrCpy \$SvBlockers "\$\\r\$\\n\$\\r\$\\nNoch aktiv \/ Still running:\$SvBlockers"/,
      );
      expect(body.match(/\$\(appCannotBeClosed\)/g)?.length).toBe(1);
      expect(body.indexOf('!insertmacro svRestoreAndQuit', box)).toBeGreaterThan(box);
    });
  });
});

// ---------------------------------------------------------------------------
// build/installer.nsh really compiles (TST-21)
// ---------------------------------------------------------------------------
// The string checks above cannot see an NSIS error. The first version of the
// service-mode fix died in makensis with `Invalid command: "${GetProcessInfo}"`
// — something only a Windows build would ever have shown. electron-builder
// caches a Linux makensis; compile the real installer.nsh against stubs of the
// electron-builder macros it relies on, with -WX like electron-builder does,
// once as installer and once as uninstaller.
describe('build/installer.nsh compiles with makensis', () => {
  const nsisRoot = path.join(
    process.env['HOME'] ?? '',
    '.cache',
    'electron-builder',
    'nsis',
    'nsis-3.0.4.1-nsis-3.0.4.1',
  );
  const makensis = path.join(nsisRoot, 'linux', 'makensis');

  // electron-builder's REAL process macros (FIND_PROCESS / KILL_PROCESS,
  // getProcessInfo) — our customCheckAppRunning drives them directly now.
  const builderInclude = path.join(
    REPO_ROOT,
    'node_modules',
    'app-builder-lib',
    'templates',
    'nsis',
    'include',
  );
  const itIfMakensis =
    process.platform === 'linux' && existsSync(makensis) && existsSync(builderInclude)
      ? it
      : it.skip;
  const stub = [
    'Unicode true',
    '!addincludedir "${STUBDIR}"',
    '!addincludedir "${BUILDER_INCLUDE}"',
    '!define APP_EXECUTABLE_FILENAME "SyncVault.exe"',
    '!define INSTALL_MODE_PER_ALL_USERS',
    'LoadLanguageFile "${NSISDIR}\\Contrib\\Language files\\English.nlf"',
    'LangString appRunning ${LANG_ENGLISH} "running"',
    'LangString appClosing ${LANG_ENGLISH} "closing"',
    'LangString appCannotBeClosed ${LANG_ENGLISH} "cannot be closed"',
    'LangString uninstallFailed ${LANG_ENGLISH} "uninstall failed"',
    '!macro _isUpdated _a _b _t _f',
    '  StrCmp "" "" `${_t}` `${_f}`',
    '!macroend',
    '!define isUpdated `"" isUpdated ""`',
    '!include "${INSTALLER_NSH}"',
    '!include "allowOnlyOneInstallerInstance.nsh"',
    'OutFile "${OUTFILE}"',
    'RequestExecutionLevel admin',
    '!ifdef BUILD_UNINSTALLER',
    'Section "un.x"',
    '  !insertmacro CHECK_APP_RUNNING',
    '  !insertmacro customUnInstall',
    'SectionEnd',
    '!insertmacro customUnInstallSection',
    'Section "x"',
    '  WriteUninstaller "$TEMP\\u.exe"',
    'SectionEnd',
    '!else',
    // electron-builder runs customUnInstallCheck inside its Function
    // handleUninstallResult, with the old uninstaller's exit code in $R0.
    'Function stubHandleUninstallResult',
    '  !insertmacro customUnInstallCheck',
    '  !insertmacro customUnInstallCheckCurrentUser',
    'FunctionEnd',
    'Section "x"',
    '  InitPluginsDir',
    '  !insertmacro CHECK_APP_RUNNING',
    '  Call stubHandleUninstallResult',
    '  !insertmacro customInstall',
    'SectionEnd',
    '!endif',
  ].join('\n');

  for (const variant of ['installer', 'uninstaller'] as const) {
    itIfMakensis(`compiles as the ${variant}`, () => {
      const scratch = mkdtempSync(path.join(tmpdir(), 'sv-nsis-'));
      try {
        const inc = path.join(scratch, 'inc');
        mkdirSync(inc);
        // nsProcess.nsh is a plugin header electron-builder ships separately;
        // nothing used here calls it.
        writeFileSync(path.join(inc, 'nsProcess.nsh'), '!define nsProcess::FindProcess "!error"\n');
        const nsi = path.join(scratch, 'stub.nsi');
        writeFileSync(nsi, stub);
        const args = [
          '-WX',
          '-INPUTCHARSET',
          'UTF8',
          `-DSTUBDIR=${inc}`,
          `-DBUILDER_INCLUDE=${builderInclude}`,
          `-DINSTALLER_NSH=${path.join(APP_DIR, 'build', 'installer.nsh')}`,
          `-DOUTFILE=${path.join(scratch, 'out.exe')}`,
          ...(variant === 'uninstaller' ? ['-DBUILD_UNINSTALLER'] : []),
          nsi,
        ];
        const res = spawnSync(makensis, args, {
          encoding: 'utf8',
          env: { ...process.env, NSISDIR: nsisRoot },
        });
        expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });
  }
});
