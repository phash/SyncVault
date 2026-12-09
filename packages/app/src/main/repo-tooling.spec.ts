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
  readdirSync,
} from 'node:fs';
import { glob as fsGlob } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { parse as parseYaml } from 'yaml';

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

    for (const name of ['dist:nsis']) {
      expect(all[`pre${name}`]).toContain('predist');
    }
  });
});

// ---------------------------------------------------------------------------
// No portable build (review 2026-11-12 #12/#113/#114, owner decision)
// ---------------------------------------------------------------------------
// The portable exe ran from a %TEMP% folder its wrapper deletes on exit:
// autostart, the syncvault:// handler and relaunch pointed into it, a second
// double-click deleted files from under the running instance, auto-update
// ran the per-machine setup, and elevation started scripts from a
// user-writable folder. The owner dropped the target instead of patching
// each path; nothing may bring it back by accident.
describe('no portable build (#12/#113/#114)', () => {
  it('electron-builder.yml builds no portable target and has no portable block', () => {
    const cfg = parseYaml(readFileSync(path.join(APP_DIR, 'electron-builder.yml'), 'utf8')) as {
      win?: { target?: Array<string | { target?: string }> };
      portable?: unknown;
    };
    const targets = (cfg.win?.target ?? []).map((t) => (typeof t === 'string' ? t : t.target));
    expect(targets).toContain('nsis');
    expect(targets).not.toContain('portable');
    expect(cfg.portable).toBeUndefined();
  });

  it('has no dist:portable script', () => {
    const all = scripts();
    expect(Object.keys(all).filter((k) => /portable/i.test(k))).toEqual([]);
  });

  it('leaves no portable detection in the main process', () => {
    const mainDir = path.join(APP_DIR, 'src', 'main');
    expect(existsSync(path.join(mainDir, 'portable.ts'))).toBe(false);
    const offenders = readdirSync(mainDir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
      .filter((f) =>
        /PORTABLE_EXECUTABLE|isPortableBuild/.test(readFileSync(path.join(mainDir, f), 'utf8')),
      );
    expect(offenders).toEqual([]);
  });

  it('the Windows build harness collects no portable artifact', () => {
    const bat = readFileSync(path.join(REPO_ROOT, '.win-build', 'build.bat'), 'utf8');
    expect(bat).not.toMatch(/portable/i);
  });
});

// ---------------------------------------------------------------------------
// Native modules: a failed rebuild must stop the build (0.10.2 Linux build)
// ---------------------------------------------------------------------------
// `copy-workspace-deps.mjs` gave `node-gyp rebuild` 120 s on a loaded host,
// logged "rebuild failed" and went on; electron-builder then packed an
// AppImage and a .deb WITHOUT better_sqlite3.node — an app that cannot open
// its database. Caught by hand before the deploy. Now the rebuild throws, the
// script exits non-zero (stopping `predist`), and an afterPack hook checks the
// packed .node files themselves: present, built for the target OS, and for
// Electron's ABI rather than the build host's Node.
describe('native modules: rebuild and packaged check', () => {
  const load = () => import('../../scripts/native-modules.mjs');
  const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
  const PE = Buffer.from('MZ');

  /** A module folder as copy-workspace-deps leaves it, before the rebuild. */
  function moduleDir(root: string, name: string): string {
    const dir = path.join(root, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'binding.gyp'), '{}');
    return dir;
  }

  /** Writes what the packaged app would carry under app.asar.unpacked. */
  function packaged(appOutDir: string, files: Record<string, Buffer>): void {
    for (const [rel, body] of Object.entries(files)) {
      const p = path.join(appOutDir, 'resources', 'app.asar.unpacked', 'node_modules', rel);
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, body);
    }
  }
  const binary = (magic: Buffer, symbol: string): Buffer =>
    Buffer.concat([magic, Buffer.from(`\0padding\0${symbol}\0`)]);
  const SQLITE = 'better-sqlite3/build/Release/better_sqlite3.node';
  const KEYTAR = 'keytar/build/Release/keytar.node';

  it('throws when node-gyp is killed by the timeout, naming the reason, and writes no sentinel', async () => {
    const { rebuildNativeModule } = await load();
    const root = mkdtempSync(path.join(tmpdir(), 'sv-native-'));
    try {
      const dir = moduleDir(root, 'better-sqlite3');
      const killed = Object.assign(new Error('spawnSync /bin/sh ETIMEDOUT'), {
        signal: 'SIGTERM',
        stderr: Buffer.from("gyp info spawn make\ngyp info spawn args [ 'BUILDTYPE=Release' ]"),
      });
      expect(() =>
        rebuildNativeModule({
          mod: 'better-sqlite3',
          modDir: dir,
          electronVersion: '42.11.10',
          exec: () => {
            throw killed;
          },
        }),
      ).toThrow(/better-sqlite3.*(SIGTERM|timed out)/);
      expect(existsSync(path.join(dir, '.electron-abi-42.11.10'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('throws when node-gyp "succeeds" but the module binary is missing', async () => {
    const { rebuildNativeModule } = await load();
    const root = mkdtempSync(path.join(tmpdir(), 'sv-native-'));
    try {
      const dir = moduleDir(root, 'better-sqlite3');
      // Only the side product: the generic "some .node exists" check would pass.
      mkdirSync(path.join(dir, 'build', 'Release'), { recursive: true });
      writeFileSync(path.join(dir, 'build', 'Release', 'test_extension.node'), ELF);
      expect(() =>
        rebuildNativeModule({
          mod: 'better-sqlite3',
          modDir: dir,
          electronVersion: '42.11.10',
          exec: () => Buffer.from(''),
        }),
      ).toThrow(/better_sqlite3\.node/);
      expect(existsSync(path.join(dir, '.electron-abi-42.11.10'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('writes the sentinel only after the binary is there, and skips on it next time', async () => {
    const { rebuildNativeModule } = await load();
    const root = mkdtempSync(path.join(tmpdir(), 'sv-native-'));
    try {
      const dir = moduleDir(root, 'keytar');
      const calls: string[] = [];
      const exec = (cmd: string): Buffer => {
        calls.push(cmd);
        mkdirSync(path.join(dir, 'build', 'Release'), { recursive: true });
        writeFileSync(path.join(dir, 'build', 'Release', 'keytar.node'), ELF);
        return Buffer.from('');
      };
      const args = { mod: 'keytar', modDir: dir, electronVersion: '42.11.10', exec };
      expect(rebuildNativeModule(args)).toBe('rebuilt');
      expect(calls[0]).toContain('--runtime=electron');
      expect(calls[0]).toContain('--target=42.11.10');
      expect(existsSync(path.join(dir, '.electron-abi-42.11.10'))).toBe(true);
      expect(rebuildNativeModule(args)).toBe('up-to-date');
      expect(calls).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('hands node-gyp far more than the 120 s that killed the 0.10.2 build', async () => {
    const { rebuildNativeModule, REBUILD_TIMEOUT_MS } = await load();
    expect(REBUILD_TIMEOUT_MS).toBeGreaterThanOrEqual(10 * 60_000);
    const root = mkdtempSync(path.join(tmpdir(), 'sv-native-'));
    try {
      const dir = moduleDir(root, 'keytar');
      const seen: object[] = [];
      rebuildNativeModule({
        mod: 'keytar',
        modDir: dir,
        electronVersion: '42.11.10',
        exec: (_cmd: string, options: object) => {
          seen.push(options);
          mkdirSync(path.join(dir, 'build', 'Release'), { recursive: true });
          writeFileSync(path.join(dir, 'build', 'Release', 'keytar.node'), ELF);
          return Buffer.from('');
        },
      });
      expect(seen).toEqual([expect.objectContaining({ timeout: REBUILD_TIMEOUT_MS })]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rebuildAll reports every module that failed and still tries the rest', async () => {
    const { rebuildAll } = await load();
    const tried: string[] = [];
    const failed = rebuildAll({
      mods: ['better-sqlite3', 'cpu-features', 'keytar'],
      modsDir: '/nowhere',
      electronVersion: '42.11.10',
      rebuild: ({ mod }) => {
        tried.push(mod);
        if (mod === 'better-sqlite3') throw new Error('better-sqlite3: node-gyp rebuild failed');
        return mod === 'cpu-features' ? 'no-binding' : 'rebuilt';
      },
      log: () => undefined,
      logError: () => undefined,
    });
    expect(failed).toEqual(['better-sqlite3']);
    expect(tried).toEqual(['better-sqlite3', 'cpu-features', 'keytar']);
  });

  it('copy-workspace-deps.mjs exits non-zero on the list rebuildAll returns', () => {
    const src = readFileSync(path.join(APP_DIR, 'scripts', 'copy-workspace-deps.mjs'), 'utf8');
    expect(src).toContain("from './native-modules.mjs'");
    expect(src).not.toMatch(/execSync\(\s*`npx node-gyp/);
    expect(src).toMatch(
      /const failed = rebuildAll\(\{[^}]*\}\);\s*\nif \(failed\.length > 0\) \{\n[^\n]*\n\s*process\.exit\(1\);\n\}/,
    );
  });

  // Review 2026-11-12 #145: cpu-features left with the SFTP stack, yet every
  // predist still printed "cpu-features not found" among exactly the native
  // module messages that must never be ignored.
  it('copy-workspace-deps.mjs lists only native modules a workspace package declares', () => {
    const src = readFileSync(path.join(APP_DIR, 'scripts', 'copy-workspace-deps.mjs'), 'utf8');
    const list = /const NATIVE_MODULES = \[([^\]]*)\]/.exec(src)?.[1];
    expect(list).toBeDefined();
    const mods = [...(list ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(mods.length).toBeGreaterThan(0);
    const declared = new Set<string>();
    for (const pkg of ['core', 'service', 'app']) {
      const json = JSON.parse(
        readFileSync(path.join(REPO_ROOT, 'packages', pkg, 'package.json'), 'utf8'),
      ) as Record<string, Record<string, string> | undefined>;
      for (const field of ['dependencies', 'optionalDependencies', 'devDependencies']) {
        for (const name of Object.keys(json[field] ?? {})) declared.add(name);
      }
    }
    expect(mods.filter((m) => m === undefined || !declared.has(m))).toEqual([]);
  });

  it('takes the reference ABI from the Electron it packed, named as electron-builder names it', async () => {
    const { packedExecutable } = await load();
    // electron-builder's own rule (platformPackager.js): only the Linux
    // packager has an executableName; Windows uses appInfo.productFilename.
    // The 0.10.3 VM build died on `win-unpacked\\undefined.exe`.
    const appInfo = { productFilename: 'SyncVault' };
    expect(
      packedExecutable({
        appOutDir: '/out/linux-unpacked',
        electronPlatformName: 'linux',
        packager: { executableName: 'syncvault', appInfo },
      }),
    ).toBe(path.join('/out/linux-unpacked', 'syncvault'));
    expect(
      packedExecutable({
        appOutDir: '/out/win-unpacked',
        electronPlatformName: 'win32',
        packager: { appInfo },
      }),
    ).toBe(path.join('/out/win-unpacked', 'SyncVault.exe'));
  });

  it('accepts a packed app whose modules are built for the target OS and ABI', async () => {
    const { verifyPackagedNatives } = await load();
    const out = mkdtempSync(path.join(tmpdir(), 'sv-packed-'));
    try {
      packaged(out, {
        [SQLITE]: binary(ELF, 'node_register_module_v146'),
        [KEYTAR]: binary(ELF, 'napi_register_module_v1'),
      });
      expect(verifyPackagedNatives({ appOutDir: out, platform: 'linux', abi: '146' })).toEqual([]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it('names a missing better_sqlite3.node (the 0.10.2 AppImage)', async () => {
    const { verifyPackagedNatives } = await load();
    const out = mkdtempSync(path.join(tmpdir(), 'sv-packed-'));
    try {
      packaged(out, { [KEYTAR]: binary(ELF, 'napi_register_module_v1') });
      const problems = verifyPackagedNatives({ appOutDir: out, platform: 'linux', abi: '146' });
      expect(problems.join('\n')).toMatch(/better_sqlite3\.node.*missing/);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it('refuses a module built for the build host Node instead of Electron', async () => {
    const { verifyPackagedNatives } = await load();
    const out = mkdtempSync(path.join(tmpdir(), 'sv-packed-'));
    try {
      packaged(out, {
        [SQLITE]: binary(ELF, 'node_register_module_v147'),
        [KEYTAR]: binary(ELF, 'napi_register_module_v1'),
      });
      const problems = verifyPackagedNatives({ appOutDir: out, platform: 'linux', abi: '146' });
      expect(problems.join('\n')).toMatch(/better_sqlite3\.node.*ABI 147.*146/);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it('refuses a Linux binary in a Windows package (the cross-build trap) and vice versa', async () => {
    const { verifyPackagedNatives } = await load();
    const out = mkdtempSync(path.join(tmpdir(), 'sv-packed-'));
    try {
      packaged(out, {
        [SQLITE]: binary(ELF, 'node_register_module_v146'),
        [KEYTAR]: binary(PE, 'napi_register_module_v1'),
      });
      const win = verifyPackagedNatives({ appOutDir: out, platform: 'win32', abi: '146' });
      expect(win.join('\n')).toMatch(/better_sqlite3\.node.*not a Windows/);
      const linux = verifyPackagedNatives({ appOutDir: out, platform: 'linux', abi: '146' });
      expect(linux.join('\n')).toMatch(/keytar\.node.*not a Linux/);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it('runs as electron-builder afterPack hook, loaded the way electron-builder loads it', async () => {
    const yml = readFileSync(path.join(APP_DIR, 'electron-builder.yml'), 'utf8');
    expect(yml).toMatch(/^afterPack: \.\/scripts\/native-modules\.mjs$/m);
    // Test-only cast: app-builder-lib ships no types for this internal module.
    const { resolveFunction } = (await import('app-builder-lib/out/util/resolve.js')) as {
      resolveFunction: (
        type: string,
        executor: string,
        name: string,
        root: string,
      ) => Promise<unknown>;
    };
    const hook = await resolveFunction(
      'module',
      path.join(APP_DIR, 'scripts', 'native-modules.mjs'),
      'afterPack',
      REPO_ROOT,
    );
    // The named export, not the module namespace (vitest and electron-builder
    // load separate module instances, so compare by name).
    expect(typeof hook).toBe('function');
    expect((hook as { name: string }).name).toBe('afterPack');
  });

  it('fails the build from afterPack when a module is missing', async () => {
    const { afterPack } = await load();
    const out = mkdtempSync(path.join(tmpdir(), 'sv-packed-'));
    try {
      packaged(out, { [KEYTAR]: binary(ELF, 'napi_register_module_v1') });
      await expect(
        afterPack({ appOutDir: out, electronPlatformName: 'linux' }, { abi: '146' }),
      ).rejects.toThrow(/better_sqlite3\.node/);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

// electron-builder packs the Electron named by `electronVersion`, not the
// installed one. 0.10.5 bumped the electron package for a security fix
// (42.11.10 → 42.11.18) and both builds still packed 42.11.10 — while the
// native modules were rebuilt against the installed version.
describe('electron-builder.yml electronVersion', () => {
  it('equals the installed electron package', () => {
    const yml = readFileSync(path.join(APP_DIR, 'electron-builder.yml'), 'utf8');
    const pinned = /^electronVersion: '([^']+)'$/m.exec(yml)?.[1];
    const requireFromApp = createRequire(path.join(APP_DIR, 'package.json'));
    // Test-only cast: electron's own package.json, read from node_modules.
    const installed = (
      JSON.parse(readFileSync(requireFromApp.resolve('electron/package.json'), 'utf8')) as {
        version: string;
      }
    ).version;
    expect(pinned).toBe(installed);
  });

  // Review 2026-11-12 #111: the dependency docs said Electron 42.4.1 long
  // after the pin moved, listed ssh2 (removed) as a native module and sent
  // bundle work to manualChunks (replaced by Rolldown codeSplitting).
  it('the dependency docs name the pinned Electron and no removed tooling', () => {
    const yml = readFileSync(path.join(APP_DIR, 'electron-builder.yml'), 'utf8');
    const pinned = /^electronVersion: '([^']+)'$/m.exec(yml)?.[1] ?? '';
    for (const rel of ['docs/tech-stack.md', 'docs/native-modules.md']) {
      const doc = readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      const named = [...doc.matchAll(/Electron (\d+\.\d+\.\d+)/g)].map((m) => m[1]);
      for (const version of named) expect(version, rel).toBe(pinned);
      expect(doc, rel).not.toMatch(/manualChunks|\bssh2\b/);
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

  // Review 2026-11-12 #116: without the blockmap on the feed, electron-updater
  // falls back to downloading the whole ~120 MB installer on every update.
  it('collects the installer blockmap for differential updates', () => {
    expect(buildBat).toMatch(
      /for %%A in \([^)]*"SyncVault Setup %VER%\.exe\.blockmap"[^)]*\) do \(/,
    );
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

  // 0.12.0 VM smoke: with $INSTDIR on PATH a bare `syncvault` found
  // SyncVault.exe before syncvault.cmd (PATHEXT tries .EXE first, names are
  // case-insensitive) and opened the GUI. The PATH entry is a `bin` folder that
  // holds the command and nothing else.
  it('ships bin\\syncvault.cmd, only on Windows, forwarding to the root shim', () => {
    expect(builderYml).toMatch(
      /extraFiles:\s*\n(?:\s*- from: [^\n]+\n\s*to: [^\n]+\n)*?\s*- from: build\/syncvault-bin\.cmd\s*\n\s*to: bin\/syncvault\.cmd/,
    );
    const binAt = builderYml.indexOf('build/syncvault-bin.cmd');
    expect(binAt).toBeGreaterThan(builderYml.indexOf('\nwin:\n'));
    expect(binAt).toBeLessThan(builderYml.indexOf('\nnsis:\n'));
    const file = path.join(APP_DIR, 'build', 'syncvault-bin.cmd');
    const bin = readFileSync(file, 'utf8');
    // No `call`: it would double carets and expand % a second time in the
    // arguments. Without it the root shim takes over the batch and its
    // `exit /b %ERRORLEVEL%` is the exit code the caller sees.
    expect(bin).toMatch(/^"%~dp0\.\.\\syncvault\.cmd" %\*\r?$/m);
    expect(bin).not.toMatch(/^\s*call\b/im);
    // A clear message instead of "not recognized" when %~dp0 is wrong (cmd's
    // quoted-name-via-PATH quirk) or the install is damaged.
    expect(bin).toMatch(/if not exist "%~dp0\.\.\\syncvault\.cmd"/);
    expect(readFileSync(file).includes('\r\n')).toBe(true);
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

  // Review 2026-11-12 #149: the shim is what runs ELEVATED (Dienst härten,
  // pairing, grants). With a split token its environment is the user's, and
  // NODE_OPTIONS=--require … would load the user's script with admin rights.
  it('clears NODE_OPTIONS and NODE_PATH before SyncVault.exe runs in Node mode', () => {
    const shim = readFileSync(path.join(APP_DIR, 'build', 'syncvault.cmd'), 'utf8');
    const run = shim.indexOf('"%SYNCVAULT_HOME%SyncVault.exe" "%SYNCVAULT_CLI%"');
    expect(run).toBeGreaterThan(-1);
    for (const name of ['NODE_OPTIONS', 'NODE_PATH']) {
      const clear = shim.indexOf(`set "${name}="`);
      expect(clear, name).toBeGreaterThan(-1);
      expect(clear, name).toBeLessThan(run);
    }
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
// The VM probe for the "cannot be closed" dialog. Two traps found the hard
// way (0.10.2 gate): UI Automation saw no buttons in the NSIS windows, and a
// single blocker process was invisible to electron-builder's FIND_PROCESS —
// the very case run A must keep covering.
describe('.win-test/probe-blockers.ps1', () => {
  const probe = readFileSync(path.join(REPO_ROOT, '.win-test', 'probe-blockers.ps1'), 'utf8');

  it('is ASCII (Windows PowerShell 5.1 reads a BOM-less script as ANSI)', () => {
    expect([...probe].every((ch) => ch.charCodeAt(0) < 0x80)).toBe(true);
  });

  it('drives the dialogs with Win32 messages, not UI Automation', () => {
    expect(probe).not.toMatch(/UIAutomation|System\.Windows\.Automation/);
    expect(probe).toContain('EnumChildWindows');
  });

  it('runs A with ONE blocker and B with two, each ending in a verdict', () => {
    expect(probe).toMatch(/\$loop = Start-Blocker 1\s*\n[\s\S]*?Invoke-Setup 'A' 'retry'/);
    expect(probe).toMatch(/\$loop = Start-Blocker 2\s*\n[\s\S]*?Invoke-Setup 'B' 'cancel'/);
    expect(probe).toContain("Log 'BLOCKERS_VERDICT=PASS'");
    expect(probe.trimEnd().endsWith("Log 'TEST_COMPLETE'")).toBe(true);
  });
});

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
    const find = body.indexOf('!insertmacro svFindProcess');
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
    expect(code).toMatch(
      /Function \.onInstFailed\s*\n\s*!insertmacro svPutBackOldInstall\s*\n\s*!insertmacro svRestoreDaemonAndService/,
    );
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

  // 0.10.2 VM gate: electron-builder's FIND_PROCESS asks
  // `(Get-CimInstance … | ? {…}).Count -gt 0`. In Windows PowerShell 5.1 ONE
  // CimInstance has no Count, so a single process under $INSTDIR read as "not
  // running" (replayed in the VM: exit 1 with one process, exit 0 with two) —
  // the installer went on into locked files without a word.
  // 0.10.2 in the field: "SyncVault kann nicht geschlossen werden" with NO
  // list, while nothing ran from the install folder minutes later. The list
  // came from a second, later query (and a failure there left it empty), and
  // the dialog followed a kill without checking again. Now one query decides
  // AND writes the list the dialog shows.
  describe('finding processes under $INSTDIR (svFindProcess)', () => {
    const find = (): string => macroBody('svFindProcess');
    const decode = (name: string): string => {
      const m = new RegExp(`!define ${name} "([A-Za-z0-9+/=]+)"`).exec(code);
      expect(m, `no ${name} define`).not.toBeNull();
      return Buffer.from(m?.[1] ?? '', 'base64').toString('utf16le');
    };
    const script = (): string => decode('SV_BLOCKERS_PS');
    const killScript = (): string => decode('SV_KILL_PS');
    /** The selection both scripts must share, so the kill hits what was found. */
    const RULE =
      "Where-Object { $_.Path -and $_.Path.StartsWith($prefix, 'OrdinalIgnoreCase') -and $_.ProcessId -ne $self }";

    it('is what customCheckAppRunning asks, before the first prompt and in the retry loop', () => {
      const body = macroBody('customCheckAppRunning');
      expect(body).not.toMatch(/!insertmacro FIND_PROCESS\b/);
      expect(body.match(/!insertmacro svFindProcess \$R0/g)?.length).toBe(2);
      expect(body.indexOf('!insertmacro svFindProcess $R0')).toBeLessThan(
        body.indexOf('$(appRunning)'),
      );
      expect(body.lastIndexOf('!insertmacro svFindProcess $R0')).toBeGreaterThan(
        body.indexOf('svWaitApp:'),
      );
    });

    it('counts an array, so one process is found', () => {
      const ps = script();
      expect(ps).toContain('$found = @(Get-CimInstance -ClassName Win32_Process');
      expect(ps).toContain('if ($found.Count -eq 0) { exit 1 }');
      expect(ps).not.toMatch(/\)\.Count -gt 0/);
    });

    it('runs the encoded script, never a command with the folder spliced in', () => {
      const cmd = /nsExec::Exec `[^`]*`/.exec(find())?.[0] ?? '';
      expect(cmd).toBe(
        'nsExec::Exec `"$SYSDIR\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -EncodedCommand ${SV_BLOCKERS_PS}`',
      );
      // An empty folder would match every process on the machine.
      expect(script()).toContain(
        'if ([string]::IsNullOrEmpty($dir) -or [string]::IsNullOrEmpty($out)) { exit 3 }',
      );
    });

    it('enumerates without letting one unreadable process fail the whole check', () => {
      expect(script()).toContain(
        'Get-CimInstance -ClassName Win32_Process -ErrorAction SilentlyContinue | Where-Object',
      );
    });

    it('reports "found" also when the list could not be written (exit 2)', () => {
      expect(script()).toMatch(/\} catch \{ exit 2 \}\s*\nexit 0\s*$/);
      expect(find()).toMatch(
        /\$\{If\} \$SvFindExit == 0\s*\n\s*\$\{OrIf\} \$SvFindExit == 2\s*\n\s*StrCpy \$\{_RETURN\} 0\s*\n\s*\$\{ElseIf\} \$SvFindExit == 1\s*\n\s*StrCpy \$\{_RETURN\} 1/,
      );
    });

    it('judges by exit code and falls back to tasklist only when the script gave none', () => {
      const body = find();
      expect(code).toMatch(/^Var SvFindExit$/m);
      expect(body).not.toMatch(/ExecToStack/);
      expect(body).toMatch(/nsExec::Exec[^\n]*\n\s*Pop \$SvFindExit/);
      // Not gated on IS_POWERSHELL_AVAILABLE: its Process-scope policy test
      // says nothing about -EncodedCommand. A blocked powershell.exe gives no
      // 0/1/2, and only then the tasklist fallback runs — marked for the dialog.
      expect(body).not.toMatch(/IsPowerShellAvailable/);
      expect(body).toMatch(
        /\$\{ElseIf\} \$SvFindExit == 1\s*\n\s*StrCpy \$\{_RETURN\} 1\s*\n\s*\$\{Else\}\s*\n\s*StrCpy \$SvFindExit "tasklist \$SvFindExit"\s*\n\s*!insertmacro FIND_PROCESS "\$\{APP_EXECUTABLE_FILENAME\}" \$\{_RETURN\}/,
      );
    });

    it('never finds or kills its own process (an in-place uninstaller lives in $INSTDIR)', () => {
      expect(script()).toContain(RULE);
      expect(killScript()).toContain(RULE);
      for (const ps of [script(), killScript()]) {
        expect(ps).toContain('$self = 0');
        expect(ps).toContain('[void][int]::TryParse($env:SV_SELF_PID, [ref]$self)');
      }
      for (const body of [find(), macroBody('svKillProcess')]) {
        const exec = body.indexOf('nsExec::Exec');
        const set = body.search(
          /StrCpy \$\d \$pid[\s\S]*SetEnvironmentVariable\(t "SV_SELF_PID", t r\d\)/,
        );
        expect(set).toBeGreaterThan(-1);
        expect(set).toBeLessThan(exec);
        expect(body.indexOf('SetEnvironmentVariable(t "SV_SELF_PID", p 0)')).toBeGreaterThan(exec);
      }
    });

    it('matches the install folder itself, not siblings like SyncVault.daemon-update', () => {
      for (const ps of [script(), killScript()]) {
        expect(ps).toContain("$prefix = $dir.TrimEnd('\\') + '\\'");
        expect(ps).not.toMatch(/CurrentCultureIgnoreCase/);
      }
    });

    it("kills with -Force and never prompts (another account's process hung the stock kill)", () => {
      const ps = killScript();
      expect(ps).toContain('Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue');
      const body = macroBody('svKillProcess');
      expect(body).toContain(
        'nsExec::Exec `"$SYSDIR\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -EncodedCommand ${SV_KILL_PS}`',
      );
      // Without a usable PowerShell: taskkill /F, never the stock kill, whose
      // per-machine branch drops the force flag (a tray app only hides).
      expect(body).toMatch(
        /\$\{If\} \$0 != 0\s*\n\s*nsExec::Exec `"\$SYSDIR\\taskkill\.exe" \/F \/IM "\$\{APP_EXECUTABLE_FILENAME\}" \/FI "PID ne \$pid"`/,
      );
      const check = macroBody('customCheckAppRunning');
      expect(check).not.toMatch(/!insertmacro KILL_PROCESS/);
      expect(check.match(/!insertmacro svKillProcess/g)?.length).toBe(2);
    });

    it('svKillProcess leaves the retry registers alone and restores what it borrows', () => {
      const body = macroBody('svKillProcess');
      expect(body).not.toMatch(/\$R\d/);
      const pushed = [...body.matchAll(/^\s*Push (\$\d)\s*$/gm)].map((m) => m[1]);
      const pops = [...body.matchAll(/^\s*Pop (\$\d)\s*$/gm)].map((m) => m[1]);
      // nsExec pushes its exit code: popped once into $0 right after each call.
      expect(body.match(/nsExec::Exec[^\n]*\n\s*Pop \$0/g)?.length).toBe(
        body.match(/nsExec::Exec/g)?.length,
      );
      const restored = pops.slice(-pushed.length);
      expect(restored).toEqual([...pushed].reverse());
    });

    it('leaves the retry counter alone and restores the registers it borrows', () => {
      const body = find();
      expect(body).not.toMatch(/\$R\d/);
      const pushed = [...body.matchAll(/^\s*Push (\$\d)\s*$/gm)].map((m) => m[1]);
      const pops = [...body.matchAll(/^\s*Pop (\$\d)\s*$/gm)].map((m) => m[1]);
      expect(pushed.length).toBeGreaterThan(0);
      expect(pops).toEqual([...pushed].reverse());
    });

    it('shows the dialog only right after a check that still found something', () => {
      const body = macroBody('customCheckAppRunning');
      const loop = body.slice(body.indexOf('svWaitApp:'));
      const check = loop.indexOf('!insertmacro svFindProcess $R0');
      const box = loop.indexOf('$(appCannotBeClosed)');
      const kill = loop.indexOf('!insertmacro svKillProcess');
      expect(check).toBeGreaterThan(-1);
      // Nothing between the check and the dialog may change what runs.
      expect(box).toBeGreaterThan(check);
      expect(kill).toBeGreaterThan(box);
      // Retry kills again before it checks again.
      expect(loop).toMatch(/IDRETRY svRetryApp/);
      expect(loop.indexOf('svRetryApp:')).toBeLessThan(kill);
      expect(loop.indexOf('svRetryApp:')).toBeGreaterThan(box);
    });
  });

  // 0.10.2 in the field, reproduced in the VM (probe run C): a program
  // OUTSIDE $INSTDIR held a file in it open without delete sharing. The old
  // uninstaller could not move it, electron-builder retried five times, showed
  // its own "cannot be closed" (no list, no hint) and then "Failed to
  // uninstall old application files: 2". The installer now checks for such
  // files BEFORE the old uninstaller runs and names them.
  describe('files held open from outside (svFindLockedFiles)', () => {
    const locked = (): string => macroBody('svFindLockedFiles');
    const script = (): string => {
      const m = /!define SV_LOCKED_PS "([A-Za-z0-9+/=]+)"/.exec(code);
      expect(m, 'no SV_LOCKED_PS define').not.toBeNull();
      return Buffer.from(m?.[1] ?? '', 'base64').toString('utf16le');
    };

    it('documents the encoded script verbatim next to it', () => {
      const doc = /; SV_LOCKED_PS source:\n((?:; {2}.*\n)+)/.exec(nsh);
      expect(doc, 'no "; SV_LOCKED_PS source:" comment block').not.toBeNull();
      const source = (doc?.[1] ?? '')
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => l.slice(3))
        .join('\n');
      expect(script()).toBe(source);
    });

    it('asks exactly what the uninstaller needs: can each file be opened for DELETE', () => {
      const ps = script();
      expect(ps).toContain(
        'Get-ChildItem -LiteralPath $dir -Recurse -File -Force -ErrorAction SilentlyContinue',
      );
      // A rename needs DELETE access, granted only when every open handle
      // shares delete. Opening for DELETE with full sharing fails exactly then
      // (a sharing violation), and changes nothing in the folder.
      expect(ps).toContain(
        "New-Object System.IO.FileStream($f.FullName, [System.IO.FileMode]::Open, [System.Security.AccessControl.FileSystemRights]::Delete, [System.IO.FileShare]'ReadWrite, Delete', 4096, [System.IO.FileOptions]::None)",
      );
      expect(ps).toMatch(/\} catch \[System\.IO\.IOException\] \{ \$busy \+= /);
      expect(ps).not.toMatch(/Move-Item|Rename-Item|Remove-Item|\]::Move\(|\]::Delete\(/);
      // No compiled helper (Add-Type would build and load code in the
      // elevating user's %TEMP% - SEC-9).
      expect(ps).not.toMatch(/Add-Type/);
    });

    it('names at most five files, relative to the install folder, written like the process list', () => {
      const ps = script();
      expect(ps).toContain('if ($busy.Count -ge 5) { break }');
      expect(ps).toContain('$f.FullName.Substring($prefix.Length)');
      expect(ps).toContain('[System.IO.FileMode]::CreateNew');
      expect(ps).toContain('New-Object System.Text.UnicodeEncoding($false, $false)');
      expect(ps).toContain('if ($busy.Count -eq 0) { exit 1 }');
      expect(ps).toMatch(/\} catch \{ exit 2 \}\s*\nexit 0\s*$/);
      expect(ps).toContain(
        'if ([string]::IsNullOrEmpty($dir) -or [string]::IsNullOrEmpty($out)) { exit 3 }',
      );
    });

    it('runs the script with its inputs as environment variables, judged by exit code', () => {
      const body = locked();
      const exec = body.indexOf('nsExec::Exec');
      expect(body).toContain(
        'nsExec::Exec `"$SYSDIR\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -EncodedCommand ${SV_LOCKED_PS}`',
      );
      for (const name of ['SV_INSTDIR', 'SV_BLOCKERS_OUT']) {
        const set = body.search(new RegExp(`SetEnvironmentVariable\\(t "${name}", t r\\d\\)`));
        expect(set, `${name} is never set`).toBeGreaterThan(-1);
        expect(set).toBeLessThan(exec);
        expect(body.indexOf(`SetEnvironmentVariable(t "${name}", p 0)`)).toBeGreaterThan(exec);
      }
      expect(body).toMatch(/nsExec::Exec[^\n]*\n\s*Pop \$SvFindExit/);
      // Unknown result (no PowerShell, blocked): no dialog - the stock
      // uninstall loop still guards the update.
      expect(body).toMatch(
        /\$\{If\} \$SvFindExit == 0\s*\n\s*\$\{OrIf\} \$SvFindExit == 2\s*\n\s*StrCpy \$\{_RETURN\} 0\s*\n\s*\$\{Else\}\s*\n\s*StrCpy \$\{_RETURN\} 1/,
      );
      expect(body.indexOf('InitPluginsDir')).toBeLessThan(body.indexOf('$PLUGINSDIR'));
      expect(body.indexOf('Delete $1')).toBeLessThan(exec);
      expect(body).not.toMatch(/\$R\d/);
    });

    it('runs after every process is gone and before the stash, in the installer only', () => {
      const body = macroBody('customCheckAppRunning');
      const guard = body.indexOf('!ifndef BUILD_UNINSTALLER');
      const check = body.indexOf('!insertmacro svFindLockedFiles $R0');
      const stash = body.indexOf('CopyFiles /SILENT "$INSTDIR\\resources\\daemon');
      expect(check).toBeGreaterThan(body.lastIndexOf('svWaitApp'));
      expect(check).toBeGreaterThan(guard);
      expect(stash).toBeGreaterThan(check);
    });

    it('retries quietly first, then names the files and how to find who holds them', () => {
      const body = macroBody('customCheckAppRunning');
      const loop = body.slice(body.indexOf('svLockedWait:'));
      expect(loop).toMatch(/\$\{If\} \$R1 > 3/);
      expect(loop.indexOf('!insertmacro svListBlockers $SvBlockers')).toBeGreaterThan(
        loop.indexOf('!insertmacro svFindLockedFiles $R0'),
      );
      const box =
        /MessageBox MB_RETRYCANCEL\|MB_ICONEXCLAMATION "([^"]*)" \/SD IDCANCEL IDRETRY svLockedRetry/.exec(
          loop,
        );
      expect(box, 'no Retry/Cancel box for locked files').not.toBeNull();
      const text = box?.[1] ?? '';
      expect(text).toContain('$SvBlockers');
      expect(text).toContain('resmon');
      expect(text).toMatch(/anderen Programm/);
      expect(text).toMatch(/another program/);
      expect(loop.indexOf('!insertmacro svRestoreAndQuit')).toBeGreaterThan(
        loop.indexOf(box?.[0] ?? '#'),
      );
      expect(loop).toMatch(/svLockedRetry:\s*\n\s*Sleep 2000\s*\n\s*Goto svLockedWait/);
    });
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

  // Review 2026-11-12 #115 (owner decision): the per-user database went to
  // the Desktop unchanged — SMTP password and service token in plain text,
  // often in a OneDrive folder that outlives the program.
  describe('uninstall backup goes to an admin-only ProgramData folder, scrubbed (#115)', () => {
    const backupCall = (body: string): number => body.indexOf('service uninstall-backup`');

    it('never puts a database copy on the Desktop', () => {
      const body = macroBody('customUnInstall');
      expect(body).not.toMatch(/\$DESKTOP/);
      // Every copy goes through the CLI's scrub — no raw CopyFiles of a DB.
      expect(body).not.toMatch(/CopyFiles[^\n]*syncvault\.db/);
      expect(body).not.toMatch(/svCreateLockedBackupDir/);
    });

    it('runs the scrubbing CLI on a real uninstall only, before the files are gone', () => {
      const body = macroBody('customUnInstall');
      const call = backupCall(body);
      expect(call, 'no service uninstall-backup call').toBeGreaterThan(-1);
      const guard = body.lastIndexOf('${IfNot} ${isUpdated}', call);
      expect(guard).toBeGreaterThan(-1);
      expect(body.indexOf('${EndIf}', guard)).toBeGreaterThan(call);
      expect(body).toMatch(
        /nsExec::Exec `"\$INSTDIR\\SyncVault\.exe" "\$INSTDIR\\resources\\app\.asar\\node_modules\\@syncvault\\service\\dist\\cli\\cli\.js" service uninstall-backup`/,
      );
    });

    it('names the folder below the known-folder ProgramData and hands every input over as env vars', () => {
      const body = macroBody('customUnInstall');
      const call = backupCall(body);
      expect(body).toMatch(/StrCpy \$R0 "\$R8\\SyncVault-backup\\\$R3-\$R2-\$R1_\$R5-\$R6-\$R7"/);
      expect(body.indexOf('!insertmacro svMachineDataDir $R8')).toBeLessThan(call);
      const set = (name: string, value: string): string =>
        `System::Call 'kernel32::SetEnvironmentVariable(t "${name}", t "${value}")i'`;
      const clear = (name: string): string =>
        `System::Call 'kernel32::SetEnvironmentVariable(t "${name}", p 0)i'`;
      for (const [name, value] of [
        ['SV_UNINSTALL_BACKUP_DIR', '$R0'],
        ['SV_UNINSTALL_APP_DIR', '$APPDATA\\@syncvault\\app'],
        ['SV_UNINSTALL_LEGACY_DIR', '$APPDATA\\SyncVault'],
        ['SV_UNINSTALL_MACHINE_DIR', '$R8'],
        ['SV_UNINSTALL_VERSION', '${VERSION}'],
        ['ELECTRON_RUN_AS_NODE', '1'],
      ] as const) {
        const at = body.indexOf(set(name, value));
        expect(at, `${name} is not set`).toBeGreaterThan(-1);
        expect(at).toBeLessThan(call);
        expect(body.indexOf(clear(name), call), `${name} is not cleared`).toBeGreaterThan(call);
      }
      // No NODE_OPTIONS from the user in a process run elevated (#149).
      expect(body.lastIndexOf(clear('NODE_OPTIONS'), call)).toBeGreaterThan(-1);
    });

    it('judges the CLI by its exit code and tells the user where the copy is', () => {
      const body = macroBody('customUnInstall');
      const after = body.slice(backupCall(body));
      expect(after).toMatch(/^service uninstall-backup`\s*\n\s*Pop \$0/);
      expect(after).not.toMatch(/ExecToStack/);
      // 0 copied, 4 nothing to copy, 5 partly copied (see cli.ts).
      expect(after).toMatch(/\$\{If\} \$0 == 0/);
      expect(after).toMatch(/\$\{ElseIf\} \$0 == 4/);
      expect(after).toMatch(/\$\{ElseIf\} \$0 == 5/);
      const ok = after.slice(after.indexOf('${If} $0 == 0'), after.indexOf('${ElseIf} $0 == 4'));
      expect(ok).toMatch(/MessageBox MB_OK\|MB_ICONINFORMATION "[^\n]*\$R0[^\n]*" \/SD IDOK/);
      expect(ok).toMatch(/DetailPrint "[^"]*\$R0/);
    });

    // Follow-up of #115: the snapshot is not in $R0 itself but two levels
    // down (<label>\uninstall-<ver>-<stamp>), and the folder is admin-only —
    // "the syncvault.db file from this folder" failed when followed literally.
    it('names the real subfolder and the administrator step, in German and English', () => {
      const body = macroBody('customUnInstall');
      const after = body.slice(backupCall(body));
      const ok = after.slice(after.indexOf('${If} $0 == 0'), after.indexOf('${ElseIf} $0 == 4'));
      const box = /MessageBox MB_OK\|MB_ICONINFORMATION "([^\n]*)" \/SD IDOK/.exec(ok)?.[1] ?? '';
      expect(box).not.toMatch(/syncvault\.db (aus diesem Ordner|file from this folder)/);
      expect(box.match(/uninstall-<Version>-<Zeit>|uninstall-<version>-<time>/g)).toHaveLength(2);
      expect(box).toMatch(/als Administrator/);
      expect(box).toMatch(/as an administrator/);
      expect(box.match(/syncvault restore <(Ordner|folder)>/g)).toHaveLength(2);
      expect(box).toMatch(/--service/);
      // NSIS_MAX_STRLEN is 1024 in a stock build: the box must fit with two paths.
      expect(box.length).toBeLessThan(900);
    });

    it('keeps the data when the backup failed unless the user confirms the purge', () => {
      expect(macroBody('customUnInstall')).toMatch(/StrCpy \$SvUninstallBackup "failed"/);
      const purge = macroBody('customUnInstallSection');
      const ask = purge.indexOf('${If} $SvUninstallBackup == "failed"');
      expect(ask, 'the purge does not look at the backup outcome').toBeGreaterThan(-1);
      expect(purge.slice(ask)).toMatch(/MessageBox MB_YESNO[^\n]*\/SD IDNO IDYES/);
      expect(ask).toBeLessThan(purge.indexOf('RMDir /r'));
      // Declared for the uninstaller only: an unused Var is a -WX error.
      expect(code).toMatch(/!ifdef BUILD_UNINSTALLER\s*\nVar SvUninstallBackup/);
    });
  });

  it('parks the daemon folder somewhere only administrators can write (SEC-9)', () => {
    // $PLUGINSDIR is in the elevating user's own %TEMP%: any unelevated
    // process of that user could swap the wrapper before `net start` runs it
    // as the service account. The one use allowed is the display-only list of
    // blocking processes or held files (written by svFindProcess /
    // svFindLockedFiles, read by svListBlockers): text for a dialog, never
    // executed and never used as a path.
    const outsideBlockerList = code
      .replace(/!macro svListBlockers\b[\s\S]*?!macroend/, '')
      .replace(/!macro svFindProcess\b[\s\S]*?!macroend/, '')
      .replace(/!macro svFindLockedFiles\b[\s\S]*?!macroend/, '');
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

  // 0.10.5 -> 0.10.8 and 0.10.8 -> 0.11.0 in the field (Windows Server 2019
  // domain controller, built-in Administrator): the OLD uninstaller exited
  // 1223 five times. Its un.onInit asks ${UAC_IsAdmin}, which said "no" in an
  // elevated process; it relaunched itself through the UAC plugin, the inner
  // instance said "no" again and both quit - before a single file was
  // touched. The setup never asks that (perMachine), so only the update died,
  // and every future update would too: the template is electron-builder's.
  // The setup now moves the old per-machine install aside itself (one atomic
  // Rename, no partial state), installs, and deletes it afterwards - or puts
  // it back when the install fails.
  describe('old uninstaller refuses to run (field DC, exit 1223)', () => {
    const OLD = '${SV_OLD_INSTALL}';

    it('keeps the old version next to the install folder, where only administrators write', () => {
      // Not %TEMP%: an unelevated process could swap files the rollback puts
      // back into Program Files (SEC-9).
      expect(code).toContain('!define SV_OLD_INSTALL "$INSTDIR.old-version"');
      expect(code).toMatch(/^Var SvOldSetAside$/m);
    });

    it('moves the old install aside only on a failed HKLM uninstaller, and then goes on', () => {
      const check = macroBody('svUninstallCheck');
      const fail = check.indexOf('${ElseIf} $R0 != 0');
      const diagnose = check.indexOf('!insertmacro svDiagnose', fail);
      const aside = check.indexOf('!insertmacro svSetAsideOldInstall', fail);
      expect(aside).toBeGreaterThan(diagnose);
      // A per-user entry points elsewhere: only the HKLM call may move $INSTDIR.
      expect(check.slice(fail, aside)).toMatch(/!if "\$\{WHICH\}" == "HKLM"/);
      const ok = check.indexOf('${If} $SvOldSetAside == "1"', aside);
      expect(ok).toBeGreaterThan(aside);
      // On success no box and no Quit before the ${Else} that keeps the old
      // loud failure.
      const orElse = check.indexOf('${Else}', ok);
      expect(orElse).toBeGreaterThan(ok);
      expect(check.slice(ok, orElse)).not.toMatch(/Quit|MessageBox/);
      expect(check.slice(ok, orElse)).toMatch(/!insertmacro svLog "/);
      const quit = check.indexOf('Quit', orElse);
      expect(check.indexOf('MessageBox', orElse)).toBeGreaterThan(orElse);
      expect(check.indexOf('!insertmacro svRestoreDaemonAndService', orElse)).toBeLessThan(quit);
    });

    it('refuses anything but the registered SyncVault folder', () => {
      const aside = macroBody('svSetAsideOldInstall');
      expect(aside).toMatch(/StrCpy \$SvOldSetAside "0"/);
      expect(aside).toMatch(/\$\{FileExists\} "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"/);
      expect(aside).toMatch(/ReadRegStr \$\d HKLM "\$\{INSTALL_REGISTRY_KEY\}" InstallLocation/);
      // A link is never moved: the rollback would put back what it points at.
      expect(aside).toMatch(/kernel32::GetFileAttributes/);
      expect(aside).toMatch(/0x400/);
      // Registers are borrowed and given back - it runs inside
      // electron-builder's Function handleUninstallResult.
      expect(aside.trim().startsWith('Push $0')).toBe(true);
      expect(aside.trim()).toMatch(/Pop \$0$/);
    });

    it('moves it with one Rename, away from its own current directory, and logs the outcome', () => {
      const aside = macroBody('svSetAsideOldInstall');
      // The setup's current directory inside $INSTDIR blocks the rename; an
      // admin-only folder replaces it (never the user's %TEMP%).
      const cwd = aside.indexOf('SetOutPath "$WINDIR"');
      const rename = aside.indexOf(`Rename "$INSTDIR" "${OLD}"`);
      expect(cwd).toBeGreaterThan(-1);
      expect(rename).toBeGreaterThan(cwd);
      expect(aside).toMatch(
        /ClearErrors\s*\n\s*Rename "\$INSTDIR" "\$\{SV_OLD_INSTALL\}"\s*\n\s*\$\{IfNot\} \$\{Errors\}/,
      );
      // A leftover from an earlier run is cleared first, or the rename fails.
      const leftover = aside.indexOf(`RMDir /r "${OLD}"`);
      expect(leftover).toBeGreaterThan(-1);
      expect(leftover).toBeLessThan(rename);
      expect(aside.slice(rename)).toMatch(/StrCpy \$SvOldSetAside "1"/);
      expect(aside.match(/!insertmacro svLog "/g)?.length).toBeGreaterThanOrEqual(3);
      // Never deleted in place: that leaves a half-removed install behind.
      expect(aside).not.toMatch(/RMDir \/r "\$INSTDIR"/);
    });

    it('deletes the old version only after the new one is in place', () => {
      const install = macroBody('customInstall');
      const restore = install.indexOf('!insertmacro svRestoreDaemonAndService');
      const drop = install.indexOf('!insertmacro svDropOldInstall');
      expect(drop).toBeGreaterThan(restore);
      const body = macroBody('svDropOldInstall');
      expect(body).toMatch(/\$\{If\} \$SvOldSetAside == "1"/);
      expect(body).toMatch(/RMDir \/r "\$\{SV_OLD_INSTALL\}"/);
      expect(body).toMatch(/RMDir \/r \/REBOOTOK "\$\{SV_OLD_INSTALL\}"/);
    });

    it('puts the old version back when the install fails, before restarting the service', () => {
      const failed = /Function \.onInstFailed\s*\n([\s\S]*?)FunctionEnd/.exec(code)?.[1] ?? '';
      const back = failed.indexOf('!insertmacro svPutBackOldInstall');
      expect(back).toBeGreaterThan(-1);
      expect(back).toBeLessThan(failed.indexOf('!insertmacro svRestoreDaemonAndService'));
      const body = macroBody('svPutBackOldInstall');
      expect(body).toMatch(/\$\{If\} \$SvOldSetAside == "1"/);
      const cwd = body.indexOf('SetOutPath "$WINDIR"');
      const clear = body.indexOf('RMDir /r "$INSTDIR"');
      const rename = body.indexOf(`Rename "${OLD}" "$INSTDIR"`);
      expect(cwd).toBeGreaterThan(-1);
      expect(clear).toBeGreaterThan(cwd);
      expect(rename).toBeGreaterThan(clear);
      // A failed rollback names the folder that holds the old version.
      expect(body).toMatch(/MessageBox[^\n]*\$\{SV_OLD_INSTALL\}[^\n]*\/SD IDOK/);
    });

    it('records in the diagnosis whether the token counts as administrator', () => {
      const m = /!define SV_DIAG_PS "([A-Za-z0-9+/=]+)"/.exec(code);
      const ps = Buffer.from(m?.[1] ?? '', 'base64').toString('utf16le');
      expect(ps).toContain('[System.Security.Principal.WindowsIdentity]::GetCurrent()');
      expect(ps).toContain('[System.Security.Principal.WindowsBuiltInRole]::Administrator');
      expect(ps).toContain("'S-1-16-12288'");
    });
  });

  // 0.11.1 in the field (same DC): the move aside worked, but only after
  // electron-builder's own loop had run the refusing uninstaller five times
  // and shown "cannot be closed" - the user had to press Cancel to reach the
  // fallback. The setup now runs the old uninstaller itself first, at the end
  // of customCheckAppRunning; when it fails, the old version is moved aside
  // there, electron-builder's loop finds no uninstaller to launch and its
  // ${Errors} branch goes on.
  describe('pre-run of the old uninstaller (0.11.2)', () => {
    const pre = (): string => macroBody('svPreRunOldUninstaller');

    it('runs at the end of the check, after the daemon stash and before "check done"', () => {
      const check = macroBody('customCheckAppRunning');
      const stash = check.indexOf('!insertmacro svLog "daemon folder stashed"');
      const run = check.indexOf('!insertmacro svPreRunOldUninstaller');
      const done = check.indexOf('!insertmacro svLog "check done');
      expect(stash).toBeGreaterThan(-1);
      expect(run).toBeGreaterThan(stash);
      expect(done).toBeGreaterThan(run);
      // The setup only: the uninstaller's own check must not run itself.
      const guard = check.lastIndexOf('!ifndef BUILD_UNINSTALLER', run);
      expect(guard).toBeGreaterThan(-1);
      expect(check.indexOf('!endif', guard)).toBeGreaterThan(run);
      expect(code).toMatch(/!ifndef BUILD_UNINSTALLER[\s\S]*?!macro svPreRunOldUninstaller\b/);
    });

    it('runs only the registered per-machine uninstaller of this very folder', () => {
      const body = pre();
      expect(body).toMatch(/ReadRegStr \$\d HKLM "\$\{UNINSTALL_REGISTRY_KEY\}" UninstallString/);
      expect(body).toMatch(/ReadRegStr \$\d HKLM "\$\{INSTALL_REGISTRY_KEY\}" InstallLocation/);
      expect(body).toMatch(/\$\d != "\$INSTDIR"/);
      expect(body).toMatch(/\$\{(Else)?IfNot\} \$\{FileExists\} "\$\d"/);
      // Borrowed registers come back.
      expect(body.trim().startsWith('Push $0')).toBe(true);
      expect(body.trim()).toMatch(/Pop \$0$/);
    });

    it('runs a copy where only administrators write and skips the pre-run when the copy fails', () => {
      const body = pre();
      // Not $PLUGINSDIR (the user's %TEMP%): an unelevated process could swap
      // the exe before the elevated ExecWait (SEC-9).
      expect(code).toContain('!define SV_PRE_UNINSTALLER "$INSTDIR.old-uninstaller.exe"');
      expect(body).not.toContain('$PLUGINSDIR');
      const copy = body.indexOf('CopyFiles /SILENT');
      expect(body).toMatch(
        /ClearErrors\s*\n\s*CopyFiles \/SILENT "\$\d" "\$\{SV_PRE_UNINSTALLER\}"/,
      );
      expect(body.slice(body.indexOf('${LoopUntil}'))).toContain('Delete "${SV_PRE_UNINSTALLER}"');
      const err = body.indexOf('${If} ${Errors}', copy);
      expect(err).toBeGreaterThan(copy);
      const errBranch = body.slice(err, body.indexOf('ExecWait'));
      expect(errBranch).toMatch(/!insertmacro svLog "/);
      // A partial copy does not stay behind in Program Files.
      expect(errBranch).toContain('Delete "${SV_PRE_UNINSTALLER}"');
      expect(body.indexOf('ExecWait')).toBeGreaterThan(err);
    });

    it('logs a copy it could not delete after the run', () => {
      const body = pre();
      const after = body.slice(body.indexOf('${LoopUntil}'));
      expect(after).toMatch(
        /ClearErrors\s*\n\s*Delete "\$\{SV_PRE_UNINSTALLER\}"\s*\n\s*\$\{If\} \$\{Errors\}\s*\n\s*!insertmacro svLog "/,
      );
    });

    it('passes the same arguments as electron-builder', () => {
      const body = pre();
      const exec = /ExecWait '([^\n]*)' \$\d/.exec(body)?.[1] ?? '';
      expect(exec).toContain('"${SV_PRE_UNINSTALLER}"');
      expect(exec).toContain('/S /KEEP_APP_DATA /allusers --updated');
      expect(exec).toContain('_?=$INSTDIR');
      expect(exec).not.toContain('--keep-shortcuts');
      // --keep-shortcuts only when the old version says it understands it.
      expect(body).toMatch(/ReadRegStr \$\d HKLM "\$\{INSTALL_REGISTRY_KEY\}" KeepShortcuts/);
      expect(body).toMatch(/\$\{If\} \$\d == "true"\s*\n\s*StrCpy \$\d " --keep-shortcuts"/);
    });

    it('tries at most three times, 2 s apart, and never retries a UAC refusal (1223)', () => {
      const body = pre();
      const loop = body.slice(body.indexOf('${Do}'), body.indexOf('${LoopUntil}') + 40);
      expect(loop).toMatch(/\$\{LoopUntil\} \$\d >= 3/);
      expect(loop).toContain('Sleep 2000');
      expect(loop).toMatch(/\$\{If\} \$\d == 1223\s*\n\s*\$\{Break\}/);
      expect(loop).toMatch(
        /!insertmacro svLog "pre-run of the old uninstaller \(attempt \$\d\) exit \$\d"/,
      );
      // 1223 and success leave before the pause.
      expect(loop.indexOf('== 1223')).toBeLessThan(loop.indexOf('Sleep 2000'));
    });

    it('moves the old version aside after a diagnosis when the pre-run fails', () => {
      const body = pre();
      expect(body).toContain('!insertmacro svLog "pre-run: old version uninstalled"');
      const fail = body.indexOf(
        '!insertmacro svLog "pre-run failed, moving the old version aside"',
      );
      const diag = body.indexOf('!insertmacro svDiagnose', fail);
      const aside = body.indexOf('!insertmacro svSetAsideOldInstall', diag);
      expect(fail).toBeGreaterThan(-1);
      expect(diag).toBeGreaterThan(fail);
      expect(aside).toBeGreaterThan(diag);
      // Never the stock box, never a Quit: what the pre-run cannot do is
      // left to electron-builder's loop and the 0.11.1 fallback.
      expect(body).not.toMatch(/MessageBox|Quit/);
    });

    it("treats the uninstaller it moved away as expected in electron-builder's check", () => {
      const check = macroBody('svUninstallCheck');
      const errors = check.indexOf('${If} ${Errors}');
      const next = check.indexOf('${ElseIf} $R0 != 0');
      const branch = check.slice(errors, next);
      expect(branch).toMatch(
        /\$\{If\} \$SvOldSetAside == "1"\s*\n\s*!insertmacro svLog "old uninstaller \(\$\{WHICH\}\) not launched - expected, moved aside by the pre-run"/,
      );
      expect(branch).not.toMatch(/Quit|MessageBox/);
    });

    it('says the setup goes on without the old uninstaller after its own move aside', () => {
      const body = pre();
      const aside = body.indexOf('!insertmacro svSetAsideOldInstall');
      const ok = body.indexOf('${If} $SvOldSetAside == "1"', aside);
      expect(ok).toBeGreaterThan(aside);
      expect(body.slice(ok)).toMatch(
        /\$\{If\} \$SvOldSetAside == "1"\s*\n\s*!insertmacro svLog "installing over the old version without its uninstaller"/,
      );
    });

    // After the pre-run the old uninstaller has deleted its registry keys (or
    // the old version is moved aside), so electron-builder computes
    // $keepShortcuts = "false" and addDesktopLink recreates a desktop link the
    // user had deleted - on every update. The setup remembers what the old
    // version kept and removes a link that was not there before.
    it('records KeepShortcuts and the desktop link before the pre-run runs the uninstaller', () => {
      const body = pre();
      const keep = body.indexOf('StrCpy $SvKeepShortcuts "1"');
      const link = body.indexOf('${If} ${FileExists} "$newDesktopLink"');
      const exec = body.indexOf('ExecWait');
      expect(body).toMatch(/StrCpy \$SvKeepShortcuts "0"/);
      expect(body).toMatch(/StrCpy \$SvDesktopLinkBefore "0"/);
      expect(keep).toBeGreaterThan(-1);
      expect(link).toBeGreaterThan(-1);
      expect(keep).toBeLessThan(exec);
      expect(link).toBeLessThan(exec);
      expect(body.slice(link, exec)).toMatch(/StrCpy \$SvDesktopLinkBefore "1"/);
      expect(code).toMatch(/^Var SvKeepShortcuts$/m);
      expect(code).toMatch(/^Var SvDesktopLinkBefore$/m);
    });

    it('deletes a recreated desktop link the user had removed, after the links exist', () => {
      // electron-builder's installSection runs addDesktopLink BEFORE customInstall.
      const section = readFileSync(
        path.join(
          REPO_ROOT,
          'node_modules',
          'app-builder-lib',
          'templates',
          'nsis',
          'installSection.nsh',
        ),
        'utf8',
      );
      expect(section.indexOf('addDesktopLink')).toBeGreaterThan(-1);
      expect(section.indexOf('addDesktopLink')).toBeLessThan(
        section.indexOf('!insertmacro customInstall'),
      );
      const install = macroBody('customInstall');
      expect(install).toContain('!insertmacro svDropRecreatedDesktopLink');
      const drop = macroBody('svDropRecreatedDesktopLink');
      expect(drop).toMatch(
        /\$\{If\} \$SvKeepShortcuts == "1"\s*\n\s*\$\{AndIf\} \$SvDesktopLinkBefore == "0"\s*\n\s*\$\{AndIf\} \$\{FileExists\} "\$newDesktopLink"/,
      );
      expect(drop).toContain('Delete "$newDesktopLink"');
      expect(drop).toMatch(/!insertmacro svLog "/);
      // Start-menu links are recreated at the same path: accepted.
      expect(drop).not.toMatch(/StartMenu/);
    });
  });

  // 0.10.2 → 0.10.5 in the field (domain controller over RDP): the update
  // stopped at electron-builder's own "SyncVault kann nicht geschlossen
  // werden" — no list, nothing running, every file in place — and the VM
  // never reproduced it. The old uninstaller runs with /S, so WHY it failed
  // was invisible. Setup and uninstaller now write one log, and a failed old
  // uninstaller is diagnosed into it.
  describe('setup log', () => {
    const LOG = '$INSTDIR.setup-log\\setup.log';
    const diag = (): string => {
      const m = /!define SV_DIAG_PS "([A-Za-z0-9+/=]+)"/.exec(code);
      expect(m, 'no SV_DIAG_PS define').not.toBeNull();
      return Buffer.from(m?.[1] ?? '', 'base64').toString('utf16le');
    };

    it('lives next to the install folder, where only administrators write and an update keeps it', () => {
      // Not $PLUGINSDIR / %TEMP% / Desktop: an elevated append through a link
      // an unelevated process planted there writes anywhere (SEC-9). And not
      // inside $INSTDIR, which the old uninstaller empties.
      expect(code).toContain(`!define SV_LOG_DIR "$INSTDIR.setup-log"`);
      expect(code).toContain(`!define SV_LOG_FILE "${LOG}"`);
      const log = macroBody('svLog');
      expect(log).toMatch(/FileOpen \$9 "\$\{SV_LOG_FILE\}" a/);
      expect(log).toMatch(/FileSeek \$9 0 END/);
      // Borrowed registers come back; a log line never changes the caller.
      expect(log.indexOf('Push $9')).toBeLessThan(log.indexOf('FileOpen'));
      expect(log).toMatch(/Pop \$8\s*\n\s*Pop \$9\s*$/);
    });

    it('starts every check with a header and keeps the file small', () => {
      const init = macroBody('svLogInit');
      expect(init).toMatch(/CreateDirectory "\$\{SV_LOG_DIR\}"/);
      expect(init).toMatch(/Rename "\$\{SV_LOG_FILE\}" "\$\{SV_LOG_FILE\}\.old"/);
      expect(init).toContain('${VERSION}');
      expect(init).toContain('$CMDLINE');
      const body = macroBody('customCheckAppRunning');
      expect(body.indexOf('!insertmacro svLogInit')).toBeGreaterThan(-1);
      expect(body.indexOf('!insertmacro svLogInit')).toBeLessThan(body.indexOf('sc.exe" query'));
    });

    it('records every process search, kill and locked-file check', () => {
      const body = macroBody('customCheckAppRunning');
      expect(body.match(/!insertmacro svLog "[^"]*\$SvFindExit/g)?.length).toBeGreaterThanOrEqual(
        3,
      );
      expect(body).toMatch(/!insertmacro svKillProcess\s*\n\s*!insertmacro svLog/);
      // What the dialogs name is in the log too.
      expect(macroBody('svListBlockers')).toMatch(/!insertmacro svLog "[^"]*\$3"/);
    });

    it('logs the old uninstaller result and diagnoses a failure before telling the user where to look', () => {
      const check = macroBody('svUninstallCheck');
      expect(check.match(/!insertmacro svLog /g)?.length).toBeGreaterThanOrEqual(3);
      const fail = check.indexOf('${ElseIf} $R0 != 0');
      const diagnose = check.indexOf('!insertmacro svDiagnose', fail);
      const box = check.indexOf('MessageBox', fail);
      expect(diagnose).toBeGreaterThan(fail);
      expect(box).toBeGreaterThan(diagnose);
      expect(check.slice(box, check.indexOf('\n', box))).toContain('${SV_LOG_FILE}');
      // ${Errors} is read before anything (svLog) can clear it.
      expect(check.indexOf('${If} ${Errors}')).toBeLessThan(check.indexOf('!insertmacro svLog'));
      // Which of electron-builder's two calls failed.
      expect(macroBody('customUnInstallCheck')).toMatch(/svUninstallCheck HKLM/);
      expect(macroBody('customUnInstallCheckCurrentUser')).toMatch(/svUninstallCheck HKCU/);
    });

    it('never calls an electron-builder plugin from a Function of this file', () => {
      // Functions here are compiled when installer.nsh is included, before
      // electron-builder adds its plugin folder. ${isUpdated} is a StdUtils
      // call: the first Windows build of the setup log died with "Plugin not
      // found, cannot call StdUtils::TestParameter". The Linux stub defines
      // isUpdated without a plugin, so only this check sees it.
      const functions = code.match(/^Function [\s\S]*?^FunctionEnd/gm) ?? [];
      expect(functions.length).toBeGreaterThanOrEqual(3);
      for (const fn of functions) {
        expect(fn).not.toMatch(/\$\{isUpdated\}|\$\{StdUtils\.|StdUtils::/);
      }
      expect(code).toMatch(/^Var SvUpdated$/m);
      expect(macroBody('svLogInit')).toMatch(/StrCpy \$SvUpdated \$3/);
    });

    it('lets a failing uninstaller diagnose itself into the same log', () => {
      expect(code).toMatch(
        /!ifdef BUILD_UNINSTALLER\s*\nFunction un\.onUninstFailed\s*\n[\s\S]*?svLog "uninstaller FAILED[\s\S]*?\$\{If\} \$SvUpdated != "yes"\s*\n\s*!insertmacro svDiagnose[\s\S]*?FunctionEnd/,
      );
    });

    it('documents the encoded diagnosis script verbatim next to it', () => {
      const doc = /; SV_DIAG_PS source:\n((?:; {2}.*\n)+)/.exec(nsh);
      expect(doc, 'no "; SV_DIAG_PS source:" comment block').not.toBeNull();
      const source = (doc?.[1] ?? '')
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => l.slice(3))
        .join('\n');
      expect(diag()).toBe(source);
    });

    it('only reads: inputs from the environment, output appended to the log', () => {
      const ps = diag();
      expect([...new Set(ps.match(/\$env:\w+/g) ?? [])].sort()).toEqual([
        '$env:SV_INSTDIR',
        '$env:SV_LOG',
        '$env:TEMP',
      ]);
      expect(ps).not.toMatch(
        /Move-Item|Rename-Item|Remove-Item|Set-Item|Set-Acl|\]::Move\(|\]::Delete\(|Add-Type/,
      );
      expect(ps).toContain('[System.IO.File]::AppendAllText($log');
      // The checks that tell the known causes apart.
      expect(ps).toContain('Get-CimInstance -ClassName Win32_Process');
      expect(ps).toContain('[System.Security.AccessControl.FileSystemRights]::Delete');
      expect(ps).toMatch(/GetBaseException\(\)/);
      // nsExec runs the 32-bit PowerShell: HKLM:\SOFTWARE is the WOW6432Node
      // view there and never shows the 64-bit uninstall key (VM run).
      expect(ps).toContain('[Microsoft.Win32.RegistryKey]::OpenBaseKey($h, $v)');
      expect(ps).toContain("'Registry64', 'Registry32'");
      expect(ps).toContain("'LocalMachine', 'CurrentUser'");
      expect(ps).not.toMatch(/HKLM:|HKCU:/);
      expect(macroBody('svDiagnose')).toMatch(/-EncodedCommand \$\{SV_DIAG_PS\}`/);
    });
  });

  it('says so out loud when the service does not come back', () => {
    // A backup service that silently stays down after an update is exactly
    // the silent misbehaviour CLAUDE.md forbids.
    expect(macroBody('svRestoreDaemonAndService')).toMatch(/MessageBox[^\n]*\/SD IDOK/);
  });

  // Review 2026-11-12 #190: a real uninstall left the deleted service's
  // inheritable Modify ACE on every granted folder, and a failed `sc delete`
  // went unnoticed until the next `service install` said "already exists".
  describe('real uninstall cleans up after the service (#190)', () => {
    it('removes the folder grants through the CLI before deleting the service', () => {
      const body = macroBody('customUnInstall');
      const revoke = body.indexOf('service revoke-grants`');
      const del = body.indexOf('sc.exe" delete');
      expect(revoke, 'no service revoke-grants call').toBeGreaterThan(-1);
      expect(revoke).toBeLessThan(del);
      expect(body.lastIndexOf('${IfNot} ${isUpdated}', revoke)).toBeGreaterThan(-1);
      // Node mode for that call only, and no NODE_OPTIONS from the user (#149).
      expect(body.indexOf('SetEnvironmentVariable(t "NODE_OPTIONS", p 0)')).toBeLessThan(revoke);
      expect(body.indexOf('SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", p 0)')).toBeGreaterThan(
        revoke,
      );
    });

    it('judges sc delete by its exit code and says when it failed', () => {
      const body = macroBody('customUnInstall');
      const del = body.indexOf('sc.exe" delete');
      const after = body.slice(del);
      expect(after).toMatch(/Pop \$0\s*\n\s*\$\{If\} \$0 != 0\s*\n\s*\$\{AndIf\} \$0 != 1060/);
      expect(after).toMatch(/svLog[^\n]*sc delete/);
    });
  });

  // Review 2026-11-12 #100: Electron's userData is named after package.json's
  // `name` — %APPDATA%\@syncvault\app — so the uninstall backup and the purge
  // looked at %APPDATA%\SyncVault and missed the app's real database.
  describe('per-user app data folder (#100)', () => {
    it('backs up the database Electron really uses, and the legacy one apart from it', () => {
      // The CLI copies each into its own subfolder (app, legacy-SyncVault).
      const body = macroBody('customUnInstall');
      expect(body).toContain(
        'SetEnvironmentVariable(t "SV_UNINSTALL_APP_DIR", t "$APPDATA\\@syncvault\\app")',
      );
      expect(body).toContain(
        'SetEnvironmentVariable(t "SV_UNINSTALL_LEGACY_DIR", t "$APPDATA\\SyncVault")',
      );
    });

    it('removes the app data folder on purge', () => {
      const body = macroBody('customUnInstallSection');
      expect(body).toContain('RMDir /r "$APPDATA\\@syncvault\\app"');
      // The scope folder only when it is empty — never /r.
      expect(body).toMatch(/RMDir "\$APPDATA\\@syncvault"\s*\n/);
      expect(body).toContain('RMDir /r "$APPDATA\\SyncVault"');
    });

    it('names the folder the app package really gets', () => {
      const pkg = JSON.parse(readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')) as {
        name?: string;
        productName?: string;
      };
      expect(pkg.name).toBe('@syncvault/app');
      expect(pkg.productName).toBeUndefined();
    });
  });

  // Review 2026-11-12 #207: the elevated (un)installer inherits the user's
  // environment — HKCU\Environment can set ProgramData to a folder the user
  // chose, and the purge then deleted THAT while the real data dir stayed.
  describe('machine data dir from the known folder, not the environment (#207)', () => {
    it('reads ProgramData nowhere from the environment', () => {
      // Review B7: the one read saves the user's value to put it back after
      // `service install` ran with the known-folder value — never used as a path.
      const saved = 'ReadEnvStr $SvSavedProgramData "ProgramData"';
      expect(code.replace(saved, '')).not.toMatch(/ReadEnvStr\s+\S+\s+"ProgramData"/i);
      const uses = code.match(/[^\n]*\$SvSavedProgramData[^\n]*/g) ?? [];
      expect(uses.map((l) => l.trim())).toEqual([
        saved,
        `System::Call 'kernel32::SetEnvironmentVariable(t "ProgramData", t "$SvSavedProgramData")i'`,
      ]);
    });

    it('takes CSIDL_COMMON_APPDATA through SetShellVarContext all, then goes back to current', () => {
      const body = macroBody('svMachineDataDir');
      const all = body.indexOf('SetShellVarContext all');
      const copy = body.indexOf('StrCpy ${OUT} $APPDATA');
      const current = body.indexOf('SetShellVarContext current');
      expect(all).toBeGreaterThan(-1);
      expect(copy).toBeGreaterThan(all);
      expect(current).toBeGreaterThan(copy);
    });

    // Review 2026-11-12 #60: svMachineDataDir leaves the context at
    // `current`. electron-builder's uninstall deletes its registry keys with
    // SHELL_CONTEXT afterwards — on HKCU, so the HKLM "Apps & Features" entry
    // of a per-machine install stayed behind.
    it('restores the install mode shell context after the per-user paths are used', () => {
      const restore = macroBody('svRestoreShellContext');
      // perMachine: true. Decided at compile time: $installMode is not yet
      // declared where installer.nsh is compiled.
      expect(restore).not.toMatch(/\$installMode/);
      expect(restore).toMatch(/!ifdef INSTALL_MODE_PER_ALL_USERS\s+SetShellVarContext all/);
      expect(restore).toMatch(/SetShellVarContext current/);
      for (const name of [
        'customUnInstall',
        'customUnInstallSection',
        'svRelocateDesktopServiceBackups',
      ]) {
        const body = macroBody(name);
        const lastData = body.lastIndexOf('svMachineDataDir');
        const lastRestore = body.lastIndexOf('!insertmacro svRestoreShellContext');
        expect(lastRestore, name).toBeGreaterThan(lastData);
        // Nothing after the restore uses the per-user folders again.
        expect(body.slice(lastRestore), name).not.toMatch(/\$APPDATA|\$DESKTOP/);
      }
    });

    // Review 2026-11-12 #161: `service start` and `service revoke-grants`
    // read the default data dir — from the inherited ProgramData, until the
    // installer handed over the known-folder value.
    it('hands the known-folder data root to the CLI calls as SV_MACHINE_DATA_DIR', () => {
      for (const [name, call] of [
        ['svRestoreDaemonAndService', 'service start`'],
        ['customUnInstall', 'service revoke-grants`'],
      ] as const) {
        const body = macroBody(name);
        const at = body.indexOf(call);
        const known = body.lastIndexOf('!insertmacro svMachineDataDir $SvMachineDir', at);
        const set = body.lastIndexOf(
          'SetEnvironmentVariable(t "SV_MACHINE_DATA_DIR", t "$SvMachineDir")',
          at,
        );
        const restore = body.indexOf('!insertmacro svRestoreShellContext', known);
        const clear = body.indexOf('SetEnvironmentVariable(t "SV_MACHINE_DATA_DIR", p 0)', at);
        expect(at, name).toBeGreaterThan(-1);
        expect(known, name).toBeGreaterThan(-1);
        expect(set, name).toBeGreaterThan(known);
        expect(restore, name).toBeGreaterThan(known);
        expect(restore, name).toBeLessThan(at);
        expect(clear, name).toBeGreaterThan(at);
      }
    });

    // Review 2026-11-12 #163: a backup root another user created made every
    // uninstall say "could not be backed up (Code 1)" with no reason.
    it('names a backup root another user created (exit 6)', () => {
      const body = macroBody('customUnInstall');
      const branch = body.indexOf('${ElseIf} $0 == 6');
      expect(branch).toBeGreaterThan(-1);
      const next = body.indexOf('${ElseIf}', branch + 1);
      const text = body.slice(branch, next);
      expect(text).toMatch(/MessageBox[^\n]*SyncVault-backup[^\n]*rmdir[^\n]*\/SD IDOK/);
      expect(text).toMatch(/svLog/);
    });

    // Review 2026-11-12 #160: the installer's `net stop` ran every
    // "beim Herunterfahren" job. The installed CLI marks the stop as planned
    // first (judged by nothing: an old CLI without the action is harmless).
    it('marks its own service stop as planned before net stop', () => {
      const body = macroBody('customCheckAppRunning');
      const mark = body.indexOf('service planned-stop`');
      const stop = body.indexOf('net.exe" stop');
      expect(mark).toBeGreaterThan(-1);
      expect(mark).toBeLessThan(stop);
      const set = body.lastIndexOf(
        'SetEnvironmentVariable(t "SV_MACHINE_DATA_DIR", t "$SvMachineDir")',
        mark,
      );
      expect(set).toBeGreaterThan(-1);
      expect(
        body.indexOf('SetEnvironmentVariable(t "SV_MACHINE_DATA_DIR", p 0)', mark),
      ).toBeLessThan(stop);
      expect(
        body.indexOf('SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", p 0)', mark),
      ).toBeLessThan(stop);
    });

    it('is used wherever the service data dir is needed', () => {
      for (const name of [
        'customUnInstall',
        'customUnInstallSection',
        'svRelocateDesktopServiceBackups',
      ]) {
        expect(macroBody(name), name).toMatch(/!insertmacro svMachineDataDir /);
      }
    });
  });

  // Review 2026-11-12 #91: `net start` exits 0 as soon as the winsw WRAPPER
  // runs, so a new service-main that crashed on start went unnoticed after an
  // update. The restart goes through the CLI's `service start`, which creates
  // the log folder and waits for the service itself to answer.
  describe('service restart after an update is confirmed (#91)', () => {
    const restore = (): string => macroBody('svRestoreDaemonAndService');

    it('starts the service through the installed CLI, judged by its exit code', () => {
      expect(restore()).toMatch(
        /nsExec::Exec `"\$INSTDIR\\SyncVault\.exe" "\$INSTDIR\\resources\\app\.asar\\node_modules\\@syncvault\\service\\dist\\cli\\cli\.js" service start`/,
      );
      expect(restore()).not.toMatch(/ExecToStack/);
    });

    it('runs the CLI in Node mode without the caller environment hooks, then clears the flag', () => {
      const body = restore();
      const cli = body.indexOf('service start`');
      const setNode = body.indexOf('SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")');
      const clearOptions = body.indexOf('SetEnvironmentVariable(t "NODE_OPTIONS", p 0)');
      const unsetNode = body.indexOf('SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", p 0)');
      expect(setNode).toBeGreaterThan(-1);
      expect(setNode).toBeLessThan(cli);
      expect(clearOptions).toBeGreaterThan(-1);
      expect(clearOptions).toBeLessThan(cli);
      // The finish page may launch the GUI: it must not inherit Node mode.
      expect(unsetNode).toBeGreaterThan(cli);
    });

    it('still tries net start when the CLI is missing or fails, and says so', () => {
      const body = restore();
      expect(body).toMatch(/net\.exe" start/);
      expect(body.indexOf('net.exe" start')).toBeGreaterThan(body.indexOf('service start`'));
      expect(body).toMatch(/MessageBox[^\n]*logs\\winsw[^\n]*\/SD IDOK/);
    });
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

    it('documents the encoded kill script verbatim next to it', () => {
      const doc = /; SV_KILL_PS source:\n((?:; {2}.*\n)+)/.exec(nsh);
      expect(doc, 'no "; SV_KILL_PS source:" comment block').not.toBeNull();
      const source = (doc?.[1] ?? '')
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => l.slice(3))
        .join('\n');
      const m = /!define SV_KILL_PS "([A-Za-z0-9+/=]+)"/.exec(code);
      expect(Buffer.from(m?.[1] ?? '', 'base64').toString('utf16le')).toBe(source);
    });

    it('takes its inputs only from SV_INSTDIR, SV_BLOCKERS_OUT and SV_SELF_PID', () => {
      const ps = encoded();
      expect([...new Set(ps.match(/\$env:\w+/g) ?? [])].sort()).toEqual([
        '$env:SV_BLOCKERS_OUT',
        '$env:SV_INSTDIR',
        '$env:SV_SELF_PID',
      ]);
      expect(ps).not.toMatch(/\$args|param\s*\(/i);
      // Nothing is spliced into the script text: the define goes in as is.
      expect(macroBody('svFindProcess')).toMatch(/-EncodedCommand \$\{SV_BLOCKERS_PS\}`/);
    });

    it('selects processes under the install folder, at most five', () => {
      const ps = encoded();
      expect(ps).toContain('Get-CimInstance -ClassName Win32_Process');
      expect(ps).toContain("$_.Path.StartsWith($prefix, 'OrdinalIgnoreCase')");
      expect(ps).toContain('Select-Object -First 5');
      // Only from the check that just ran: the list is its own output.
      expect(list()).toMatch(/\$\{If\} \$SvFindExit == 0/);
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
      // beforehand (file, hard link, symlink) is never written through by an
      // elevated process — the list is skipped (exit 2) and not read.
      expect(ps).toContain('[System.IO.FileMode]::CreateNew');
      expect(ps).not.toMatch(/Out-File|Set-Content|WriteAllText|Console\]::Out|Write-Output/);
      expect(ps.trimEnd().endsWith('exit 0')).toBe(true);
    });

    it('passes its inputs as environment variables and clears them after the call', () => {
      const body = macroBody('svFindProcess');
      const exec = body.indexOf('-EncodedCommand ${SV_BLOCKERS_PS}');
      expect(exec, 'no -EncodedCommand ${SV_BLOCKERS_PS}').toBeGreaterThan(-1);
      for (const name of ['SV_INSTDIR', 'SV_BLOCKERS_OUT', 'SV_SELF_PID']) {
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

    it('is written fresh by every check and read only after one that wrote it', () => {
      const find = macroBody('svFindProcess');
      // Never parse nsExec output: stderr carries `#< CLIXML` records.
      expect(find).not.toMatch(/ExecToStack/);
      // $PLUGINSDIR exists in the uninstaller only after InitPluginsDir.
      expect(find.indexOf('InitPluginsDir')).toBeGreaterThan(-1);
      expect(find.indexOf('InitPluginsDir')).toBeLessThan(find.indexOf('$PLUGINSDIR'));
      // Gone before the script runs: CreateNew must not meet an old list.
      expect(find.indexOf('Delete $1')).toBeGreaterThan(-1);
      expect(find.indexOf('Delete $1')).toBeLessThan(find.indexOf('nsExec::Exec'));
    });

    it('reads at most five lines of that list and deletes the file', () => {
      const body = list();
      // Reads, never runs anything: the check already did.
      expect(body).not.toMatch(/nsExec|ExecWait|ExecShell/);
      const gate = body.indexOf('${If} $SvFindExit == 0');
      const open = body.indexOf('FileOpen');
      expect(gate).toBeGreaterThan(-1);
      expect(open).toBeGreaterThan(gate);
      expect(body).toMatch(/FileReadUTF16LE/);
      expect(body).toMatch(/\$\{LoopUntil\} \$\w+ >= 5/);
      expect(body).toMatch(/DetailPrint/);
      expect(body.lastIndexOf('Delete')).toBeGreaterThan(body.indexOf('FileClose'));
      // (macroBody starts with the parameter list: ` OUT`.)
      expect(body).toMatch(/^\s*OUT\s*\n\s*StrCpy \$\{OUT\} ""/);
      // Display-only: the content is never executed, copied or used as a path.
      expect(body).not.toMatch(/CopyFiles|Rename/);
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
        'MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)$SvBlockers" /SD IDCANCEL IDRETRY svRetryApp',
      );
      expect(retry).toBeGreaterThan(-1);
      expect(collect).toBeGreaterThan(retry);
      expect(box).toBeGreaterThan(collect);
      expect(body).toMatch(
        /\$\{If\} \$SvBlockers != ""\s*\n\s*StrCpy \$SvBlockers "\$\\r\$\\n\$\\r\$\\nNoch aktiv \/ Still running:\$SvBlockers"/,
      );
      expect(body.match(/\$\(appCannotBeClosed\)/g)?.length).toBe(1);
      // Always marked: electron-builder shows the same text, without a list,
      // when the OLD uninstaller fails five times or extraction fails. A
      // field screenshot must tell which one fired.
      expect(body).toMatch(
        /\$\{Else\}\s*\n\s*StrCpy \$SvBlockers "\$\\r\$\\n\$\\r\$\\nKeine Prozessliste \/ no process list \(Code \$SvFindExit\)"/,
      );
      expect(body.indexOf('!insertmacro svRestoreAndQuit', box)).toBeGreaterThan(box);
    });
  });
});

// ---------------------------------------------------------------------------
// build/installer.nsh — "Als Windows-Dienst einrichten" on a fresh install (WP8)
// ---------------------------------------------------------------------------
// Field feedback 2026-12 #3: after a plain install only the desktop app ran,
// and jobs ran only while someone had it open. A fresh install now offers the
// service (checked by default on Windows Server, `/SERVICE=1` when silent).
// An update — and any setup over an existing installation — never changes the
// service state (owner decision 2026-10-03), so the option is not offered
// there at all.
describe('build/installer.nsh service option on a fresh install (WP8)', () => {
  const nsh = readFileSync(path.join(APP_DIR, 'build', 'installer.nsh'), 'utf8');
  const code = nsh
    .split('\n')
    .filter((line) => !/^\s*;/.test(line))
    .join('\n');
  const macroBody = (name: string): string => {
    const m = new RegExp(`!macro ${name}\\b([\\s\\S]*?)!macroend`).exec(code);
    expect(m, `installer.nsh defines no ${name} macro`).not.toBeNull();
    return m?.[1] ?? '';
  };

  it('decides in .onInit whether SyncVault was installed here before', () => {
    const init = macroBody('customInit');
    expect(init).toContain('!insertmacro svDetectExistingInstall');
    expect(init).toContain('!insertmacro svServiceChoiceFromCmdLine');
    const detect = macroBody('svDetectExistingInstall');
    // An auto-update, a setup run over an installed copy, a registered install.
    expect(detect).toContain('${isUpdated}');
    expect(detect).toMatch(/\$\{FileExists\} "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"/);
    expect(detect).toMatch(/ReadRegStr \$R0 HKLM "\$\{INSTALL_REGISTRY_KEY\}" InstallLocation/);
    expect(detect).toMatch(
      /StrCpy \$SvExistingInstall "no"[\s\S]*StrCpy \$SvExistingInstall "yes"/,
    );
  });

  it('reads /SERVICE=1 or /SERVICE=0 from the command line; nothing else switches it on', () => {
    const cmd = macroBody('svServiceChoiceFromCmdLine');
    expect(cmd).toContain('${GetParameters}');
    expect(cmd).toMatch(/\$\{GetOptions\} \$R0 "\/SERVICE=" \$R1/);
    expect(cmd).toMatch(/\$\{If\} \$R1 == "1"\s*\n\s*StrCpy \$SvServiceChoice "1"/);
  });

  it('shows a page after the folder choice, skipped over an existing install or service', () => {
    const page = macroBody('customPageAfterChangeDir');
    expect(page).toMatch(/Page custom svServicePageCreate svServicePageLeave/);
    const create = /Function svServicePageCreate([\s\S]*?)FunctionEnd/.exec(page)?.[1] ?? '';
    const abortExisting = create.indexOf('${If} $SvExistingInstall != "no"');
    expect(abortExisting, 'no skip over an existing install').toBeGreaterThan(-1);
    expect(create.slice(abortExisting, create.indexOf('${EndIf}', abortExisting))).toContain(
      'Abort',
    );
    expect(create).toMatch(/sc\.exe" query \$\{SYNCVAULT_SERVICE_KEY\}/);
    expect(create).toContain('${NSD_CreateCheckbox}');
    expect(create).toContain('Als Windows-Dienst einrichten (empfohlen für Server)');
    expect(create).toContain('Install as Windows service (recommended for servers)');
    // The command line wins; else the default follows the OS.
    expect(create).toMatch(/\$\{If\} \$SvServiceChoice == ""\s*\n\s*!insertmacro svServerDefault/);
    const leave = /Function svServicePageLeave([\s\S]*?)FunctionEnd/.exec(page)?.[1] ?? '';
    expect(leave).toContain('${NSD_GetState} $SvServiceCheckbox');
  });

  it('checks the box by default on Windows Server, read from the 64-bit registry', () => {
    const server = macroBody('svServerDefault');
    expect(server).toContain('SetRegView 64');
    expect(server).toMatch(
      /ReadRegStr \$R0 HKLM "SYSTEM\\CurrentControlSet\\Control\\ProductOptions" "ProductType"/,
    );
    // WinNT = client; ServerNT = server; LanmanNT = domain controller.
    expect(server).toMatch(/\$\{If\} \$R0 != ""\s*\n\s*\$\{AndIf\} \$R0 != "WinNT"/);
    // A page Function in this file calls no electron-builder plugin.
    expect(server).not.toMatch(/StdUtils/);
  });

  it('runs `service install` only on a fresh install, when chosen, without a registered service', () => {
    const install = macroBody('customInstall');
    // Last: the files, the daemon and the event-log source are in place.
    expect(install.trim().split('\n').pop()?.trim()).toBe('!insertmacro svInstallServiceIfChosen');
    const body = macroBody('svInstallServiceIfChosen');
    const existing = body.indexOf('${If} $SvExistingInstall != "no"');
    const chosen = body.indexOf('${ElseIf} $SvServiceChoice != "1"');
    const query = body.indexOf('sc.exe" query ${SYNCVAULT_SERVICE_KEY}');
    const run = body.indexOf('service install --migrate-desktop-jobs-if-present');
    expect(existing).toBeGreaterThan(-1);
    expect(chosen).toBeGreaterThan(existing);
    expect(query).toBeGreaterThan(chosen);
    expect(run).toBeGreaterThan(query);
    // Elevated + the user's environment (#149, #161): node mode for this call
    // only, no NODE_OPTIONS / NODE_PATH, the machine data dir from the known folder.
    expect(body.slice(0, run)).toContain('!insertmacro svMachineDataDir $SvMachineDir');
    expect(body.slice(0, run)).toMatch(/SetEnvironmentVariable\(t "NODE_OPTIONS", p 0\)/);
    expect(body.slice(0, run)).toMatch(/SetEnvironmentVariable\(t "NODE_PATH", p 0\)/);
    expect(body.slice(0, run)).toMatch(/SetEnvironmentVariable\(t "ELECTRON_RUN_AS_NODE", t "1"\)/);
    // Review round 2, R4: nor the CLI's own variables from the user's
    // environment — another data dir, a token or client id for the elevated
    // call, a skipped ancestor check.
    for (const name of [
      'SYNCVAULT_DATA_DIR',
      'SYNCVAULT_TOKEN',
      'SYNCVAULT_CLIENT_ID',
      'SYNCVAULT_TRUST_DATA_DIR',
    ]) {
      expect(body.slice(0, run)).toContain(`SetEnvironmentVariable(t "${name}", p 0)`);
    }
    // No console, no prompt: stdin is nul; the output goes to the admin-only log folder.
    const line = body.slice(body.lastIndexOf('\n', run), body.indexOf('\n', run));
    expect(line).toMatch(
      /^\s*nsExec::Exec `"\$SYSDIR\\cmd\.exe" \/d \/s \/c ""\$INSTDIR\\SyncVault\.exe" /,
    );
    expect(line).toContain('<nul >"${SV_LOG_DIR}\\service-install.log" 2>&1"`');
  });

  it('judges by the exit code and keeps the installation when the service setup fails', () => {
    const body = macroBody('svInstallServiceIfChosen');
    const run = body.indexOf('service install --migrate-desktop-jobs-if-present');
    const after = body.slice(run);
    expect(after).toMatch(/^[^\n]*\n\s*Pop \$0/);
    const fail = after.indexOf('${If} $0 != 0');
    expect(fail).toBeGreaterThan(-1);
    for (const name of ['svServiceIncompleteBox', 'svServiceNotRunningBox', 'svServiceFailedBox']) {
      const box = macroBody(name);
      expect(box, name).toMatch(/MessageBox MB_OK\|MB_ICONEXCLAMATION "[^\n]*" \/SD IDOK/);
      expect(box, name).toContain('${SV_LOG_DIR}\\service-install.log');
    }
    // Never Abort / Quit: SyncVault itself was installed.
    expect(body).not.toMatch(/\bAbort\b|\bQuit\b|SetErrorLevel/);
  });

  // Review B3 (pre-0.12.0): "registered but stopped" was reported as "runs
  // as a service" — the box chose by `sc query` (registered), not by the
  // state. Each exit code of `service install` has its own message; an
  // unknown code asks Windows whether the service is RUNNING.
  it('has a message per exit code and asks the real state for any other code', () => {
    const body = macroBody('svInstallServiceIfChosen');
    const after = body.slice(body.indexOf('service install --migrate-desktop-jobs-if-present'));
    expect(after).toMatch(/\$\{If\} \$0 == 10\s*\n\s*!insertmacro svServiceIncompleteBox/);
    expect(after).toMatch(/\$\{ElseIf\} \$0 == 11\s*\n\s*!insertmacro svServiceNotRunningBox/);
    const other = after.indexOf('!insertmacro svServiceStateNow $1');
    expect(other).toBeGreaterThan(after.indexOf('$0 == 11'));
    const tail = after.slice(other);
    expect(tail).toMatch(/\$\{If\} \$1 == 0\s*\n\s*!insertmacro svServiceIncompleteBox/);
    expect(tail).toMatch(/\$\{ElseIf\} \$1 == 1\s*\n\s*!insertmacro svServiceNotRunningBox/);
    expect(tail).toMatch(/\$\{Else\}\s*\n\s*!insertmacro svServiceFailedBox/);
    // The registration alone (sc query) never decides "it runs".
    expect(after).not.toMatch(/sc\.exe" query/);
    // Running = Get-Service says Running (exit 0); registered = 1; missing = 2.
    const state = macroBody('svServiceStateNow');
    expect(state).toContain(
      "if ((Get-Service -Name '${SYNCVAULT_SERVICE_KEY}' -ErrorAction Stop).Status -eq 'Running') { exit 0 } else { exit 1 } } catch { exit 2 }",
    );
    expect(state).not.toMatch(/ExecToStack/);
    // Only the incomplete box says "läuft"; the not-running one says it does not.
    expect(macroBody('svServiceIncompleteBox')).toMatch(/läuft als Windows-Dienst/);
    expect(macroBody('svServiceNotRunningBox')).toMatch(/läuft aber nicht/);
    expect(macroBody('svServiceNotRunningBox')).toMatch(/is not running/);
    expect(macroBody('svServiceNotRunningBox')).toContain('service start');
    expect(macroBody('svServiceFailedBox')).not.toMatch(/läuft als|runs as/);
  });

  // Review B7: the CLI computes its data dir from ProgramData, which the
  // elevated setup inherited from the user; the known-folder value goes in
  // for this one call and the old value comes back afterwards.
  it('sets ProgramData to the known-folder data root for `service install` only', () => {
    const body = macroBody('svInstallServiceIfChosen');
    const run = body.indexOf('service install --migrate-desktop-jobs-if-present');
    const save = body.indexOf('ReadEnvStr $SvSavedProgramData "ProgramData"');
    const set = body.indexOf('SetEnvironmentVariable(t "ProgramData", t "$SvMachineDir")');
    const restore = body.indexOf(
      'SetEnvironmentVariable(t "ProgramData", t "$SvSavedProgramData")',
    );
    expect(save).toBeGreaterThan(body.indexOf('!insertmacro svMachineDataDir $SvMachineDir'));
    expect(set).toBeGreaterThan(save);
    expect(set).toBeLessThan(run);
    expect(restore).toBeGreaterThan(run);
  });
});

// ---------------------------------------------------------------------------
// build/installer.nsh — optional PATH entry on a fresh install (WP9)
// ---------------------------------------------------------------------------
// Field feedback 2026-12: `SyncVault.exe` is a GUI binary, so typing the
// documented `syncvault …` needs the install folder on PATH. Offered on the
// fresh-install page, OFF by default (the user's choice, not the installer's),
// `/PATH=1` when silent; a real uninstall takes exactly that entry off again.
// PATH is never read or written by NSIS itself: its strings are capped at
// NSIS_MAX_STRLEN, and the classic ReadRegStr/StrCpy/WriteRegExpandStr round
// trip truncates a long machine PATH for good. A PowerShell script does it,
// with the folder in an environment variable.
describe('build/installer.nsh PATH option (WP9)', () => {
  const nsh = readFileSync(path.join(APP_DIR, 'build', 'installer.nsh'), 'utf8');
  const code = nsh
    .split('\n')
    .filter((line) => !/^\s*;/.test(line))
    .join('\n');
  const macroBody = (name: string): string => {
    const m = new RegExp(`!macro ${name}\\b([\\s\\S]*?)!macroend`).exec(code);
    expect(m, `installer.nsh defines no ${name} macro`).not.toBeNull();
    return m?.[1] ?? '';
  };
  const script = (): string => {
    const m = /!define SV_PATH_PS "([A-Za-z0-9+/=]+)"/.exec(code);
    expect(m, 'no SV_PATH_PS define').not.toBeNull();
    return Buffer.from(m?.[1] ?? '', 'base64').toString('utf16le');
  };

  it('documents the encoded script verbatim next to it', () => {
    const doc = /; SV_PATH_PS source:\n((?:; {2}.*\n)+)/.exec(nsh);
    expect(doc, 'no "; SV_PATH_PS source:" comment block').not.toBeNull();
    const source = (doc?.[1] ?? '')
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => l.slice(3))
      .join('\n');
    expect(script()).toBe(source);
  });

  it('takes the folder and the mode from environment variables only', () => {
    const ps = script();
    expect(ps).toContain('$dir = $env:SV_PATH_DIR');
    expect(ps).toContain('$mode = $env:SV_PATH_MODE');
    expect(ps).not.toMatch(/\$INSTDIR|Program Files/);
    expect(ps).toMatch(/\$mode -ne 'add' -and \$mode -ne 'remove'\)\) \{ exit 3 \}/);
  });

  it('edits the machine Path in the 64-bit registry, keeping REG_EXPAND_SZ and %vars%', () => {
    const ps = script();
    expect(ps).toContain('[Microsoft.Win32.RegistryView]::Registry64');
    expect(ps).toContain("'SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'");
    // The stored kind is written back; a missing value becomes REG_EXPAND_SZ.
    expect(ps).toContain("$kind = $k.GetValueKind('Path')");
    expect(ps).toContain('$kind = [Microsoft.Win32.RegistryValueKind]::ExpandString');
    expect(ps).toContain("$k.SetValue('Path', $new, $kind)");
    // Read unexpanded, or every %SystemRoot% entry would be frozen to its value.
    expect(ps).toContain('DoNotExpandEnvironmentNames');
    // [Environment]::SetEnvironmentVariable writes REG_SZ, and setx truncates at 1024.
    expect(ps).not.toMatch(/SetEnvironmentVariable|setx/i);
  });

  it('adds the folder once and removes only entries naming it', () => {
    const ps = script();
    // One comparison for both directions: case-insensitive, trailing \ ignored.
    expect(ps).toContain("$dir = $dir.TrimEnd('\\')");
    expect(ps).toContain("Where-Object { $_.Trim().TrimEnd('\\') -ine $dir }");
    // add: already present → nothing written; the old value is kept verbatim.
    expect(ps).toMatch(/if \(\$rest\.Count -ne \$parts\.Count\) \{ exit 0 \}/);
    expect(ps).toContain("$new = $old + ';' + $dir");
    // remove: nothing to remove → nothing written.
    expect(ps).toMatch(/if \(\$rest\.Count -eq \$parts\.Count\) \{ exit 0 \}/);
    expect(ps).toContain("$new = $rest -join ';'");
  });

  it('never reads or writes PATH through NSIS strings', () => {
    expect(code).not.toMatch(/ReadRegStr[^\n]*"Path"/i);
    expect(code).not.toMatch(/WriteReg\w*Str[^\n]*"Path"/i);
    expect(code).not.toMatch(/EnVar::|EnvVarUpdate/);
  });

  it('reads /PATH=1 from the command line; off otherwise, also on Windows Server', () => {
    expect(macroBody('customInit')).toContain('!insertmacro svPathChoiceFromCmdLine');
    const cmd = macroBody('svPathChoiceFromCmdLine');
    expect(cmd).toMatch(/StrCpy \$SvPathChoice "0"/);
    expect(cmd).toMatch(/\$\{GetOptions\} \$R0 "\/PATH=" \$R1/);
    expect(cmd).toMatch(/\$\{If\} \$R1 == "1"\s*\n\s*StrCpy \$SvPathChoice "1"/);
    expect(macroBody('svServerDefault')).not.toContain('SvPathChoice');
  });

  it('puts an unchecked checkbox on the fresh-install page, also when a service exists', () => {
    const page = macroBody('customPageAfterChangeDir');
    const create = /Function svServicePageCreate([\s\S]*?)FunctionEnd/.exec(page)?.[1] ?? '';
    expect(create).toContain('SyncVault-Befehl zur PATH-Variable hinzufügen');
    expect(create).toContain('Add the SyncVault command to the PATH variable');
    expect(create).toMatch(/\$\{NSD_CreateCheckbox\}[^\n]*\n\s*Pop \$SvPathCheckbox/);
    // Checked only when /PATH=1 said so.
    expect(create).toMatch(
      /\$\{If\} \$SvPathChoice == "1"\s*\n\s*\$\{NSD_Check\} \$SvPathCheckbox/,
    );
    // A registered service hides the service box, not the page — unless the
    // PATH option is hidden too (review D6: a folder outside Program Files).
    const query = create.indexOf('sc.exe" query ${SYNCVAULT_SERVICE_KEY}');
    expect(query).toBeGreaterThan(-1);
    const beforeDialog = create.slice(query, create.indexOf('nsDialogs::Create'));
    expect(beforeDialog.match(/\bAbort\b/g) ?? []).toHaveLength(1);
    expect(beforeDialog).toMatch(
      /\$\{If\} \$7 != "1"\s*\n\s*StrCpy \$SvPathChoice "0"\s*\n\s*\$\{If\} \$5 == "0"\s*\n\s*Abort/,
    );
    const leave = /Function svServicePageLeave([\s\S]*?)FunctionEnd/.exec(page)?.[1] ?? '';
    expect(leave).toContain('${NSD_GetState} $SvPathCheckbox');
    expect(leave).toMatch(/StrCpy \$SvPathChoice "1"/);
  });

  it('adds the entry on a fresh install when chosen, through the script, and announces it', () => {
    const install = macroBody('customInstall');
    const add = install.indexOf('!insertmacro svAddToPathIfChosen');
    expect(add).toBeGreaterThan(-1);
    expect(add).toBeLessThan(install.indexOf('!insertmacro svInstallServiceIfChosen'));
    const body = macroBody('svAddToPathIfChosen');
    expect(body.indexOf('${If} $SvExistingInstall != "no"')).toBeGreaterThan(-1);
    expect(body).toMatch(/\$SvPathChoice != "1"/);
    expect(body).toContain('!insertmacro svEditMachinePath "add"');
    const edit = macroBody('svEditMachinePath');
    // The bin folder (only syncvault.cmd), never $INSTDIR: there SyncVault.exe
    // wins the PATHEXT race and a bare `syncvault` opens the GUI.
    expect(edit).toMatch(/SetEnvironmentVariable\(t "SV_PATH_DIR", t "\$INSTDIR\\bin"\)/);
    expect(code).not.toMatch(/SV_PATH_DIR", t "\$INSTDIR"/);
    expect(edit).toMatch(/SetEnvironmentVariable\(t "SV_PATH_MODE", t "\$\{MODE\}"\)/);
    expect(edit).toMatch(
      /nsExec::Exec `"\$SYSDIR\\WindowsPowerShell\\v1\.0\\powershell\.exe" -NoProfile -NonInteractive -EncodedCommand \$\{SV_PATH_PS\}`/,
    );
    expect(edit).not.toMatch(/ExecToStack/);
    expect(edit).toMatch(/SetEnvironmentVariable\(t "SV_PATH_DIR", p 0\)/);
    expect(edit).toMatch(/SetEnvironmentVariable\(t "SV_PATH_MODE", p 0\)/);
    expect(edit).toMatch(
      /SendMessage \$\{HWND_BROADCAST\} \$\{WM_SETTINGCHANGE\} 0 "STR:Environment" \/TIMEOUT=/,
    );
  });

  // Review D6 (pre-0.12.0): a machine PATH entry for a folder a standard
  // user can write lets them plant `syncvault.cmd` for every administrator.
  // Offered and applied only for a $INSTDIR below Program Files.
  it('decides from $INSTDIR whether it lies below Program Files, without plugins', () => {
    const trusted = macroBody('svInstDirTrusted');
    // `..` could climb out of Program Files, `/` is a second spelling: either
    // makes the folder untrusted (GetFullPathName fails for a folder that does
    // not exist yet — the page runs before the files are written).
    expect(trusted).toMatch(/\$\{If\} \$R2 == "\.\."/);
    expect(trusted).toMatch(/\$\{If\} \$R2 == "\/"/);
    for (const root of ['$PROGRAMFILES64', '$PROGRAMFILES']) {
      expect(trusted).toContain(`StrCpy $R1 "${root}\\"`);
    }
    // A prefix compare with the trailing separator: "Program Files Evil" is not below.
    expect(trusted).toMatch(/StrLen \$R3 \$R1\s*\n\s*StrCpy \$R2 \$INSTDIR \$R3/);
    // `==` in LogicLib is case-insensitive (StrCmp), never StrCmpS.
    expect(trusted).toMatch(/\$\{If\} \$R2 == \$R1/);
    expect(trusted).not.toMatch(/StrCmpS|\bS==/);
    expect(trusted).not.toMatch(/StdUtils|::/);
  });

  it('hides the checkbox for a custom folder and ignores /PATH=1 there, with a log line', () => {
    const page = macroBody('customPageAfterChangeDir');
    const create = /Function svServicePageCreate([\s\S]*?)FunctionEnd/.exec(page)?.[1] ?? '';
    const check = create.indexOf('!insertmacro svInstDirTrusted $7');
    expect(check).toBeGreaterThan(-1);
    const box = create.indexOf('Pop $SvPathCheckbox');
    expect(create.lastIndexOf('${If} $7 == "1"', box)).toBeGreaterThan(check);
    const leave = /Function svServicePageLeave([\s\S]*?)FunctionEnd/.exec(page)?.[1] ?? '';
    expect(leave).toMatch(
      /\$\{If\} \$SvPathCheckbox != ""[\s\S]*\$\{NSD_GetState\} \$SvPathCheckbox/,
    );
    const body = macroBody('svAddToPathIfChosen');
    const trusted = body.indexOf('!insertmacro svInstDirTrusted $R9');
    const add = body.indexOf('!insertmacro svEditMachinePath "add"');
    expect(trusted).toBeGreaterThan(-1);
    expect(trusted).toBeLessThan(add);
    expect(body).toMatch(/svLog "path option: refused - \$INSTDIR is not below Program Files/);
  });

  it('removes the entry on a real uninstall only, never on an update', () => {
    const un = macroBody('customUnInstall');
    const remove = un.indexOf('!insertmacro svEditMachinePath "remove"');
    expect(remove).toBeGreaterThan(-1);
    const guard = un.lastIndexOf('${IfNot} ${isUpdated}', remove);
    expect(guard).toBeGreaterThan(-1);
    expect(un.slice(guard, remove)).not.toContain('${EndIf}');
    // Add and remove share svEditMachinePath, so the entry removed is exactly
    // the one added ($INSTDIR\bin).
    expect(code.match(/SetEnvironmentVariable\(t "SV_PATH_DIR", t "[^"]*"\)/g)).toHaveLength(1);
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
    '!define VERSION "0.0.0-test"',
    '!define INSTALL_REGISTRY_KEY "Software\\test-guid"',
    '!define UNINSTALL_REGISTRY_KEY "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\test-guid"',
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
    // electron-builder includes build/installer.nsh BEFORE its template, so
    // multiUser.nsh declares $installMode only AFTER our file: a Function in
    // installer.nsh that reads it fails the -WX compile (0.11.0's first
    // Windows build: "unknown variable/constant installMode").
    '!include "${INSTALLER_NSH}"',
    'Var installMode',
    '!include "allowOnlyOneInstallerInstance.nsh"',
    'OutFile "${OUTFILE}"',
    'RequestExecutionLevel admin',
    '!ifdef BUILD_UNINSTALLER',
    'Section "un.x"',
    '  StrCpy $installMode all',
    '  !insertmacro CHECK_APP_RUNNING',
    '  !insertmacro customUnInstall',
    'SectionEnd',
    '!insertmacro customUnInstallSection',
    'Section "x"',
    '  WriteUninstaller "$TEMP\\u.exe"',
    'SectionEnd',
    '!else',
    // Declared by electron-builder's installer.nsi, set by setLinkVars.
    'Var newDesktopLink',
    // WP8: electron-builder inserts customInit in .onInit and the page macro
    // after the directory page (assistedInstaller.nsh).
    'Function .onInit',
    '  !insertmacro customInit',
    'FunctionEnd',
    '!insertmacro customPageAfterChangeDir',
    // A custom page needs the instfiles page, or makensis warns (8000).
    'Page instfiles',
    // electron-builder runs customUnInstallCheck inside its Function
    // handleUninstallResult, with the old uninstaller's exit code in $R0.
    'Function stubHandleUninstallResult',
    '  !insertmacro customUnInstallCheck',
    '  !insertmacro customUnInstallCheckCurrentUser',
    'FunctionEnd',
    'Section "x"',
    '  StrCpy $installMode all',
    '  InitPluginsDir',
    '  StrCpy $newDesktopLink "$DESKTOP\\SyncVault.lnk"',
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

// `npm run ci:local` is THE pre-merge / pre-release gate (CLAUDE.md), and it
// reported "all jobs green" over a failed typecheck: `run_step_fatal` read
// `$?` inside `if ! "$@"; then`, where it is the status of the NEGATION — 0 —
// so the job exited 0 and `all.sh` counted it as passed. The same helper runs
// both builds in `e2e.sh`.
describe('scripts/ci/lib.sh run_step_fatal', () => {
  const runFatal = (command: string): ReturnType<typeof spawnSync> =>
    spawnSync(
      'bash',
      ['-c', `source scripts/ci/lib.sh; run_step_fatal "probe" ${command}; echo reached`],
      { encoding: 'utf8', cwd: REPO_ROOT, env: { ...process.env, NO_COLOR: '1' } },
    );

  it.skipIf(process.platform === 'win32')(
    'exits with the failing command’s own status and stops the job',
    () => {
      const failed = runFatal('bash -c "exit 3"');
      expect(failed.status).toBe(3);
      expect(`${String(failed.stdout)}${String(failed.stderr)}`).toContain('exit 3');
      expect(String(failed.stdout)).not.toContain('reached');
    },
  );

  it.skipIf(process.platform === 'win32')('passes a succeeding command through', () => {
    const passed = runFatal('true');
    expect(passed.status).toBe(0);
    expect(String(passed.stdout)).toContain('reached');
  });
});

// ---------------------------------------------------------------------------
// scripts/ci/check-npm-audit.mjs — the shipped tree blocks from MODERATE up
// ---------------------------------------------------------------------------
// Review 2026-11-12 #40: a moderate minimatch DoS and a basic-ftp process
// crash sat in the shipped tree while the gate printed green, because it only
// ever blocked HIGH/CRITICAL.
describe('scripts/ci/check-npm-audit.mjs', () => {
  const load = () => import('../../../../scripts/ci/check-npm-audit.mjs');
  const moderate = {
    vulnerabilities: {
      minimatch: {
        severity: 'moderate',
        via: [
          {
            severity: 'moderate',
            title: 'globparts amplification',
            url: 'https://github.com/advisories/GHSA-g3hv-75wg-m249',
          },
        ],
      },
    },
  };

  it('blocks a moderate advisory in the shipped tree', async () => {
    const { evaluateAudit, BLOCKING_SHIPPED, SHIPPED_ALLOWLIST } = await load();
    const result = evaluateAudit(moderate, {
      blocking: BLOCKING_SHIPPED,
      allowlist: SHIPPED_ALLOWLIST,
    });
    expect(result.offending.map((o) => o.id)).toEqual(['GHSA-g3hv-75wg-m249']);
  });

  it('accepts it once allowlisted, and the full-tree audit still ignores moderates', async () => {
    const { evaluateAudit, BLOCKING_SHIPPED, BLOCKING_ALL } = await load();
    const listed = evaluateAudit(moderate, {
      blocking: BLOCKING_SHIPPED,
      allowlist: new Map([['GHSA-g3hv-75wg-m249', 'unreachable']]),
    });
    expect(listed.offending).toEqual([]);
    expect([...listed.accepted]).toEqual(['GHSA-g3hv-75wg-m249']);
    const full = evaluateAudit(moderate, { blocking: BLOCKING_ALL, allowlist: new Map() });
    expect(full.offending).toEqual([]);
  });

  // #112 moved the renderer libraries to devDependencies: `--omit=dev` no
  // longer sees them, though Vite bundles them into every installer.
  it('blocks a moderate advisory in a bundled renderer library and below it', async () => {
    const { evaluateBundledAudit, RENDERER_BUNDLED, BLOCKING_SHIPPED, SHIPPED_ALLOWLIST } =
      await load();
    const report = {
      vulnerabilities: {
        'react-dom': {
          severity: 'moderate',
          via: [
            'scheduler',
            {
              severity: 'moderate',
              title: 'xss',
              url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc',
            },
          ],
          nodes: ['node_modules/react-dom'],
        },
        scheduler: {
          severity: 'moderate',
          via: [
            {
              severity: 'moderate',
              title: 'dos',
              url: 'https://github.com/advisories/GHSA-dddd-eeee-ffff',
            },
          ],
          nodes: ['node_modules/scheduler'],
        },
        storybook: {
          severity: 'moderate',
          via: [
            {
              severity: 'moderate',
              title: 'dev',
              url: 'https://github.com/advisories/GHSA-gggg-hhhh-iiii',
            },
          ],
          nodes: ['node_modules/storybook'],
        },
      },
    };
    const result = evaluateBundledAudit(report, {
      bundled: RENDERER_BUNDLED,
      blocking: BLOCKING_SHIPPED,
      allowlist: SHIPPED_ALLOWLIST,
    });
    expect(result.offending.map((o) => o.id).sort()).toEqual([
      'GHSA-aaaa-bbbb-cccc',
      'GHSA-dddd-eeee-ffff',
    ]);
  });

  it('lists every package the renderer imports as bundled', async () => {
    const { RENDERER_BUNDLED } = await load();
    const rendererDir = path.join(REPO_ROOT, 'packages', 'app', 'src', 'renderer');
    const imported = new Set<string>();
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== 'test-utils' && entry.name !== '__tests__') walk(full);
          continue;
        }
        if (
          !/\.tsx?$/.test(entry.name) ||
          /\.(spec|test|stories)\.tsx?$/.test(entry.name) ||
          entry.name === 'test-setup.ts'
        ) {
          continue;
        }
        for (const m of readFileSync(full, 'utf8').matchAll(/from '([^.'][^']*)'/g)) {
          const spec = m[1] ?? '';
          if (spec.startsWith('node:') || spec.startsWith('@syncvault/')) continue;
          const parts = spec.split('/');
          imported.add(spec.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? ''));
        }
      }
    };
    walk(rendererDir);
    const missing = [...imported].filter((name) => !RENDERER_BUNDLED.has(name));
    expect(missing).toEqual([]);
  });

  it('runs the shipped audit with --omit=dev', () => {
    const src = readFileSync(path.join(REPO_ROOT, 'scripts', 'ci', 'check-npm-audit.mjs'), 'utf8');
    expect(src).toContain("runAudit(['--omit=dev'])");
  });

  // Review 2026-11-12 #109: `shell: true` plus an args array is Node's
  // DEP0190, printed on every security run and a future hard error.
  it('never spawns npm with a shell AND an args array (DEP0190)', async () => {
    const { auditCommand } = await load();
    const viaNpm = auditCommand(['--omit=dev'], { npm_execpath: '/x/npm-cli.js' });
    expect(viaNpm).toEqual({
      file: process.execPath,
      args: ['/x/npm-cli.js', 'audit', '--omit=dev', '--json'],
      shell: false,
    });
    const bare = auditCommand(['--omit=dev'], {});
    expect(bare).toEqual({ file: 'npm audit --omit=dev --json', args: [], shell: true });
    for (const spec of [viaNpm, bare]) {
      expect(spec.shell && spec.args.length > 0).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// copy-workspace-deps.mjs — the packaged minimatch is the one core resolves
// ---------------------------------------------------------------------------
// Review 2026-11-12 #141: the override copy was taken from glob/ or
// app-builder-lib/ by major version, so a core bump (e.g. minimatch ^11 for an
// advisory) was tested in dev but the installer shipped whatever glob carried
// — and a missing copy was only a warning.
describe('workspace-overrides.mjs', () => {
  const load = () => import('../../scripts/workspace-overrides.mjs');

  function pkg(dir: string, body: Record<string, unknown>): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify(body));
  }

  function fixture(coreRange: string, coreNested: string | undefined): string {
    const root = mkdtempSync(path.join(tmpdir(), 'sv-overrides-'));
    pkg(path.join(root, 'node_modules', 'minimatch'), {
      name: 'minimatch',
      version: '3.1.5',
      dependencies: { 'brace-expansion': '^1.1.7' },
    });
    pkg(path.join(root, 'node_modules', 'brace-expansion'), {
      name: 'brace-expansion',
      version: '1.1.12',
    });
    pkg(path.join(root, 'node_modules', 'glob', 'node_modules', 'minimatch'), {
      name: 'minimatch',
      version: '10.2.5',
    });
    pkg(path.join(root, 'node_modules', 'balanced-match'), {
      name: 'balanced-match',
      version: '4.0.4',
    });
    pkg(path.join(root, 'packages', 'core'), {
      name: '@syncvault/core',
      dependencies: { minimatch: coreRange },
    });
    if (coreNested) {
      pkg(path.join(root, 'packages', 'core', 'node_modules', 'minimatch'), {
        name: 'minimatch',
        version: coreNested,
        dependencies: { 'brace-expansion': '^5.0.0' },
      });
      pkg(path.join(root, 'packages', 'core', 'node_modules', 'brace-expansion'), {
        name: 'brace-expansion',
        version: '5.0.12',
        dependencies: { 'balanced-match': '^4.0.2' },
      });
    }
    return root;
  }

  it('copies core’s own minimatch and its nested dependencies, not glob’s', async () => {
    const { resolveWorkspaceOverrides } = await load();
    const root = fixture('^11.0.0', '11.0.8');
    try {
      const plan = resolveWorkspaceOverrides({
        rootDir: root,
        workspaceDir: path.join(root, 'packages', 'core'),
        names: ['minimatch'],
      });
      expect(plan.map((p) => `${p.name}@${p.version}`)).toEqual([
        'minimatch@11.0.8',
        'brace-expansion@5.0.12',
      ]);
      expect(plan[0]?.dir).toBe(path.join(root, 'packages', 'core', 'node_modules', 'minimatch'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a resolved copy outside core’s declared range instead of warning', async () => {
    const { resolveWorkspaceOverrides } = await load();
    const root = fixture('^10.3.0', undefined);
    try {
      expect(() =>
        resolveWorkspaceOverrides({
          rootDir: root,
          workspaceDir: path.join(root, 'packages', 'core'),
          names: ['minimatch'],
        }),
      ).toThrow(/minimatch@3\.1\.5.*\^10\.3\.0/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses when the dependency cannot be found at all', async () => {
    const { resolveWorkspaceOverrides } = await load();
    const root = fixture('^11.0.0', undefined);
    rmSync(path.join(root, 'node_modules', 'minimatch'), { recursive: true });
    try {
      expect(() =>
        resolveWorkspaceOverrides({
          rootDir: root,
          workspaceDir: path.join(root, 'packages', 'core'),
          names: ['minimatch'],
        }),
      ).toThrow(/minimatch.*not found/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves the real tree to the minimatch core itself uses', async () => {
    const { resolveWorkspaceOverrides } = await load();
    const coreDir = path.join(REPO_ROOT, 'packages', 'core');
    const plan = resolveWorkspaceOverrides({
      rootDir: REPO_ROOT,
      workspaceDir: coreDir,
      names: ['minimatch'],
    });
    const requireFromCore = createRequire(path.join(coreDir, 'package.json'));
    // Test-only cast: minimatch's own package.json.
    const used = (
      JSON.parse(readFileSync(requireFromCore.resolve('minimatch/package.json'), 'utf8')) as {
        version: string;
      }
    ).version;
    const minimatch = plan.find((p) => p.name === 'minimatch');
    expect(minimatch?.version ?? 'hoisted').toBe(minimatch ? used : 'hoisted');
  });

  it('is what copy-workspace-deps.mjs uses, with no glob/app-builder-lib search left', () => {
    const src = readFileSync(path.join(APP_DIR, 'scripts', 'copy-workspace-deps.mjs'), 'utf8');
    expect(src).toContain("from './workspace-overrides.mjs'");
    expect(src).not.toContain("'app-builder-lib', 'node_modules'");
    expect(src).not.toContain('console.warn(`  ⚠ Could not find');
  });
});

// ---------------------------------------------------------------------------
// Every packaged workspace dependency is the declared version (#103)
// ---------------------------------------------------------------------------
// Only core's minimatch used to be copied. The 0.10.8 service declares chalk
// ^5.6.2 and fastify-plugin ^6.0.0 but shipped the dev-only root chalk 4.1.2
// and fastify-plugin 5.1.0, which electron-builder picked up on its own.
describe('packaged workspace dependencies (#103)', () => {
  const overrides = () => import('../../scripts/workspace-overrides.mjs');
  const natives = () => import('../../scripts/native-modules.mjs');

  it('plans the service’s own chalk and fastify-plugin under @syncvault/service', async () => {
    const { planWorkspaceCopies, findPackageDir } = await overrides();
    const appNm = path.join(APP_DIR, 'node_modules');
    const copies = planWorkspaceCopies({
      rootDir: REPO_ROOT,
      appNodeModules: appNm,
      workspaceDirs: [path.join(REPO_ROOT, 'packages', 'service')],
      exclude: ['keytar', 'better-sqlite3'],
    });
    const serviceDir = path.join(REPO_ROOT, 'packages', 'service');
    const version = (dir: string | undefined): string | undefined =>
      dir === undefined
        ? undefined
        : (JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version: string })
            .version;
    for (const name of ['chalk', 'fastify-plugin']) {
      const used = version(findPackageDir(serviceDir, name, REPO_ROOT));
      const hoisted = version(path.join(REPO_ROOT, 'node_modules', name));
      const copy = copies.find((c) => c.name === name);
      // When the root copy is the one the service uses, nothing is copied.
      if (used === hoisted) {
        expect(copy).toBeUndefined();
        continue;
      }
      expect(copy?.version).toBe(used);
      expect(copy?.workspace).toBe('@syncvault/service');
      expect(copy?.dir.startsWith(path.join(serviceDir, 'node_modules') + path.sep)).toBe(true);
      expect(copy?.to).toBe(path.join(appNm, '@syncvault', 'service', 'node_modules', name));
    }
    expect(copies.map((c) => c.name)).not.toContain('keytar');
  });

  it('lets two workspaces carry different majors of one package', async () => {
    const { planWorkspaceCopies } = await overrides();
    const root = mkdtempSync(path.join(tmpdir(), 'sv-ws-copies-'));
    const pkg = (dir: string, body: Record<string, unknown>): void => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify(body));
    };
    try {
      pkg(path.join(root, 'node_modules', 'chalk'), { name: 'chalk', version: '4.1.2' });
      pkg(path.join(root, 'packages', 'core'), {
        name: '@syncvault/core',
        dependencies: { chalk: '^3.0.0' },
      });
      pkg(path.join(root, 'packages', 'core', 'node_modules', 'chalk'), {
        name: 'chalk',
        version: '3.0.0',
      });
      pkg(path.join(root, 'packages', 'service'), {
        name: '@syncvault/service',
        dependencies: { chalk: '^5.6.2', '@syncvault/core': '*', keytar: '^7.9.0' },
      });
      pkg(path.join(root, 'packages', 'service', 'node_modules', 'chalk'), {
        name: 'chalk',
        version: '5.6.2',
      });
      const appNm = path.join(root, 'packages', 'app', 'node_modules');
      const copies = planWorkspaceCopies({
        rootDir: root,
        appNodeModules: appNm,
        workspaceDirs: [
          path.join(root, 'packages', 'core'),
          path.join(root, 'packages', 'service'),
        ],
        exclude: ['keytar'],
      });
      expect(copies.map((c) => [c.workspace, `${c.name}@${c.version}`, c.to])).toEqual([
        [
          '@syncvault/core',
          'chalk@3.0.0',
          path.join(appNm, '@syncvault', 'core', 'node_modules', 'chalk'),
        ],
        [
          '@syncvault/service',
          'chalk@5.6.2',
          path.join(appNm, '@syncvault', 'service', 'node_modules', 'chalk'),
        ],
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('copy-workspace-deps.mjs plans every workspace dependency, not a hand-kept list', () => {
    const src = readFileSync(path.join(APP_DIR, 'scripts', 'copy-workspace-deps.mjs'), 'utf8');
    expect(src).toContain('planWorkspaceCopies(');
    expect(src).not.toMatch(/OVERRIDE_DEPS\s*=/);
  });

  type Json = { version?: string; dependencies?: Record<string, string> };
  function reader(files: Record<string, Json>): (p: string) => Json | undefined {
    return (p) => files[p];
  }
  const GOOD: Record<string, Json> = {
    '/node_modules/@syncvault/core/package.json': {
      version: '0.10.8',
      dependencies: { minimatch: '^11.0.8' },
    },
    '/node_modules/@syncvault/core/node_modules/minimatch/package.json': { version: '11.0.8' },
    '/node_modules/minimatch/package.json': { version: '3.1.5' },
    '/node_modules/@syncvault/service/package.json': {
      version: '0.10.8',
      dependencies: { '@syncvault/core': '*', chalk: '^5.6.2', fastify: '^5.12.7' },
    },
    '/node_modules/@syncvault/service/node_modules/chalk/package.json': { version: '5.6.2' },
    '/node_modules/fastify/package.json': { version: '5.12.7' },
  };

  it('afterPack accepts a package whose workspace dependencies resolve in range', async () => {
    const { verifyPackedDependencies } = await natives();
    expect(verifyPackedDependencies({ readJson: reader(GOOD) })).toEqual([]);
  });

  it('afterPack refuses the 0.10.8 package: service on chalk 4.1.2', async () => {
    const { verifyPackedDependencies } = await natives();
    const files = { ...GOOD };
    files['/node_modules/@syncvault/service/node_modules/chalk/package.json'] = {
      version: '4.1.2',
    };
    const problems = verifyPackedDependencies({ readJson: reader(files) }).join('\n');
    expect(problems).toMatch(/@syncvault\/service.*chalk@4\.1\.2.*\^5\.6\.2/);
  });

  it('afterPack refuses a dependency that falls back to a wrong hoisted copy or is missing', async () => {
    const { verifyPackedDependencies } = await natives();
    const files = { ...GOOD };
    delete files['/node_modules/@syncvault/core/node_modules/minimatch/package.json'];
    delete files['/node_modules/fastify/package.json'];
    const problems = verifyPackedDependencies({ readJson: reader(files) }).join('\n');
    expect(problems).toMatch(/@syncvault\/core.*minimatch@3\.1\.5.*\^11\.0\.8/);
    expect(problems).toMatch(/@syncvault\/service needs fastify@\^5\.12\.7/);
  });

  it('runs from afterPack', () => {
    const src = readFileSync(path.join(APP_DIR, 'scripts', 'native-modules.mjs'), 'utf8');
    expect(src).toMatch(/\.\.\.verifyPackedDependencies\(/);
  });
});

// ---------------------------------------------------------------------------
// Production dependencies are what the packaged main process / service load
// ---------------------------------------------------------------------------
// electron-builder packs every `dependencies` tree into app.asar.
// Review 2026-11-12 #112: react, react-dom, @xyflow/react, dagre, i18next and
// cron-parser+luxon shipped a second time as node_modules (about 17 MB) although
// Vite had already bundled them into dist/renderer. #205: @fastify/swagger(-ui)
// and node-llama-cpp were excluded by name, but their transitive trees (ipull,
// cmake-js, tar, @fastify/static, glob, @reflink natives) still shipped.
describe('production dependencies', () => {
  function readPkg(rel: string): {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  } {
    // Test-only cast: the repo's own package.json files.
    return JSON.parse(readFileSync(path.join(REPO_ROOT, rel), 'utf8')) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
  }

  function sourcesUnder(dir: string): string[] {
    const out: string[] = [];
    const walk = (d: string): void => {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(entry.name) && !/\.(spec|test|stories)\.tsx?$/.test(entry.name)) {
          out.push(readFileSync(p, 'utf8'));
        }
      }
    };
    walk(dir);
    return out;
  }

  // Review 2026-11-12 #105: nodemailer sat on '~10.2.1' for weeks after a
  // one-day quarantine nobody lifted, so its minor releases (and any security
  // fix in them) could never arrive. A tilde range in shipped dependencies
  // now needs an entry here, with the reason and the day it must be lifted.
  const PINNED: Record<string, { reason: string; until: string }> = {};

  it('holds no shipped dependency on a tilde pin without a reason and an expiry', () => {
    const today = new Date().toISOString().slice(0, 10);
    const offenders: string[] = [];
    for (const rel of [
      'package.json',
      'packages/core/package.json',
      'packages/service/package.json',
      'packages/app/package.json',
    ]) {
      for (const [name, range] of Object.entries(readPkg(rel).dependencies ?? {})) {
        if (!range.startsWith('~')) continue;
        const pin = PINNED[name];
        if (pin === undefined) offenders.push(`${rel}: ${name}@${range} (no reason recorded)`);
        else if (pin.until < today)
          offenders.push(`${rel}: ${name}@${range} (expired ${pin.until})`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('lists in the app only packages the main process, service or core import', () => {
    const runtime = [
      ...sourcesUnder(path.join(APP_DIR, 'src', 'main')),
      ...sourcesUnder(path.join(APP_DIR, 'src', 'shared')),
      ...sourcesUnder(path.join(REPO_ROOT, 'packages', 'service', 'src')),
      ...sourcesUnder(path.join(REPO_ROOT, 'packages', 'core', 'src')),
    ].join('\n');
    const deps = Object.keys(readPkg('packages/app/package.json').dependencies ?? {}).filter(
      (name) => !name.startsWith('@syncvault/'),
    );
    const unused = deps.filter(
      (name) =>
        !runtime.includes(`from '${name}'`) &&
        !runtime.includes(`import('${name}')`) &&
        !runtime.includes(`from '${name}/`),
    );
    expect(unused, 'renderer-only packages belong in devDependencies').toEqual([]);
  });

  it('does not ship swagger or node-llama-cpp with the service', () => {
    const service = readPkg('packages/service/package.json');
    const shipped = { ...service.dependencies, ...service.optionalDependencies };
    for (const name of ['@fastify/swagger', '@fastify/swagger-ui', 'node-llama-cpp']) {
      expect(shipped, name).not.toHaveProperty(name);
    }
  });
});

// ---------------------------------------------------------------------------
// electron-builder.yml — what goes into the package (review 2026-11-12)
// ---------------------------------------------------------------------------
describe('electron-builder.yml package content', () => {
  interface BuilderConfig {
    files: string[];
    asarUnpack: string[];
    extraResources?: unknown;
    electronFuses?: Record<string, boolean>;
    win: { extraResources: Array<{ from: string; to: string }> };
    linux: { synopsis: string; description: string };
  }
  // Test-only cast: the repo's own builder config, parsed from disk.
  const config = parseYaml(
    readFileSync(path.join(APP_DIR, 'electron-builder.yml'), 'utf8'),
  ) as BuilderConfig;

  it('describes on Linux only features that ship (#146)', () => {
    const text = `${config.linux.synopsis}\n${config.linux.description}`;
    expect(text).not.toMatch(/SFTP|\bS3\b|OneDrive|AES|encrypt|shell integration/i);
  });

  it('leaves out better-sqlite3’s C sources, build intermediates and test extension (#206)', () => {
    for (const pattern of [
      '!node_modules/better-sqlite3/{deps,src,docs}/**',
      '!node_modules/better-sqlite3/build/Release/{obj,obj.target,.deps}/**',
      '!node_modules/better-sqlite3/build/Release/test_extension.node',
      '!node_modules/keytar/src/**',
      // The Windows build (MSBuild) leaves obj/**/*.tlog and *.recipe next to
      // keytar.node; afterPack refused 0.11.0's first VM build for them.
      '!node_modules/keytar/build/Release/{obj,obj.target,.deps}/**',
      '!node_modules/keytar/build/{deps,Makefile,config.gypi,*.mk,*.sln,*.vcxproj*}',
    ]) {
      expect(config.files).toContain(pattern);
    }
  });

  it('leaves out source maps and zod’s TypeScript sources, but keeps the manual (#209)', () => {
    expect(config.files).toContain('!**/*.map');
    expect(config.files).toContain('!node_modules/zod/src/**');
    expect(config.files.filter((p) => p.startsWith('!') && /docs/.test(p))).toEqual([
      '!node_modules/better-sqlite3/{deps,src,docs}/**',
    ]);
    expect(config.files).toContain('docs/**/*');
  });

  it('ships the 7-Zip licence next to 7za.exe, on Windows only (#210)', () => {
    const entry = config.win.extraResources.find((e) => /License\.txt$/.test(e.from));
    expect(entry).toBeDefined();
    const licence = readFileSync(path.join(APP_DIR, entry?.from ?? ''), 'utf8');
    expect(licence).toContain('7-Zip');
    expect(config.extraResources).toBeUndefined();
  });

  it('enforces the asar integrity hash and loads the app only from app.asar (#211)', () => {
    expect(config.electronFuses?.['enableEmbeddedAsarIntegrityValidation']).toBe(true);
    expect(config.electronFuses?.['onlyLoadAppFromAsar']).toBe(true);
    // syncvault.cmd, the Windows service and the afterPack ABI probe all run
    // SyncVault.exe with ELECTRON_RUN_AS_NODE=1.
    expect(config.electronFuses?.['runAsNode']).not.toBe(false);
    expect(config.electronFuses?.['enableNodeOptionsEnvironmentVariable']).not.toBe(false);
  });

  it('leaves out node-windows’ unused sudowin and elevate helpers, keeps winsw (#212)', () => {
    expect(config.files).toContain('!node_modules/node-windows/bin/sudowin{,/**}');
    expect(config.files).toContain('!node_modules/node-windows/bin/elevate{,/**}');
    expect(config.files.join('\n')).not.toMatch(/winsw/);
  });
});

// ---------------------------------------------------------------------------
// afterPack: nothing in the package that nobody runs (review 2026-11-12)
// ---------------------------------------------------------------------------
// #205 stray native addons (@reflink from node-llama-cpp's tree), #206
// better-sqlite3's C sources and test_extension.node, #209 source maps and
// zod's TypeScript sources, #212 node-windows' sudowin/sudo.exe — each slipped
// in through a dependency, so the check looks at the packed output itself.
describe('afterPack: packed content', () => {
  const load = () => import('../../scripts/native-modules.mjs');
  const GOOD_ASAR = [
    '/package.json',
    '/dist/main/electron-main.js',
    '/node_modules/zod/index.js',
    '/docs/manual/index.html',
  ];

  function unpacked(appOutDir: string, rels: string[]): void {
    for (const rel of rels) {
      const p = path.join(appOutDir, 'resources', 'app.asar.unpacked', rel);
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, 'x');
    }
  }

  function withOut(fn: (out: string) => void): void {
    const out = mkdtempSync(path.join(tmpdir(), 'sv-content-'));
    try {
      fn(out);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }

  const BASE = [
    'node_modules/better-sqlite3/build/Release/better_sqlite3.node',
    'node_modules/keytar/build/Release/keytar.node',
    'node_modules/node-windows/bin/winsw/winsw.exe',
    'docs/manual/index.html',
  ];

  it('accepts a package with only the expected natives, winsw and the manual', async () => {
    const { verifyPackedContents } = await load();
    withOut((out) => {
      unpacked(out, BASE);
      expect(verifyPackedContents({ appOutDir: out, asarEntries: GOOD_ASAR })).toEqual([]);
    });
  });

  it('names a stray native addon and the SQLite test extension', async () => {
    const { verifyPackedContents } = await load();
    withOut((out) => {
      unpacked(out, [
        ...BASE,
        'node_modules/@reflink/reflink-linux-x64-musl/reflink.linux-x64-musl.node',
        'node_modules/better-sqlite3/build/Release/test_extension.node',
      ]);
      const problems = verifyPackedContents({ appOutDir: out, asarEntries: GOOD_ASAR }).join('\n');
      expect(problems).toMatch(/reflink\.linux-x64-musl\.node/);
      expect(problems).toMatch(/test_extension\.node/);
    });
  });

  it('names C sources and node-gyp intermediates', async () => {
    const { verifyPackedContents } = await load();
    withOut((out) => {
      unpacked(out, [
        ...BASE,
        'node_modules/better-sqlite3/deps/sqlite3/sqlite3.c',
        'node_modules/better-sqlite3/build/Release/obj/gen/sqlite3/sqlite3.h',
      ]);
      const problems = verifyPackedContents({ appOutDir: out, asarEntries: GOOD_ASAR }).join('\n');
      expect(problems).toMatch(/deps\/sqlite3\/sqlite3\.c/);
      expect(problems).toMatch(/obj\/gen\/sqlite3\/sqlite3\.h/);
    });
  });

  it('names node-windows’ sudowin and elevate helpers', async () => {
    const { verifyPackedContents } = await load();
    withOut((out) => {
      unpacked(out, [
        ...BASE,
        'node_modules/node-windows/bin/sudowin/sudo.exe',
        'node_modules/node-windows/bin/elevate/elevate.cmd',
      ]);
      const problems = verifyPackedContents({ appOutDir: out, asarEntries: GOOD_ASAR }).join('\n');
      expect(problems).toMatch(/sudowin/);
      expect(problems).toMatch(/elevate/);
    });
  });

  it('names source maps, zod sources and packages that must not ship', async () => {
    const { verifyPackedContents } = await load();
    withOut((out) => {
      unpacked(out, BASE);
      const problems = verifyPackedContents({
        appOutDir: out,
        asarEntries: [
          ...GOOD_ASAR,
          '/dist/main/electron-main.js.map',
          '/node_modules/zod/src/v4/core/core.ts',
          '/node_modules/ipull/package.json',
          '/node_modules/react-dom/package.json',
          '/node_modules/@fastify/static/package.json',
        ],
      }).join('\n');
      expect(problems).toMatch(/source map.*electron-main\.js\.map/);
      expect(problems).toMatch(/zod\/src/);
      expect(problems).toMatch(/ipull/);
      expect(problems).toMatch(/react-dom/);
      expect(problems).toMatch(/@fastify\/static/);
    });
  });

  // Review 2026-11-12 #174: the service's dev server and its test helpers
  // shipped in every installer, unreferenced.
  it('names the service dev entry point and test helpers in app.asar', async () => {
    const { verifyPackedContents } = await load();
    withOut((out) => {
      unpacked(out, BASE);
      const problems = verifyPackedContents({
        appOutDir: out,
        asarEntries: [
          ...GOOD_ASAR,
          '/node_modules/@syncvault/service/dist/test-helpers.js',
          '/node_modules/@syncvault/service/dist/start.js',
        ],
      }).join('\n');
      expect(problems).toMatch(/test-helpers\.js/);
      expect(problems).toMatch(/dist\/start\.js/);
    });
  });

  it('copy-workspace-deps leaves the service dev-only files out of the copy (#174)', () => {
    const src = readFileSync(path.join(APP_DIR, 'scripts', 'copy-workspace-deps.mjs'), 'utf8');
    expect(src).toMatch(/DEV_ONLY_DIST/);
    expect(src).toMatch(/test-helpers/);
    expect(src).toMatch(/filter:/);
  });

  it('names a package without the offline manual', async () => {
    const { verifyPackedContents } = await load();
    withOut((out) => {
      unpacked(
        out,
        BASE.filter((p) => !p.startsWith('docs/')),
      );
      const problems = verifyPackedContents({ appOutDir: out, asarEntries: GOOD_ASAR }).join('\n');
      expect(problems).toMatch(/docs\/manual\/index\.html/);
    });
  });

  it('runs from afterPack', () => {
    const src = readFileSync(path.join(APP_DIR, 'scripts', 'native-modules.mjs'), 'utf8');
    expect(src).toMatch(/\.\.\.verifyPackedContents\(/);
  });

  // 0.12.0 VM smoke: the PATH entry is $INSTDIR\bin. An .exe (or any other
  // file) there could shadow syncvault.cmd again.
  function files(appOutDir: string, rels: string[]): void {
    for (const rel of rels) {
      const p = path.join(appOutDir, rel);
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, 'x');
    }
  }

  it('accepts a Windows package whose bin folder holds only syncvault.cmd', async () => {
    const { verifyCommandFolder } = await load();
    withOut((out) => {
      files(out, ['SyncVault.exe', 'syncvault.cmd', 'bin/syncvault.cmd']);
      expect(verifyCommandFolder({ appOutDir: out, platform: 'win32' })).toEqual([]);
    });
  });

  it('names a Windows package without bin/syncvault.cmd or the root shim', async () => {
    const { verifyCommandFolder } = await load();
    withOut((out) => {
      files(out, ['SyncVault.exe']);
      const problems = verifyCommandFolder({ appOutDir: out, platform: 'win32' }).join('\n');
      expect(problems).toMatch(/bin\/syncvault\.cmd/);
      expect(problems).toMatch(/syncvault\.cmd.*install root/);
    });
  });

  it('names an .exe or any other file in bin', async () => {
    const { verifyCommandFolder } = await load();
    withOut((out) => {
      files(out, ['syncvault.cmd', 'bin/syncvault.cmd', 'bin/SyncVault.exe', 'bin/readme.txt']);
      const problems = verifyCommandFolder({ appOutDir: out, platform: 'win32' }).join('\n');
      expect(problems).toMatch(/bin\/SyncVault\.exe/);
      expect(problems).toMatch(/bin\/readme\.txt/);
    });
  });

  it('checks nothing on Linux', async () => {
    const { verifyCommandFolder } = await load();
    withOut((out) => {
      expect(verifyCommandFolder({ appOutDir: out, platform: 'linux' })).toEqual([]);
    });
  });

  it('runs the command folder check from afterPack', () => {
    const src = readFileSync(path.join(APP_DIR, 'scripts', 'native-modules.mjs'), 'utf8');
    expect(src).toMatch(/\.\.\.verifyCommandFolder\(\{/);
  });
});

// ---------------------------------------------------------------------------
// Release builds pack a clean dist (review 2026-11-12 #208)
// ---------------------------------------------------------------------------
// The Linux .deb/AppImage were packed from the host's incremental dist/, which
// still held compiled SFTP/S3/OneDrive adapters, VSS and CryptoProvider —
// removed for security reasons and gone from src/ for weeks.
describe('stale dist files', () => {
  const load = () => import('../../scripts/workspace-overrides.mjs');

  it('names a compiled file whose source is gone', async () => {
    const { findStaleDist } = await load();
    const root = mkdtempSync(path.join(tmpdir(), 'sv-stale-'));
    try {
      for (const rel of ['src/a.ts', 'src/ui/b.tsx', 'dist/a.js', 'dist/a.d.ts', 'dist/a.js.map']) {
        mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        writeFileSync(path.join(root, rel), '');
      }
      expect(findStaleDist(root)).toEqual([]);
      for (const rel of ['dist/ui/b.js', 'dist/vss/index.js', 'dist/gone.js']) {
        mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        writeFileSync(path.join(root, rel), '');
      }
      expect(findStaleDist(root)).toEqual(['dist/gone.js', 'dist/vss/index.js']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses to copy a stale workspace dist into the package', () => {
    const src = readFileSync(path.join(APP_DIR, 'scripts', 'copy-workspace-deps.mjs'), 'utf8');
    expect(src).toMatch(/findStaleDist\(pkg\.src\)/);
  });

  it('cleans dist AND the build info before the release build', () => {
    // Test-only cast: the repo's own package.json files.
    const read = (rel: string): { scripts: Record<string, string> } =>
      JSON.parse(readFileSync(path.join(REPO_ROOT, rel), 'utf8')) as {
        scripts: Record<string, string>;
      };
    expect(read('package.json').scripts['dist']).toMatch(
      /^npm run clean --workspaces --if-present && npm run build && /,
    );
    for (const pkg of ['core', 'service']) {
      const clean = read(`packages/${pkg}/package.json`).scripts['clean'] ?? '';
      // Without the tsbuildinfo, tsc -b thinks the outputs are current and
      // emits nothing — a silently empty package.
      expect(clean, pkg).toContain("'dist'");
      expect(clean, pkg).toContain("'tsconfig.build.tsbuildinfo'");
    }
  });
});

// ---------------------------------------------------------------------------
// scripts/check-bundle-size.mjs — a budget that matches nothing is a failure
// ---------------------------------------------------------------------------
// Review 2026-11-12 #143: if the vendor chunk config stops applying (a
// deprecated Vite/Rolldown option dropped), react/i18n/xyflow fold into other
// chunks and the gate only printed a yellow MISSING.
describe('scripts/check-bundle-size.mjs', () => {
  const load = () => import('../../../../scripts/check-bundle-size.mjs');
  const asset = (file: string, gzipBytes = 1024) => ({
    file,
    normalised: file,
    rawBytes: gzipBytes * 3,
    gzipBytes,
  });

  it('fails when a required chunk is missing', async () => {
    const { evaluateBudgets, BUDGETS } = await load();
    const assets = BUDGETS.map((b) => asset(b.sample)).filter((a) => a.file !== 'xyflow.js');
    const { violations } = evaluateBudgets(assets, BUDGETS);
    expect(violations.map((v) => `${v.budget.name}:${v.kind}`)).toEqual(['xyflow:missing']);
  });

  it('passes when every budget is matched and under its limit', async () => {
    const { evaluateBudgets, BUDGETS } = await load();
    const { violations } = evaluateBudgets(
      BUDGETS.map((b) => asset(b.sample)),
      BUDGETS,
    );
    expect(violations).toEqual([]);
  });

  it('builds the vendor chunks with Rolldown’s codeSplitting, not deprecated options', () => {
    const vite = readFileSync(path.join(APP_DIR, 'vite.config.ts'), 'utf8');
    expect(vite).toContain('rolldownOptions');
    expect(vite).toContain('codeSplitting');
    expect(vite).not.toMatch(/^\s*(rollupOptions|manualChunks)\s*[:(]/m);
  });
});

// ---------------------------------------------------------------------------
// Lint flags deprecated APIs; the security gate claims only what it runs
// ---------------------------------------------------------------------------
// Review 2026-11-12 #144 (and #142): z.nativeEnum and z.string().email()
// piled up unnoticed, and `ci:local:security` printed PASS for an "ESLint
// security" step that only re-ran the ordinary lint.
// ---------------------------------------------------------------------------
// Coverage thresholds live where `npm run coverage` reads them (#107)
// ---------------------------------------------------------------------------
// The root config defined its projects inline and had no coverage block, so
// the thresholds in packages/*/vitest.config.ts never applied: `npm run
// coverage` enforced nothing while code-quality.md said "erzwungen".
describe('vitest coverage thresholds (#107)', () => {
  type Floors = Record<string, number>;
  type Coverage = {
    provider?: string;
    include?: string[];
    thresholds?: Record<string, number | Floors>;
  };
  type VitestConfig = { test?: { projects?: unknown[]; coverage?: Coverage } };

  // A computed path: tsc does not compile the root config into this program.
  const loadRoot = async (): Promise<VitestConfig> => {
    const mod: unknown = await import(path.join(REPO_ROOT, 'vitest.config.ts'));
    // Test-only cast: the default export of our own vitest.config.ts.
    return (mod as { default: VitestConfig }).default;
  };

  it('the root config carries the coverage block with the documented thresholds', async () => {
    const root = await loadRoot();
    const coverage = root.test?.coverage;
    expect(coverage?.provider).toBe('v8');
    expect(coverage?.include).toContain('packages/*/src/**/*.{ts,tsx}');
    expect(coverage?.thresholds?.['lines']).toBeGreaterThanOrEqual(70);
    expect(coverage?.thresholds?.['statements']).toBeGreaterThanOrEqual(70);
    expect(coverage?.thresholds?.['branches']).toBeGreaterThanOrEqual(70);
    expect(coverage?.thresholds?.['functions']).toBeGreaterThanOrEqual(75);
  });

  // Review of fix run 4: the aggregate let one package sink far below 70 %
  // while the larger ones held the sum up — code-quality.md promises the
  // floors per package.
  it('every package has its own floor, not only the aggregate', async () => {
    const thresholds = (await loadRoot()).test?.coverage?.thresholds ?? {};
    for (const pkg of ['core', 'service', 'app']) {
      const floors = thresholds[`packages/${pkg}/src/**`];
      expect(floors, `${pkg} has its own thresholds`).toBeTypeOf('object');
      const f = floors as Floors;
      expect(f['lines']).toBeGreaterThanOrEqual(70);
      expect(f['statements']).toBeGreaterThanOrEqual(70);
      expect(f['branches']).toBeGreaterThanOrEqual(70);
      expect(f['functions']).toBeGreaterThanOrEqual(75);
    }
  });

  it('runs every package config as a root project and keeps no coverage block there', async () => {
    const root = await loadRoot();
    const projects = root.test?.projects ?? [];
    for (const pkg of ['core', 'service', 'app']) {
      const rel = `packages/${pkg}/vitest.config.ts`;
      expect(projects, `${rel} is a root project`).toContain(rel);
      const src = readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      expect(src, `${rel} has no dead coverage block`).not.toMatch(/\bcoverage\s*:/);
    }
  });
});

describe('eslint.config.mjs and scripts/ci/security.sh', () => {
  it('errors on deprecated APIs in source files', async () => {
    const { ESLint } = await import('eslint');
    const eslint = new ESLint({ cwd: REPO_ROOT });
    // Test-only cast: calculateConfigForFile is typed as Promise<any>.
    const config = (await eslint.calculateConfigForFile('packages/core/src/models/schemas.ts')) as {
      rules: Record<string, unknown>;
    };
    const rule = config.rules['@typescript-eslint/no-deprecated'];
    const level = Array.isArray(rule) ? (rule[0] as unknown) : rule;
    expect([2, 'error']).toContain(level);
  }, 60_000);

  // Review 2026-11-12 #106: the global ignore list removed vite.config.ts —
  // the file #143 moved off the deprecated rollupOptions/manualChunks — so a
  // regression there was never linted, and its allowDefaultProject entry was
  // dead config.
  it('lints vite.config.ts with no-deprecated as an error', async () => {
    const { ESLint } = await import('eslint');
    const eslint = new ESLint({ cwd: REPO_ROOT });
    const file = 'packages/app/vite.config.ts';
    expect(await eslint.isPathIgnored(file)).toBe(false);
    const [result] = await eslint.lintText(
      // no-deprecated sees deprecated accesses and calls, not keys of an
      // object literal; the rollupOptions/manualChunks keys themselves are
      // guarded by the #143 text check above.
      "import type { BuildOptions } from 'vite';\nconst b: BuildOptions = {};\nexport const r = b.rollupOptions;\n",
      { filePath: path.join(REPO_ROOT, file) },
    );
    expect(result?.messages.map((m) => m.ruleId)).toContain('@typescript-eslint/no-deprecated');
  }, 60_000);

  it('lists in allowDefaultProject only files that are actually linted', async () => {
    const { ESLint } = await import('eslint');
    const eslint = new ESLint({ cwd: REPO_ROOT });
    const src = readFileSync(path.join(REPO_ROOT, 'eslint.config.mjs'), 'utf8');
    const block = /allowDefaultProject:\s*\[([^\]]*)\]/.exec(src)?.[1] ?? '';
    const globs = [...block.matchAll(/'([^']+)'/g)].map((m) => m[1] ?? '');
    expect(globs.length).toBeGreaterThan(0);
    const dead: string[] = [];
    for (const glob of globs) {
      let linted = false;
      for await (const match of fsGlob(glob, { cwd: REPO_ROOT })) {
        if (!(await eslint.isPathIgnored(match))) linted = true;
      }
      if (!linted) dead.push(glob);
    }
    expect(dead).toEqual([]);
  }, 60_000);

  // Review 2026-11-12 #110: eslint-plugin-jsx-a11y 6.10.2 declares eslint
  // up to ^9 while the repo runs ESLint 10 — the one peer conflict that made
  // every plain `npm install` fail with ERESOLVE. A root `overrides` entry
  // `{ "<plugin>": { "eslint": "$eslint" } }` resolves it explicitly.
  it('every root eslint plugin accepts the installed ESLint, or is overridden to', () => {
    const rootPkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      devDependencies?: Record<string, string>;
      overrides?: Record<string, unknown>;
    };
    const requireFromRoot = createRequire(path.join(REPO_ROOT, 'package.json'));
    const semver = requireFromRoot('semver') as {
      satisfies: (v: string, r: string, o?: object) => boolean;
    };
    const eslintVersion = (
      JSON.parse(
        readFileSync(path.join(REPO_ROOT, 'node_modules', 'eslint', 'package.json'), 'utf8'),
      ) as { version: string }
    ).version;
    const plugins = Object.keys(rootPkg.devDependencies ?? {}).filter((n) =>
      n.startsWith('eslint-plugin-'),
    );
    expect(plugins.length).toBeGreaterThan(0);
    const conflicts: string[] = [];
    for (const name of plugins) {
      const meta = JSON.parse(
        readFileSync(path.join(REPO_ROOT, 'node_modules', name, 'package.json'), 'utf8'),
      ) as { version: string; peerDependencies?: Record<string, string> };
      const range = meta.peerDependencies?.['eslint'];
      if (range === undefined || semver.satisfies(eslintVersion, range)) continue;
      const override = rootPkg.overrides?.[name];
      const pinned =
        typeof override === 'object' && override !== null
          ? (override as Record<string, unknown>)['eslint']
          : undefined;
      if (pinned === '$eslint') continue;
      conflicts.push(`${name}@${meta.version} wants eslint ${range}, installed ${eslintVersion}`);
    }
    expect(conflicts).toEqual([]);
  });

  it('documents no --legacy-peer-deps requirement once no peer conflict is left', () => {
    for (const rel of ['CLAUDE.md', 'scripts/ci/ci.sh', 'docs/native-modules.md']) {
      const src = readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      expect(src, rel).not.toMatch(/legacy-peer-deps/);
    }
  });

  it('uses eslint’s own defineConfig, not the deprecated tseslint.config', () => {
    const src = readFileSync(path.join(REPO_ROOT, 'eslint.config.mjs'), 'utf8');
    expect(src).not.toContain('tseslint.config(');
    expect(src).toContain("from 'eslint/config'");
  });

  it('does not report a security lint that does not exist', () => {
    const sh = readFileSync(path.join(REPO_ROOT, 'scripts', 'ci', 'security.sh'), 'utf8');
    expect(sh).not.toMatch(/ESLint security|eslint-plugin-security/);
  });
});

// Review of fix run 4: asar 3.4.1 splits an entry by `path.sep`. On win32 a
// forward-slash entry ('node_modules/@syncvault/core/package.json') became
// ONE segment, every lookup "was not found", the bare catch turned that into
// undefined — and afterPack reported @syncvault/core missing on every
// Windows build. The entry goes in with the platform separator; only "not
// found" reads as missing, any other failure is reported as itself.
describe('afterPack: reading package.json from app.asar', () => {
  const load = () => import('../../scripts/native-modules.mjs');

  it('names the entry with the platform separator', async () => {
    const { asarEntryPath } = await load();
    expect(asarEntryPath('/node_modules/@syncvault/core/package.json', '\\')).toBe(
      'node_modules\\@syncvault\\core\\package.json',
    );
    expect(asarEntryPath('/node_modules/@syncvault/core/package.json', '/')).toBe(
      'node_modules/@syncvault/core/package.json',
    );
  });

  it('reads a real archive; missing is undefined, broken JSON throws', async () => {
    const { asarJsonReader } = await load();
    const { createPackage } = await import('@electron/asar');
    const work = mkdtempSync(path.join(tmpdir(), 'sv-asar-read-'));
    try {
      const src = path.join(work, 'src');
      mkdirSync(path.join(src, 'node_modules', '@syncvault', 'core'), { recursive: true });
      writeFileSync(
        path.join(src, 'node_modules', '@syncvault', 'core', 'package.json'),
        '{"version":"1.2.3"}',
      );
      writeFileSync(path.join(src, 'broken.json'), '{not json');
      mkdirSync(path.join(work, 'out', 'resources'), { recursive: true });
      await createPackage(src, path.join(work, 'out', 'resources', 'app.asar'));
      const read = await asarJsonReader(path.join(work, 'out'));
      expect(read('/node_modules/@syncvault/core/package.json')).toEqual({ version: '1.2.3' });
      expect(read('/node_modules/nope/package.json')).toBeUndefined();
      expect(() => read('/broken.json')).toThrow();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
