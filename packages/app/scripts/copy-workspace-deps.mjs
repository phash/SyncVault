#!/usr/bin/env node
// ---------------------------------------------------------------------------
// SyncVault — Copy workspace dependencies for electron-builder
//
// electron-builder doesn't follow npm workspace symlinks.
// This script replaces the symlinks in the app's local node_modules with
// physical copies of dist/ + package.json so electron-builder packs them.
//
// It also copies dependencies that have version conflicts with the hoisted
// versions (e.g. core's minimatch vs the hoisted v3).
// ---------------------------------------------------------------------------

import { cpSync, mkdirSync, rmSync, lstatSync, existsSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { rebuildAll } from './native-modules.mjs';
import { findStaleDist, resolveWorkspaceOverrides } from './workspace-overrides.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_DIR = join(__dirname, '..');
const ROOT_DIR = join(APP_DIR, '..', '..');
const LOCAL_NM = join(APP_DIR, 'node_modules');

// Review 2026-11-12 #174: the service's dev server (start.ts) and its test
// helpers are compiled for `npm run dev` / the specs, never loaded by the app.
// verifyPackedContents (native-modules.mjs) refuses them in app.asar.
const DEV_ONLY_DIST = /^(start|test-helpers)\.(js|d\.ts)(\.map)?$/;

const WORKSPACE_PACKAGES = [
  { name: 'core', src: join(APP_DIR, '..', 'core') },
  { name: 'service', src: join(APP_DIR, '..', 'service') },
];

// Dependencies of @syncvault/core whose hoisted root copy is the wrong
// version (minimatch 3 at the root, core needs a newer major). The copy is
// the one Node resolves from packages/core, checked against core's range, plus
// its own nested dependencies (workspace-overrides.mjs, review #141).
const OVERRIDE_DEPS = ['minimatch'];

const scopeDir = join(LOCAL_NM, '@syncvault');
mkdirSync(scopeDir, { recursive: true });

// --- Refuse a stale dist (review #208) ---
// An incremental build keeps compiled files whose source was deleted; the
// Linux packages once shipped the removed SFTP/S3/OneDrive adapters this way.
for (const pkg of WORKSPACE_PACKAGES) {
  const stale = findStaleDist(pkg.src);
  if (stale.length > 0) {
    console.error(
      `  ✗ @syncvault/${pkg.name}: dist/ has files without a source:\n    ${stale.join('\n    ')}\n` +
        '    Run `npm run clean --workspaces --if-present && npm run build` — stopping the build.',
    );
    process.exit(1);
  }
}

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
  const distRoot = join(pkg.src, 'dist');
  cpSync(distRoot, join(dest, 'dist'), {
    recursive: true,
    filter: (from) =>
      pkg.name !== 'service' ||
      dirname(from) !== distRoot ||
      !DEV_ONLY_DIST.test(from.slice(distRoot.length + 1)),
  });
  cpSync(join(pkg.src, 'package.json'), join(dest, 'package.json'));
  console.log(`  ✓ @syncvault/${pkg.name} → app/node_modules/@syncvault/${pkg.name}/`);
}

// --- Fix version-conflicting dependencies ---
// A missing or out-of-range copy throws: the installer must never carry a
// version core was not tested with (review #141).
let overrides;
try {
  overrides = resolveWorkspaceOverrides({
    rootDir: ROOT_DIR,
    workspaceDir: join(APP_DIR, '..', 'core'),
    names: OVERRIDE_DEPS,
    onHoisted: (name, version) => {
      // A local copy from an earlier build would shadow the right hoisted one.
      rmSync(join(LOCAL_NM, name), { recursive: true, force: true });
      console.log(`  ✓ ${name}@${version} already correct (hoisted)`);
    },
  });
} catch (err) {
  console.error(`  ✗ ${err.message} — stopping the build.`);
  process.exit(1);
}
for (const dep of overrides) {
  const localDest = join(LOCAL_NM, dep.name);
  rmSync(localDest, { recursive: true, force: true });
  mkdirSync(dirname(localDest), { recursive: true });
  cpSync(dep.dir, localDest, { recursive: true });
  console.log(`  ✓ ${dep.name}@${dep.version} → app/node_modules/${dep.name}/ (as core resolves it)`);
}

// --- Copy native modules that need @electron/rebuild ---
// Native modules hoisted to root node_modules/ are not found by
// @electron/rebuild when it runs in packages/app/. Copy them locally
// so the rebuild targets the correct location.
const NATIVE_MODULES = ['better-sqlite3', 'keytar'];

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
// We use node-gyp directly with Electron headers (native-modules.mjs). A
// failed rebuild stops the build: before 0.10.3 it was logged and skipped, and
// the 0.10.2 AppImage was packed without better_sqlite3.node.

// electron may be hoisted to root node_modules
const electronPkgPath = existsSync(join(LOCAL_NM, 'electron', 'package.json'))
  ? join(LOCAL_NM, 'electron', 'package.json')
  : join(ROOT_DIR, 'node_modules', 'electron', 'package.json');
const electronPkg = JSON.parse(readFileSync(electronPkgPath, 'utf8'));
const electronVersion = electronPkg.version;
console.log(`\nRebuilding native modules for Electron ${electronVersion}...`);

const failed = rebuildAll({ mods: NATIVE_MODULES, modsDir: LOCAL_NM, electronVersion });
if (failed.length > 0) {
  console.error(`\nNative rebuild failed for ${failed.join(', ')} — stopping the build.`);
  process.exit(1);
}

console.log('\nWorkspace deps physically copied for electron-builder.');
