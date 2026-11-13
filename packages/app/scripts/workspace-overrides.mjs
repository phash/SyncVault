// ---------------------------------------------------------------------------
// SyncVault — which nested dependencies of a workspace package must be copied
// ---------------------------------------------------------------------------
// The packaged @syncvault/core is a physical copy WITHOUT its own
// node_modules, so `require('minimatch')` inside the installer resolves to the
// top level of app.asar's node_modules — where the hoisted root copy (3.x)
// would sit. copy-workspace-deps.mjs therefore copies core's own copy there.
//
// Review 2026-11-12 #141: that copy used to be picked from glob/ or
// app-builder-lib/ by major version. A core bump was tested in dev (vitest
// sees core's nested copy) while the installer shipped glob's older one, and a
// missing copy was only a warning. Now the copy is the one Node resolves FROM
// the workspace package, every version is checked against the range that asked
// for it, and anything wrong throws — the build stops.
// ---------------------------------------------------------------------------

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';

const require = createRequire(import.meta.url);
const semver = require('semver');

function readPackage(dir) {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
}

/** Node's lookup: `<dir>/node_modules/<name>`, walking up to `rootDir`. */
export function findPackageDir(fromDir, name, rootDir) {
  let cur = fromDir;
  for (;;) {
    const candidate = join(cur, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (cur === rootDir) return undefined;
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

/**
 * The packages to copy to the app's top-level node_modules so that `names`
 * (dependencies of the workspace package in `workspaceDir`) and their own
 * dependencies resolve in the package exactly as they do from the workspace.
 * Packages that already resolve to the hoisted root copy are not listed
 * (`onHoisted` is told about them). Throws when a dependency is missing, does
 * not satisfy the range that asked for it, or is needed in two versions.
 */
export function resolveWorkspaceOverrides({ rootDir, workspaceDir, names, onHoisted }) {
  const workspace = readPackage(workspaceDir);
  const plan = [];
  const queue = names.map((name) => ({
    name,
    range: workspace.dependencies?.[name],
    from: workspaceDir,
    by: workspace.name ?? workspaceDir,
  }));
  while (queue.length > 0) {
    const { name, range, from, by } = queue.shift();
    const dir = findPackageDir(from, name, rootDir);
    if (!dir) throw new Error(`${name}${range ? `@${range}` : ''} (needed by ${by}) not found`);
    const meta = readPackage(dir);
    if (range && !semver.satisfies(meta.version, range)) {
      throw new Error(
        `${name}@${meta.version} (${dir}) is what ${by} resolves, but it needs ${range}`,
      );
    }
    // Copied along inside a package already planned.
    if (plan.some((p) => dir.startsWith(p.dir + sep))) continue;
    if (dir === join(rootDir, 'node_modules', name)) {
      onHoisted?.(name, meta.version);
      continue;
    }
    const earlier = plan.find((p) => p.name === name);
    if (earlier) {
      if (earlier.dir !== dir && earlier.version !== meta.version) {
        throw new Error(
          `${name} is needed as ${earlier.version} and ${meta.version}; both cannot sit at the top of the package`,
        );
      }
      continue;
    }
    plan.push({ name, version: meta.version, dir });
    for (const [dep, depRange] of Object.entries(meta.dependencies ?? {})) {
      queue.push({ name: dep, range: depRange, from: dir, by: `${name}@${meta.version}` });
    }
  }
  return plan;
}

/**
 * Review 2026-11-12 #103: what to copy into the PACKAGED workspace packages.
 * Every declared dependency of each workspace (except `@syncvault/*` and the
 * `exclude`d native modules, which copy-workspace-deps handles itself) is
 * resolved from the workspace as Node does; a copy that is not the hoisted
 * root one goes under `<appNodeModules>/<workspace name>/node_modules/`, so
 * two workspaces can each carry their own major. Before this only core's
 * minimatch was copied: the 0.10.8 service, which declares chalk ^5 and
 * fastify-plugin ^6, shipped the dev-only root chalk 4.1.2 and fastify-plugin
 * 5.1.0. Throws (via resolveWorkspaceOverrides) on a missing or out-of-range
 * dependency. `onHoisted(workspace, name, version)` is told about the rest.
 */
export function planWorkspaceCopies({
  rootDir,
  appNodeModules,
  workspaceDirs,
  exclude = [],
  onHoisted,
}) {
  const copies = [];
  for (const workspaceDir of workspaceDirs) {
    const workspace = readPackage(workspaceDir);
    const names = Object.keys(workspace.dependencies ?? {}).filter(
      (name) => !name.startsWith('@syncvault/') && !exclude.includes(name),
    );
    const plan = resolveWorkspaceOverrides({
      rootDir,
      workspaceDir,
      names,
      onHoisted: (name, version) => onHoisted?.(workspace.name, name, version),
    });
    const base = join(appNodeModules, ...workspace.name.split('/'), 'node_modules');
    for (const entry of plan) {
      copies.push({
        ...entry,
        workspace: workspace.name,
        to: join(base, ...entry.name.split('/')),
      });
    }
  }
  return copies;
}

/**
 * Compiled `.js` files under `<pkgDir>/dist` with no `.ts`/`.tsx` source under
 * `<pkgDir>/src` — left behind by an incremental build after the source was
 * deleted (review 2026-11-12 #208). Paths relative to `pkgDir`, sorted.
 */
export function findStaleDist(pkgDir) {
  const stale = [];
  const walk = (rel) => {
    const dir = join(pkgDir, 'dist', rel);
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(child);
      } else if (entry.name.endsWith('.js')) {
        const base = child.slice(0, -'.js'.length);
        const hasSource = ['.ts', '.tsx'].some((ext) =>
          existsSync(join(pkgDir, 'src', `${base}${ext}`)),
        );
        if (!hasSource) stale.push(`dist/${child}`);
      }
    }
  };
  walk('');
  return stale.sort();
}
