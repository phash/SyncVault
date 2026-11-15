#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# SyncVault — local CI (mirrors .github/workflows/ci.yml)
# ---------------------------------------------------------------------------
# Runs the same checks the remote CI job does, in the same order:
#   1. Typecheck (tsc -b for the build graph, then the noEmit per-package
#      tsconfig.json files so *.spec.ts / *.spec.tsx are type-checked too —
#      the build configs exclude specs, so `tsc -b` alone never saw them)
#   2. Lint (eslint)
#   3. Unit tests (vitest, 1922 tests across 121 spec files)
#   4. Build (workspace build)
#   5. Vite renderer build
#   6. Bundle-size guard (scripts/check-bundle-size.mjs)
#
# Unlike remote CI we DO NOT run `npm ci` — the local working tree uses
# the already-installed node_modules. If you suspect drift, run
# `npm install` first.
#
# Usage:
#   bash scripts/ci/ci.sh           # full run
#   CI_FAST=1 bash scripts/ci/ci.sh # skip build steps (lint+type+test only)
# ---------------------------------------------------------------------------

set -uo pipefail

# shellcheck source=./lib.sh
source "$(dirname "$0")/lib.sh"
cd_repo_root

require_bin npm
require_bin node

section "Environment"
# Installed Electron version drives every @electron/rebuild call below, so the
# native-module ABI always matches the real Electron — no hard-coded version to
# go stale (mirrors packages/app/scripts/copy-workspace-deps.mjs). Don't pin it.
export ELECTRON_VERSION="$(node -p "require('electron/package.json').version")"
info "node $(node --version)"
info "npm $(npm --version)"
info "electron $ELECTRON_VERSION"
info "pwd $(pwd)"

run_step_fatal "Typecheck (tsc -b + specs)" npm run typecheck
run_step       "Lint (eslint)"      npm run lint

# ── Native module ABI management (v0.2.3) ───────────────────────────────
#
# Electron bundles its own Node with a different ABI than the host Node
# (as of 2026-06: Electron 42.x = ABI 146, host Node 26.x = ABI 147).
# vitest runs under the host Node, Electron (dev + e2e) runs under its
# own Node. A single compiled binary can only match ONE of the two ABIs,
# so we have to switch contexts around the vitest step.
#
# Strategy:
#   1. BEFORE vitest: `npm rebuild` → host Node ABI → vitest passes
#   2. AFTER vitest:  `@electron/rebuild` → Electron ABI
#
# The trailing state of ci.sh is ALWAYS Electron ABI, which means:
#   - `npm run dev` (after ci.sh) works out of the box
#   - `npm run ci:local:e2e` (after ci.sh) works without a rebuild
#   - A subsequent vitest run will again flip back to host Node ABI,
#     then flip back to Electron — fully self-healing.
#
# Users who manually launch SyncVault in the middle of a CI run will
# see the ABI error only if their launch lands between step (1) and
# step (2). That window is ~30 s; acceptable.
run_step "Native module ABI → host Node (for vitest)" bash -c 'npm rebuild better-sqlite3 keytar 2>&1 | tail -3'

run_step       "Unit tests (vitest)" npm test

# Standalone package (not a workspace): install its own deps when missing.
[[ -d website/report-api/node_modules ]] || npm --prefix website/report-api ci
run_step       "Report receiver tests" npm --prefix website/report-api test

# Switch back to Electron ABI so subsequent e2e runs + dev sessions work.
# Cheap (~2 s) when already aligned.
run_step "Native module ABI → Electron (post-vitest restore)" bash -c 'npx @electron/rebuild -f --version "$ELECTRON_VERSION" 2>&1 | tail -3'

if [[ -z "${CI_FAST:-}" ]]; then
  run_step "Build workspaces" npm run build
  run_step "Build renderer (Vite)" bash -c 'cd packages/app && npx vite build'
  run_step "Bundle-size guard" npm run check:bundle-size
else
  skip "Build workspaces (CI_FAST)"
  skip "Build renderer (Vite) (CI_FAST)"
  skip "Bundle-size guard (CI_FAST)"
fi

ci_summary "ci"
exit "$CI_FAIL_COUNT"
