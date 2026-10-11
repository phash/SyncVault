// ---------------------------------------------------------------------------
// SyncVault — native modules: rebuild for Electron, then check the package
// ---------------------------------------------------------------------------
// The 0.10.2 Linux build: `node-gyp rebuild` of better-sqlite3 hit a 120 s
// timeout on a loaded host, the failure was logged and the build went on, and
// electron-builder packed an AppImage and a .deb WITHOUT better_sqlite3.node —
// an app that cannot open its database. Caught by hand before the deploy.
//
// Two guards, one per stage:
//   - rebuildNativeModule() (called by copy-workspace-deps.mjs in `predist`)
//     throws when the rebuild fails or leaves no module binary; the script
//     then exits non-zero and `predist` stops the build.
//   - afterPack (electron-builder hook, see electron-builder.yml) checks the
//     .node files that were actually packed: present, built for the target OS
//     (a Linux ELF in a Windows installer is the cross-build trap in
//     docs/release-build.md) and for Electron's ABI, not the build host's Node.
// ---------------------------------------------------------------------------

import { execSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The binaries each rebuilt module must leave in build/Release. */
export const NATIVE_BINARIES = {
  'better-sqlite3': ['better_sqlite3.node'],
  keytar: ['keytar.node'],
};

/** Compiling sqlite3.c on a loaded host took longer than 120 s. */
export const REBUILD_TIMEOUT_MS = 15 * 60_000;

/**
 * Rebuilds one module in `modDir` against Electron's headers.
 * Returns 'rebuilt', 'up-to-date' (sentinel for this Electron version) or
 * 'no-binding' (nothing to compile). Throws when node-gyp fails or the
 * module binary is missing afterwards; the sentinel is written only after
 * the binary is verified.
 */
export function rebuildNativeModule({ mod, modDir, electronVersion, exec = execSync }) {
  if (!existsSync(join(modDir, 'binding.gyp'))) return 'no-binding';

  const sentinel = join(modDir, `.electron-abi-${electronVersion}`);
  if (existsSync(sentinel)) return 'up-to-date';

  try {
    exec(
      `npx node-gyp rebuild --target=${electronVersion} --arch=x64 --dist-url=https://electronjs.org/headers --runtime=electron --build-from-source`,
      { cwd: modDir, stdio: 'pipe', timeout: REBUILD_TIMEOUT_MS },
    );
  } catch (err) {
    const reason =
      err.signal != null
        ? `killed by ${err.signal} (timed out after ${REBUILD_TIMEOUT_MS / 60_000} min?)`
        : `exit ${err.status ?? '?'}`;
    const tail = err.stderr?.toString().slice(-2000) ?? '';
    throw new Error(`${mod}: node-gyp rebuild failed — ${reason}: ${err.message}\n${tail}`);
  }

  const missing = (NATIVE_BINARIES[mod] ?? []).filter(
    (name) => !existsSync(join(modDir, 'build', 'Release', name)),
  );
  if (missing.length > 0) {
    throw new Error(
      `${mod}: node-gyp reported success but build/Release has no ${missing.join(', ')}`,
    );
  }

  writeFileSync(sentinel, new Date().toISOString());
  return 'rebuilt';
}

/**
 * Rebuilds every module under `modsDir`. Returns the modules that failed —
 * the caller must stop the build when the list is not empty.
 */
export function rebuildAll({
  mods,
  modsDir,
  electronVersion,
  rebuild = rebuildNativeModule,
  log = console.log,
  logError = console.error,
}) {
  const failed = [];
  for (const mod of mods) {
    try {
      const outcome = rebuild({ mod, modDir: join(modsDir, mod), electronVersion });
      if (outcome === 'no-binding') {
        log(`  ⏭ ${mod} — no binding.gyp, skipping rebuild`);
      } else if (outcome === 'up-to-date') {
        log(`  ⏭ ${mod} — already rebuilt for Electron ${electronVersion}, skipping`);
      } else {
        log(`  ✓ ${mod} — rebuilt for Electron ${electronVersion}`);
      }
    } catch (err) {
      logError(`  ✗ ${err.message}`);
      failed.push(mod);
    }
  }
  return failed;
}

const FORMATS = {
  linux: { name: 'Linux', magic: Buffer.from([0x7f, 0x45, 0x4c, 0x46]) },
  win32: { name: 'Windows', magic: Buffer.from('MZ') },
};

/**
 * Checks the .node files packed under `appOutDir`. Returns one line per
 * problem; empty means the package is fine. `abi` is Electron's
 * NODE_MODULE_VERSION — only modules that register a versioned entry point
 * (not N-API ones like keytar) carry it.
 */
export function verifyPackagedNatives({ appOutDir, platform, abi }) {
  const problems = [];
  const format = FORMATS[platform];
  const base = join(appOutDir, 'resources', 'app.asar.unpacked', 'node_modules');
  for (const [mod, names] of Object.entries(NATIVE_BINARIES)) {
    for (const name of names) {
      const file = join(base, mod, 'build', 'Release', name);
      if (!existsSync(file)) {
        problems.push(`${mod}/build/Release/${name} is missing from the package`);
        continue;
      }
      const body = readFileSync(file);
      if (format && !body.subarray(0, format.magic.length).equals(format.magic)) {
        problems.push(`${name} is not a ${format.name} binary`);
      }
      const registered = /node_register_module_v(\d+)/.exec(body.toString('latin1'));
      if (registered && registered[1] !== String(abi)) {
        problems.push(`${name} is built for ABI ${registered[1]}, Electron needs ${abi}`);
      }
    }
  }
  return problems;
}

/**
 * The Electron binary electron-builder just packed: the version pinned in
 * electron-builder.yml, which need not be the npm `electron` package the
 * modules were compiled against — that mismatch is what this check is for.
 * Named by electron-builder's own rule (platformPackager.js): only the Linux
 * packager has an `executableName`; elsewhere it is `appInfo.productFilename`.
 */
export function packedExecutable(context) {
  const { electronPlatformName: platform, packager } = context;
  const name = platform === 'linux' ? packager.executableName : packager.appInfo.productFilename;
  const ext = platform === 'win32' ? '.exe' : '';
  return join(context.appOutDir, `${name}${ext}`);
}

/** NODE_MODULE_VERSION of the packed Electron (RunAsNode is not fused off). */
function electronAbi(binary) {
  const run = spawnSync(binary, ['-p', 'process.versions.modules'], {
    encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  const abi = run.stdout?.trim();
  if (run.status !== 0 || !/^\d+$/.test(abi ?? '')) {
    throw new Error(`could not ask ${binary} for its ABI: ${run.stderr || run.error?.message}`);
  }
  return abi;
}

/** electron-builder afterPack hook: fail the build on a broken package. */
export async function afterPack(context, { abi = electronAbi(packedExecutable(context)) } = {}) {
  const problems = verifyPackagedNatives({
    appOutDir: context.appOutDir,
    platform: context.electronPlatformName,
    abi,
  });
  if (problems.length > 0) {
    throw new Error(`packaged native modules are broken:\n  ${problems.join('\n  ')}`);
  }
  console.log(`  • native modules verified  platform=${context.electronPlatformName} abi=${abi}`);
}
