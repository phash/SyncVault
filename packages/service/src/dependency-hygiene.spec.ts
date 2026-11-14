// ---------------------------------------------------------------------------
// SyncVault — Dependency hygiene regression test
// ---------------------------------------------------------------------------
// v0.6.0 shipped an installer whose embedded service crashed on launch with:
//
//   Cannot find package 'undici' imported from
//   ...\resources\app.asar\node_modules\@syncvault\service\dist\routes\url-safety.js
//
// Root cause: `url-safety.ts` value-imports `undici` (`import { Agent } from
// 'undici'`), but `undici` was never declared in @syncvault/service's
// `dependencies`. It only existed in node_modules as a transitive dep of
// devDependencies (electron / electron-builder / jsdom), so electron-builder's
// production-dependency walker never copied it into app.asar. It resolved fine
// in dev (hoisted) and in `vitest` (host node_modules) — but not in the
// packaged app. A unit test alone cannot catch this; this test catches the
// *class* of bug at its source.
//
// Rule enforced: every VALUE import of a third-party package in shipped
// (non-spec) source of @syncvault/service and @syncvault/core must resolve to
// a package that will actually be present in the installed app — i.e. a Node
// builtin, a @syncvault/* workspace package, or a package declared in
// `dependencies` / `optionalDependencies` of one of the shipped workspace
// packages. `import type` / `export type` statements are erased at compile
// time and therefore exempt.
// ---------------------------------------------------------------------------

import { readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url)); // packages/service/src
const serviceRoot = join(here, '..');
const coreRoot = join(here, '..', '..', 'core');
const appRoot = join(here, '..', '..', 'app');

/**
 * devDependencies that shipped source loads only through a dynamic import that
 * tolerates their absence. Review 2026-11-12 #205 made the swagger packages
 * devDependencies: `server.ts` imports them only when API docs are requested
 * and logs a warning instead of crashing when they are missing.
 */
const DEV_ONLY_GUARDED_IMPORTS = ['@fastify/swagger', '@fastify/swagger-ui'];

/** Build the set of package names guaranteed to be present in the shipped app. */
function buildShippableAllowlist(): Set<string> {
  const allow = new Set<string>([...builtinModules, ...DEV_ONLY_GUARDED_IMPORTS]);
  for (const pkgRoot of [serviceRoot, coreRoot, appRoot]) {
    const json = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    for (const name of Object.keys(json.dependencies ?? {})) allow.add(name);
    for (const name of Object.keys(json.optionalDependencies ?? {})) allow.add(name);
  }
  return allow;
}

/** Recursively collect shipped .ts files (skipping specs, dist, node_modules). */
function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      out.push(...collectSourceFiles(full));
    } else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.spec.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.d.ts')
    ) {
      out.push(full);
    }
  }
  return out;
}

/** Map an import specifier to its package name, or null for relative/builtin. */
function packageNameOf(specifier: string): string | null {
  if (specifier.startsWith('.') || specifier.startsWith('node:')) return null;
  const parts = specifier.split('/');
  if (specifier.startsWith('@')) {
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return parts[0] ?? specifier;
}

/** Extract third-party packages that are VALUE-imported (need a runtime dep). */
function valueImportedPackages(source: string): Set<string> {
  const found = new Set<string>();
  const add = (specifier: string): void => {
    const name = packageNameOf(specifier);
    if (name && !name.startsWith('@syncvault/')) found.add(name);
  };

  // `import ... from 'x'` / `export ... from 'x'` — skip type-only statements.
  const fromRe = /^\s*(?:import|export)\b([^'";]*?)\bfrom\s*['"]([^'"]+)['"]/gm;
  for (let m = fromRe.exec(source); m; m = fromRe.exec(source)) {
    const clause = (m[1] ?? '').trim();
    if (clause.startsWith('type ') || clause === 'type') continue; // erased at compile
    add(m[2] ?? '');
  }

  // `import 'x'` side-effect imports — always runtime.
  const sideRe = /^\s*import\s*['"]([^'"]+)['"]/gm;
  for (let m = sideRe.exec(source); m; m = sideRe.exec(source)) add(m[1] ?? '');

  // dynamic `import('x')` — always runtime.
  const dynRe = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (let m = dynRe.exec(source); m; m = dynRe.exec(source)) add(m[1] ?? '');

  return found;
}

describe('dependency hygiene (packaged-app regression guard)', () => {
  it('every runtime import in shipped core/service source is a declared shippable dependency', () => {
    const allow = buildShippableAllowlist();
    const offenders: string[] = [];

    for (const srcDir of [join(serviceRoot, 'src'), join(coreRoot, 'src')]) {
      for (const file of collectSourceFiles(srcDir)) {
        const source = readFileSync(file, 'utf8');
        for (const pkg of valueImportedPackages(source)) {
          if (!allow.has(pkg)) {
            offenders.push(`${pkg}  (imported by ${file.replace(/\\/g, '/')})`);
          }
        }
      }
    }

    expect(
      offenders,
      `Undeclared runtime dependencies — these will be missing from the packaged ` +
        `app.asar and crash the embedded service on launch. Add each to the ` +
        `importing workspace package's "dependencies":\n  ${offenders.join('\n  ')}`,
    ).toEqual([]);
  });

  // Review 2026-11-12 #145: the reverse direction. A declared dependency that
  // nothing imports still ships in app.asar — zod-to-json-schema (deprecated,
  // zero imports) and basic-ftp (two advisories, only for a dead endpoint) kept
  // `npm audit --omit=dev` from ever coming back clean.
  it('every declared core/service dependency is value-imported by shipped source', () => {
    const imported = new Set<string>();
    const sourceDirs = [
      join(serviceRoot, 'src'),
      join(coreRoot, 'src'),
      join(appRoot, 'src', 'main'),
    ];
    for (const srcDir of sourceDirs) {
      for (const file of collectSourceFiles(srcDir)) {
        for (const pkg of valueImportedPackages(readFileSync(file, 'utf8'))) imported.add(pkg);
      }
    }

    const unused: string[] = [];
    for (const pkgRoot of [serviceRoot, coreRoot]) {
      const json = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as {
        name?: string;
        dependencies?: Record<string, string>;
      };
      for (const name of Object.keys(json.dependencies ?? {})) {
        if (name.startsWith('@syncvault/')) continue;
        if (!imported.has(name)) unused.push(`${name}  (declared by ${json.name ?? pkgRoot})`);
      }
    }

    expect(
      unused,
      `Declared dependencies nothing imports — they ship in app.asar for nothing ` +
        `and keep npm audit noisy. Remove them:\n  ${unused.join('\n  ')}`,
    ).toEqual([]);
  });
});
