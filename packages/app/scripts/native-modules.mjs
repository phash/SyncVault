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
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, sep } from 'node:path';

const semver = createRequire(import.meta.url)('semver');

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

/** Native addons the package may carry (paths below app.asar.unpacked). */
const ALLOWED_NATIVE = new Set(
  Object.entries(NATIVE_BINARIES).flatMap(([mod, names]) =>
    names.map((name) => `node_modules/${mod}/build/Release/${name}`),
  ),
);

/** Source and build-intermediate files a node-gyp build leaves behind. */
const BUILD_LEFTOVER = /\.(c|cc|cpp|cxx|h|hh|hpp|o|obj|gyp|mk)$|(^|\/)(obj|obj\.target|\.deps)\//;

/**
 * Review 2026-11-12 #174: the service's development server and test helpers.
 * Nothing in the packaged app loads them; copy-workspace-deps leaves them out.
 */
const DEV_ONLY_SERVICE_FILE =
  /^\/node_modules\/@syncvault\/service\/dist\/(start|test-helpers)\.(js|d\.ts)$/;

/** Packages nothing in the packaged app loads (review #205, #112). */
export const FORBIDDEN_PACKAGES = [
  'node-llama-cpp',
  '@node-llama-cpp',
  'ipull',
  '@reflink',
  'cmake-js',
  '@fastify/swagger',
  '@fastify/swagger-ui',
  '@fastify/static',
  'react',
  'react-dom',
  '@xyflow',
  '@dagrejs',
  'i18next',
  'react-i18next',
  'cron-parser',
  'luxon',
];

function walkFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(p));
    else out.push(p);
  }
  return out;
}

/**
 * Checks what else was packed under `appOutDir`. `asarEntries` is the file
 * list of app.asar (paths starting with '/'). Returns one line per problem.
 *   - #205/#206: a native addon other than better_sqlite3.node / keytar.node
 *     (e.g. @reflink from node-llama-cpp's tree, better-sqlite3's
 *     test_extension.node), and C sources or node-gyp intermediates;
 *   - #212: node-windows' sudowin (sudo.exe, signed with our certificate)
 *     and elevate helpers;
 *   - #209: source maps and zod's TypeScript sources;
 *   - #205/#112: packages nothing in the packaged app loads;
 *   - the offline manual (app:openDocs) must still be there.
 */
export function verifyPackedContents({ appOutDir, asarEntries }) {
  const problems = [];
  const unpackedRoot = join(appOutDir, 'resources', 'app.asar.unpacked');
  const unpacked = walkFiles(unpackedRoot).map((p) =>
    relative(unpackedRoot, p).split(sep).join('/'),
  );
  for (const rel of unpacked) {
    if (rel.endsWith('.node') && !ALLOWED_NATIVE.has(rel)) {
      problems.push(`unexpected native addon in the package: ${rel}`);
    } else if (BUILD_LEFTOVER.test(rel)) {
      problems.push(`build leftover in the package: ${rel}`);
    } else if (/^node_modules\/node-windows\/bin\/(sudowin|elevate)\//.test(rel)) {
      problems.push(`unused node-windows helper in the package: ${rel}`);
    }
  }
  if (!unpacked.includes('docs/manual/index.html')) {
    problems.push('docs/manual/index.html (the offline manual) is missing from the package');
  }
  const maps = asarEntries.filter((e) => e.endsWith('.map'));
  if (maps.length > 0) {
    problems.push(`${maps.length} source map(s) in app.asar, e.g. ${maps[0]}`);
  }
  const zodSources = asarEntries.filter((e) => e.includes('/node_modules/zod/src/'));
  if (zodSources.length > 0) {
    problems.push(`zod/src (TypeScript sources) in app.asar, e.g. ${zodSources[0]}`);
  }
  for (const entry of asarEntries.filter((e) => DEV_ONLY_SERVICE_FILE.test(e))) {
    problems.push(`service development file in app.asar: ${entry}`);
  }
  for (const name of FORBIDDEN_PACKAGES) {
    const hit = asarEntries.find((e) => e.includes(`/node_modules/${name}/`));
    if (hit) problems.push(`${name} is in app.asar but nothing in the app loads it (${hit})`);
  }
  return problems;
}

/**
 * 0.12.0 VM smoke: the setup's PATH option adds `<install>\\bin`. A Windows
 * package needs the root shim and `bin/syncvault.cmd`, and nothing else in
 * bin/ — an .exe there (or any other PATHEXT file) would shadow the command
 * again, as SyncVault.exe did when the install root was on PATH.
 */
export function verifyCommandFolder({ appOutDir, platform }) {
  if (platform !== 'win32') return [];
  const problems = [];
  if (!existsSync(join(appOutDir, 'syncvault.cmd'))) {
    problems.push('syncvault.cmd is missing from the install root');
  }
  const binDir = join(appOutDir, 'bin');
  const inBin = walkFiles(binDir).map((p) => relative(binDir, p).split(sep).join('/'));
  if (!inBin.includes('syncvault.cmd')) {
    problems.push('bin/syncvault.cmd (the folder the PATH option adds) is missing');
  }
  for (const rel of inBin.filter((r) => r !== 'syncvault.cmd')) {
    problems.push(`unexpected file in bin/ (it is on PATH, beside syncvault.cmd): bin/${rel}`);
  }
  return problems;
}

/** Workspace packages whose declared dependencies afterPack checks. */
export const PACKED_WORKSPACES = ['@syncvault/core', '@syncvault/service'];

/**
 * Review 2026-11-12 #103: every declared dependency of the packed workspace
 * packages must resolve INSIDE app.asar (Node's lookup from the package: its
 * own node_modules, then the top level) to a version in the declared range.
 * electron-builder re-hoists on its own: 0.10.8 shipped the service with the
 * dev-only root chalk 4.1.2 and fastify-plugin 5.1.0 although it declares ^5
 * and ^6. `readJson(asarPath)` returns the parsed file or undefined.
 */
export function verifyPackedDependencies({ readJson, workspaces = PACKED_WORKSPACES }) {
  const problems = [];
  for (const workspace of workspaces) {
    const meta = readJson(`/node_modules/${workspace}/package.json`);
    if (meta === undefined) {
      problems.push(`${workspace} is missing from app.asar`);
      continue;
    }
    for (const [name, range] of Object.entries(meta.dependencies ?? {})) {
      if (name.startsWith('@syncvault/')) continue;
      const candidates = [
        `/node_modules/${workspace}/node_modules/${name}/package.json`,
        `/node_modules/${name}/package.json`,
      ];
      let found;
      for (const candidate of candidates) {
        found = readJson(candidate);
        if (found !== undefined) break;
      }
      if (found === undefined) {
        problems.push(`${workspace} needs ${name}@${range}, which is not in app.asar`);
      } else if (!semver.satisfies(found.version, range)) {
        problems.push(
          `${workspace} resolves ${name}@${found.version} in app.asar but declares ${range}`,
        );
      }
    }
  }
  return problems;
}

/**
 * An archive entry ('/a/b.json') as @electron/asar looks it up: relative and
 * split by the PLATFORM separator (asar 3.4.1 `split(path.sep)` — on win32 a
 * forward-slash name was one segment and never found).
 */
export function asarEntryPath(entry, separator = sep) {
  return entry.replace(/^\//, '').split('/').join(separator);
}

/**
 * Parsed JSON file inside app.asar, or undefined when it is not there. Any
 * other failure (unreadable archive, broken JSON) is thrown as itself — never
 * reported as "missing".
 */
export async function asarJsonReader(appOutDir) {
  const asarPath = join(appOutDir, 'resources', 'app.asar');
  const { extractFile } = await import('@electron/asar');
  return (entry) => {
    let raw;
    try {
      raw = extractFile(asarPath, asarEntryPath(entry));
    } catch (err) {
      if (err instanceof Error && /was not found in this archive/.test(err.message)) {
        return undefined;
      }
      throw err;
    }
    return JSON.parse(raw.toString('utf8'));
  };
}

/** File list of the packed app.asar, each path starting with '/'. */
async function listAsar(appOutDir) {
  const asarPath = join(appOutDir, 'resources', 'app.asar');
  if (!existsSync(asarPath)) return undefined;
  const { listPackage } = await import('@electron/asar');
  return listPackage(asarPath, { isPack: false }).map((e) => e.split(sep).join('/'));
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
export async function afterPack(
  context,
  { abi = electronAbi(packedExecutable(context)), asarEntries, readPackedJson } = {},
) {
  const problems = [
    ...verifyPackagedNatives({
      appOutDir: context.appOutDir,
      platform: context.electronPlatformName,
      abi,
    }),
  ];
  const entries = asarEntries ?? (await listAsar(context.appOutDir));
  if (entries === undefined) {
    problems.push('resources/app.asar is missing from the package');
  } else {
    problems.push(...verifyPackedContents({ appOutDir: context.appOutDir, asarEntries: entries }));
    problems.push(
      ...verifyCommandFolder({
        appOutDir: context.appOutDir,
        platform: context.electronPlatformName,
      }),
    );
    const readJson = readPackedJson ?? (await asarJsonReader(context.appOutDir));
    problems.push(...verifyPackedDependencies({ readJson }));
  }
  if (problems.length > 0) {
    throw new Error(`the packaged app is broken:\n  ${problems.join('\n  ')}`);
  }
  console.log(`  • native modules verified  platform=${context.electronPlatformName} abi=${abi}`);
}
