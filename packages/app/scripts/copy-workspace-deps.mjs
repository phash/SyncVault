#!/usr/bin/env node
// ---------------------------------------------------------------------------
// SyncVault — Copy workspace dependencies for electron-builder
//
// electron-builder doesn't follow npm workspace symlinks.
// This script replaces the symlinks in the app's local node_modules with
// physical copies of dist/ + package.json so electron-builder packs them.
//
// It also copies dependencies that have version conflicts with the hoisted
// versions (e.g. minimatch v10 vs hoisted v3).
// ---------------------------------------------------------------------------

import { cpSync, mkdirSync, rmSync, lstatSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_DIR = join(__dirname, '..');
const ROOT_DIR = join(APP_DIR, '..', '..');
const LOCAL_NM = join(APP_DIR, 'node_modules');

const WORKSPACE_PACKAGES = [
  { name: 'core', src: join(APP_DIR, '..', 'core') },
  { name: 'service', src: join(APP_DIR, '..', 'service') },
];

// Dependencies where the hoisted version is incompatible with what our
// workspace packages need. Copy the correct version from wherever it exists.
const OVERRIDE_DEPS = [
  { name: 'minimatch', requiredMajor: 10 },
  { name: 'brace-expansion', requiredMajor: 2 },
  { name: 'balanced-match', requiredMajor: 4 },
];

const scopeDir = join(LOCAL_NM, '@syncvault');
mkdirSync(scopeDir, { recursive: true });

// --- Copy workspace packages ---
for (const pkg of WORKSPACE_PACKAGES) {
  const dest = join(scopeDir, pkg.name);

  // Remove existing symlink or directory
  if (existsSync(dest)) {
    const stat = lstatSync(dest);
    if (stat.isSymbolicLink()) {
      rmSync(dest);
    } else {
      rmSync(dest, { recursive: true, force: true });
    }
  }

  mkdirSync(dest, { recursive: true });
  cpSync(join(pkg.src, 'dist'), join(dest, 'dist'), { recursive: true });
  cpSync(join(pkg.src, 'package.json'), join(dest, 'package.json'));
  console.log(`  ✓ @syncvault/${pkg.name} → app/node_modules/@syncvault/${pkg.name}/`);
}

// --- Fix version-conflicting dependencies ---
for (const dep of OVERRIDE_DEPS) {
  const localDest = join(LOCAL_NM, dep.name);

  // Check if hoisted version is correct
  const hoistedPkg = join(ROOT_DIR, 'node_modules', dep.name, 'package.json');
  if (existsSync(hoistedPkg)) {
    const hoistedVersion = JSON.parse(readFileSync(hoistedPkg, 'utf8')).version;
    const major = parseInt(hoistedVersion.split('.')[0], 10);
    if (major >= dep.requiredMajor) {
      console.log(`  ✓ ${dep.name}@${hoistedVersion} already correct (hoisted)`);
      continue;
    }
  }

  // Find the correct version somewhere in node_modules
  const searchDirs = [
    join(ROOT_DIR, 'node_modules', 'glob', 'node_modules', dep.name),
    join(ROOT_DIR, 'node_modules', 'app-builder-lib', 'node_modules', dep.name),
  ];

  let found = false;
  for (const src of searchDirs) {
    if (!existsSync(src)) continue;
    const srcPkg = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'));
    const major = parseInt(srcPkg.version.split('.')[0], 10);
    if (major >= dep.requiredMajor) {
      // Remove old and copy correct version
      if (existsSync(localDest)) {
        rmSync(localDest, { recursive: true, force: true });
      }
      cpSync(src, localDest, { recursive: true });
      console.log(`  ✓ ${dep.name}@${srcPkg.version} → app/node_modules/${dep.name}/ (override v${major})`);
      found = true;
      break;
    }
  }

  if (!found) {
    console.warn(`  ⚠ Could not find ${dep.name} >= v${dep.requiredMajor}`);
  }
}

// --- Copy native modules that need @electron/rebuild ---
// Native modules hoisted to root node_modules/ are not found by
// @electron/rebuild when it runs in packages/app/. Copy them locally
// so the rebuild targets the correct location.
const NATIVE_MODULES = ['better-sqlite3', 'cpu-features', 'keytar'];

for (const mod of NATIVE_MODULES) {
  const rootSrc = join(ROOT_DIR, 'node_modules', mod);
  const localDest = join(LOCAL_NM, mod);

  if (!existsSync(rootSrc)) {
    console.log(`  ⚠ ${mod} not found in root node_modules (skipping)`);
    continue;
  }

  // Remove existing local copy (might be a symlink or stale)
  if (existsSync(localDest)) {
    rmSync(localDest, { recursive: true, force: true });
  }

  cpSync(rootSrc, localDest, { recursive: true });
  console.log(`  ✓ ${mod} → app/node_modules/${mod}/ (native, for @electron/rebuild)`);
}

// --- Rebuild native modules against Electron's Node ABI ---
// @electron/rebuild doesn't reliably rebuild hoisted workspace native modules.
// We use node-gyp directly with Electron headers.
import { execSync } from 'child_process';

// electron may be hoisted to root node_modules
const electronPkgPath = existsSync(join(LOCAL_NM, 'electron', 'package.json'))
  ? join(LOCAL_NM, 'electron', 'package.json')
  : join(ROOT_DIR, 'node_modules', 'electron', 'package.json');
const electronPkg = JSON.parse(readFileSync(electronPkgPath, 'utf8'));
const electronVersion = electronPkg.version;
console.log(`\nRebuilding native modules for Electron ${electronVersion}...`);

for (const mod of NATIVE_MODULES) {
  const modDir = join(LOCAL_NM, mod);
  if (!existsSync(join(modDir, 'binding.gyp'))) {
    console.log(`  ⏭ ${mod} — no binding.gyp, skipping rebuild`);
    continue;
  }

  // Sentinel file: presence means this module was already rebuilt against this
  // exact Electron version. Skip the expensive node-gyp invocation if present.
  const abiSentinel = join(modDir, `.electron-abi-${electronVersion}`);
  if (existsSync(abiSentinel)) {
    console.log(`  ⏭ ${mod} — already rebuilt for Electron ${electronVersion}, skipping`);
    continue;
  }

  try {
    execSync(
      `npx node-gyp rebuild --target=${electronVersion} --arch=x64 --dist-url=https://electronjs.org/headers --runtime=electron --build-from-source`,
      { cwd: modDir, stdio: 'pipe', timeout: 120_000 },
    );
    // Write sentinel so the next build can skip this rebuild
    writeFileSync(abiSentinel, new Date().toISOString());
    console.log(`  ✓ ${mod} — rebuilt for Electron ${electronVersion}`);
  } catch (err) {
    console.error(`  ✗ ${mod} — rebuild failed:`, err.stderr?.toString().slice(-200) || err.message);
  }
}

console.log('\nWorkspace deps physically copied for electron-builder.');
