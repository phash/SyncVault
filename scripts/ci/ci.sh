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
