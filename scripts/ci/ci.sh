#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# SyncVault — local CI (mirrors .github/workflows/ci.yml)
# ---------------------------------------------------------------------------
# Runs the same checks the remote CI job does, in the same order:
#   1. Typecheck (tsc -b)
#   2. Lint (eslint)
#   3. Unit tests (vitest, 1922 tests across 121 spec files)
#   4. Build (workspace build)
#   5. Vite renderer build
#   6. Bundle-size guard (scripts/check-bundle-size.mjs)
#
# Unlike remote CI we DO NOT run `npm ci` — the local working tree uses
# the already-installed node_modules. If you suspect drift, run
# `npm install --legacy-peer-deps` first.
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
info "node $(node --version)"
info "npm $(npm --version)"
info "pwd $(pwd)"

run_step_fatal "Typecheck (tsc -b)" npm run typecheck
run_step       "Lint (eslint)"      npm run lint

# ── Native module ABI restore (v0.2.3) ──────────────────────────────────
#
# vitest runs under the host Node (ABI 141 on Node 25, 143 on Node 24)
# but e2e.sh runs `@electron/rebuild` which compiles the native modules
# for Electron's own Node (ABI 143 for Electron 40.8.5). If the host
# Node != Electron Node, the post-e2e state leaves vitest unable to
# open better-sqlite3.
#
# `npm rebuild` recompiles the bindings for the host Node. It's a no-op
# when already aligned (~500 ms) and a full rebuild otherwise (~10-30 s).
# Always run it before vitest so the CI loop is self-healing regardless
# of what ran before.
run_step "Native module ABI restore (npm rebuild)" bash -c 'npm rebuild better-sqlite3 keytar 2>&1 | tail -5'

run_step       "Unit tests (vitest)" npm test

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
