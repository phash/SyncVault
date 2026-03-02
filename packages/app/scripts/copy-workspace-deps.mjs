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

import { cpSync, mkdirSync, rmSync, lstatSync, existsSync, readFileSync } from 'fs';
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

console.log('\nWorkspace deps physically copied for electron-builder.');
