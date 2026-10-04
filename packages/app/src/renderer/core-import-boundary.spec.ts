// ---------------------------------------------------------------------------
// SyncVault — renderer ⇄ @syncvault/core import boundary
// ---------------------------------------------------------------------------
// IMPORTANT 13. `packages/app/vite.config.ts` aliases `@syncvault/core` to the
// browser-safe `packages/core/src/models/types.ts` for the REAL renderer
// bundle, because the full barrel drags `node:fs`, `better-sqlite3` and the
// whole sync engine into a browser context. Neither `vitest.config.ts` nor
// `tsc -b` uses that alias — both resolve the package normally, to
// `dist/index.js`. So a renderer file importing a VALUE the alias target does
// not re-export passes typecheck and every unit test, and fails only at
// `npm run build`, with a Rollup "is not exported by" error.
//
// WHY THIS SPEC AND NOT THE ALIAS. Adding the same alias to `vitest.config.ts`
// looks like the obvious fix and is the wrong one: several specs legitimately
// exercise the full core against the renderer's output — `simple-job-mapping`
// and `pipeline/compiler` both parse their payloads with the real
// `WorkflowStepSchema`, which is exactly the kind of check that catches a
// `.strict()` regression. Aliasing the whole test project would delete that
// coverage to buy this one. The boundary is a property of the SOURCE, so it is
// checked as one.
//
// SCOPE, stated honestly: this covers value imports, which are the ones the
// bundler resolves. `import type { … }` is erased before Rollup ever sees it
// and is deliberately not restricted.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// `packages/app` is a CommonJS package (no `"type": "module"`), so TypeScript
// rejects `import.meta` here; Vitest injects `__dirname` for every module, the
// same way `main/repo-tooling.spec.ts` resolves its paths.
const HERE = __dirname;
const RENDERER_DIR = HERE;
const APP_DIR = path.resolve(HERE, '..', '..');
const CORE_DIR = path.resolve(APP_DIR, '..', 'core');

/** Every `.ts`/`.tsx` file under `dir` that is not a spec. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...sourceFiles(full));
      continue;
    }
    if (!/\.tsx?$/.test(entry)) continue;
    if (/\.(spec|test)\.tsx?$/.test(entry)) continue;
    out.push(full);
  }
  return out;
}

/**
 * The named VALUE bindings a file imports from `@syncvault/core`.
 *
 * `import type { … }` statements are skipped whole, and inline `type X`
 * specifiers are dropped from a mixed statement — both are erased before the
 * bundler resolves anything.
 */
function coreValueImports(source: string): string[] {
  const names: string[] = [];
  const statement = /import\s+(type\s+)?\{([^}]*)\}\s*from\s*['"]@syncvault\/core['"]/g;
  for (const match of source.matchAll(statement)) {
    if (match[1] !== undefined) continue; // `import type { … }`
    for (const raw of (match[2] ?? '').split(',')) {
      const specifier = raw.trim();
      if (specifier === '' || specifier.startsWith('type ')) continue;
      // `Foo as Bar` — the imported name is the left half.
      const imported = specifier.split(/\s+as\s+/)[0]?.trim();
      if (imported) names.push(imported);
    }
  }
  return names;
}

describe('renderer @syncvault/core import boundary', () => {
  it('still aliases the package to the browser-safe types module', () => {
    // If this line moves, the assertion below is checking the wrong module and
    // has to be pointed at the new target — loudly, rather than by going quiet.
    const viteConfig = readFileSync(path.join(APP_DIR, 'vite.config.ts'), 'utf8');
    expect(viteConfig).toMatch(
      /'@syncvault\/core':\s*path\.resolve\(__dirname, '\.\.\/core\/src\/models\/types\.ts'\)/,
    );
  });

  it('imports only values the browser-safe alias target re-exports', async () => {
    // The compiled twin of the alias target: same module, importable at
    // runtime. Its runtime namespace is exactly the VALUE exports — interfaces
    // and type aliases are erased by the compiler, which is the set the
    // bundler has to resolve.
    const compiled = path.join(CORE_DIR, 'dist', 'models', 'types.js');
    const browserSafe: Record<string, unknown> = await import(
      /* @vite-ignore */ pathToFileURL(compiled).href
    );
    const exported = new Set(Object.keys(browserSafe));
    expect(exported.size).toBeGreaterThan(0);

    const offenders: string[] = [];
    for (const file of sourceFiles(RENDERER_DIR)) {
      for (const name of coreValueImports(readFileSync(file, 'utf8'))) {
        if (!exported.has(name)) {
          offenders.push(`${path.relative(APP_DIR, file)} imports "${name}"`);
        }
      }
    }

    // A failure here means `npm run build` would fail with a Rollup
    // "is not exported by" error. Either re-export the binding from
    // `packages/core/src/models/types.ts` (only if it is browser-safe — no
    // `node:*` at module scope, no better-sqlite3) or stop importing it in the
    // renderer.
    expect(offenders).toEqual([]);
  });
});
