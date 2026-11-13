# Native Modules & Node ABI

Background for CLAUDE.md — extracted to keep the main guide focused on
daily rules. Consult this file when native-module loading fails (wrong
NODE_MODULE_VERSION, missing bindings, ABI drift).

## Node version requirement

**Node 24.14.0 or newer is required** (`engines.node` is `>=24.14.0`)
for `require(esm)` stability and newer V8, **NOT because it matches
Electron's ABI**. That floor is a minimum, not a pin — the dev host
currently runs **Node 26.x (`process.versions.modules` = `147`)**, while
**Electron 42.4.1's** bundled Node reports **ABI `146`**. Host Node and
Electron are different Node forks with different module-version numbers
regardless of the exact versions, so a single compiled `.node` only ever
matches one of the two runtimes.

An earlier CLAUDE.md note (commit `33313fe`, v0.3.0) claimed the
bump "fundamentally fixes ABI drift" — that was wrong, verified
live in v0.4.0 via
`node -e "console.log(process.versions.modules)"` returning `137` (the
host Node ABI at the time) on the same Windows host where Electron
successfully loaded its native modules at its bundled ABI `143`. The
exact numbers have since moved (now 147 host / 146 Electron); the lesson
— host ABI ≠ Electron ABI regardless of version string — has not.

**The actual defense against drift is CI-M2** — the
`copy-workspace-deps.mjs` invocation in `scripts/ci/e2e.sh` that
rebuilds `packages/app/node_modules/{better-sqlite3,keytar,cpu-features}`
against Electron headers via node-gyp. Don't remove.

## Native module ABI mismatch

Electron 42.4.1 bundles Node at ABI 146; the host Node is whatever you
have installed (currently Node 26.x = ABI 147). Whenever the host ABI
differs from Electron's, `npm install` compiles `better-sqlite3` /
`keytar` / `ssh2` against the HOST ABI and Electron refuses to load them with:

```
The module '…/better-sqlite3.node' was compiled against a different
Node.js version using NODE_MODULE_VERSION 147. This version of Node.js
requires NODE_MODULE_VERSION 146.
```

Fix: rebuild for Electron's ABI:

```bash
npm run rebuild:electron          # wrapper that runs @electron/rebuild
# or equivalent (version derived from the installed electron, never pinned):
npx @electron/rebuild -f --version "$(node -p "require('electron/package.json').version")"
```

Reverse direction (e.g. you rebuilt for Electron and now vitest fails):

```bash
npm rebuild better-sqlite3 keytar
```

`npm run ci:local:ci` has an `npm rebuild` pre-step so the vitest leg
self-heals. `npm run ci:local:e2e` has an `@electron/rebuild` pre-step
so the Playwright leg self-heals. But the TRAILING state of whichever
script ran last determines what your dev session sees. If your manual
`npm run dev` fails with the ABI error above, the last local command
was likely a vitest run — just re-run `npm run rebuild:electron`.

## `scripts/ci/e2e.sh` — two rebuild calls, both required

`@electron/rebuild` walks the declared dependency graph from the
project root and rebuilds `root/node_modules/*`, but it does NOT
see the physical copies under
`packages/app/node_modules/{better-sqlite3,keytar,cpu-features}`
that `predist` creates. Electron loads the physical copies at
runtime (their location is closer in Node's module resolution than
root), so both rebuild calls are required. Do NOT "simplify"
`e2e.sh` by deleting the `copy-workspace-deps.mjs` invocation —
you will re-introduce the silent "NODE_MODULE_VERSION X vs 143"
dialog on every fresh e2e run on a host whose Node ABI does not
already match Electron's.

## Post-install / post-dist cleanup rules

**After any `npm install` — always follow up with
`npm run rebuild:electron`** if you plan to run Electron next.
Fresh `npm install` compiles native modules for the host Node ABI;
Electron needs its own Node ABI. Skipping this step is how the
"Der eingebettete Service konnte nicht gestartet werden" dialog
gets re-introduced.

**After `npm run dist` — clean up before `npm run dev`.** The
`predist` hook (`packages/app/scripts/copy-workspace-deps.mjs`)
copies `@syncvault/{core,service}` AND their native deps
(`better-sqlite3`, `keytar`, `cpu-features`) into
`packages/app/node_modules/` as PHYSICAL copies for electron-builder
to pack. These stay on disk after the build and break subsequent
`npm run dev` / e2e runs with a different error:

```
Could not locate the bindings file. Tried:
  → packages/app/node_modules/better-sqlite3/build/better_sqlite3.node
  → packages/app/node_modules/better-sqlite3/build/Debug/better_sqlite3.node
  …
```

The `bindings` resolver finds the app-local `better-sqlite3/` (which
has no compiled `.node` file because the predist excluded it) and
stops walking before reaching the root `node_modules/`. Fix:

```bash
rm -rf packages/app/node_modules/@syncvault \
       packages/app/node_modules/better-sqlite3 \
       packages/app/node_modules/keytar \
       packages/app/node_modules/cpu-features
npm run rebuild:electron
```

## Peer dependencies

A plain `npm install` resolves; no peer-deps flag is needed (review
2026-11-12 #110). eslint-plugin-jsx-a11y's ESLint cap is settled by a root
`overrides` entry. History: `planung/audit-v0.1.9/INSTALL-NOTES.md`.
