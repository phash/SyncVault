#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# SyncVault — local E2E (mirrors .github/workflows/e2e.yml)
# ---------------------------------------------------------------------------
# Runs the Playwright Electron end-to-end suite against a freshly built
# renderer. Assumes the Linux workstation has a real X display (you do —
# you're reading this on it), so no xvfb wrapping is required. If you
# ever need to run headless on a server, set USE_XVFB=1 and install
# xorg-server-xvfb first.
#
# Usage:
#   bash scripts/ci/e2e.sh                 # full 53-test suite
#   E2E_SPEC='06-real-sync*' bash scripts/ci/e2e.sh   # filter
#   USE_XVFB=1 bash scripts/ci/e2e.sh      # wrap in xvfb-run
#   CI_SKIP_BUILD=1 bash scripts/ci/e2e.sh # skip the build phase
# ---------------------------------------------------------------------------

set -uo pipefail

# shellcheck source=./lib.sh
source "$(dirname "$0")/lib.sh"
cd_repo_root

require_bin npm
require_bin node

section "Environment"
# Installed Electron version drives the @electron/rebuild call below — no
# hard-coded version (mirrors packages/app/scripts/copy-workspace-deps.mjs).
export ELECTRON_VERSION="$(node -p "require('electron/package.json').version")"
info "node $(node --version)"
info "npm $(npm --version)"
info "electron $ELECTRON_VERSION"
if [[ -n "${DISPLAY:-}" ]]; then
  info "DISPLAY=$DISPLAY"
else
  warn "DISPLAY is not set — Electron may fail to launch. Set USE_XVFB=1 or start an X session."
fi

if [[ -z "${CI_SKIP_BUILD:-}" ]]; then
  # clean first: copy-workspace-deps refuses a dist with files whose source
  # is gone (review 2026-11-12 #208).
  run_step_fatal "Build workspaces" bash -c 'npm run clean --workspaces --if-present && npm run build --workspaces --if-present'
  run_step_fatal "Build renderer (Vite)" bash -c 'cd packages/app && npx vite build'
else
  skip "Build workspaces (CI_SKIP_BUILD)"
  skip "Build renderer (Vite) (CI_SKIP_BUILD)"
fi

# ── Native module ABI rebuild (v0.2.3) ──────────────────────────────────
#
# Electron bundles its own Node, whose ABI differs from the host Node's
# (as of 2026-06: Electron 42.x = ABI 146 vs host Node 26.x = ABI 147). A
# plain `npm install` compiles better-sqlite3 / keytar / ssh2 against
# the host ABI and Electron can't load them — users see the "Der
# eingebettete Service konnte nicht gestartet werden" error dialog.
#
# The fix is to run `@electron/rebuild` before the e2e suite so the
# native modules match Electron's ABI. We do it unconditionally — it's
# fast (~2 s) when the modules are already correct, and saves a lot of
# confusion when the host Node version drifts.
#
# IMPORTANT: this leaves the native modules compiled for Electron's ABI.
# Running `npm test` (vitest) after e2e will fail to open SQLite. Either
# re-run vitest BEFORE e2e (which `all.sh` does), or restore the Node
# ABI afterwards with `npm rebuild better-sqlite3 keytar ssh2`.
run_step "Electron ABI rebuild — root node_modules" bash -c 'npx @electron/rebuild -f --version "$ELECTRON_VERSION"'

# ── CI-M2: rebuild packages/app physical native copies (v0.3.0) ─────────
#
# `@electron/rebuild` only walks the dependency graph from the project
# root package.json, so it rebuilds root/node_modules/{better-sqlite3,
# keytar,cpu-features,...} but NOT the PHYSICAL COPIES under
# packages/app/node_modules/* created by `copy-workspace-deps.mjs`
# during `predist`. When vitest's pre-step (`npm rebuild better-sqlite3
# keytar`) drops the physical copies down to host Node ABI as a side
# effect, the subsequent `@electron/rebuild` above doesn't restore them
# — Electron then loads the app-local copy (which is closer in module
# resolution than root), hits the ABI mismatch, and the embedded
# service dies before it can run the sync engine. First-party symptom
# in tests: sync jobs silently fail because better-sqlite3 can't open
# the DB.
#
# Fix: unconditionally re-run `copy-workspace-deps.mjs` which wipes +
# re-copies the physical tree and re-invokes node-gyp against Electron
# headers. This both re-creates the physical copies (if missing) and
# rehealthens the ABI (if stale). Cheap (~2 s) when up to date because
# the sentinel short-circuits.
run_step "Electron ABI rebuild — app-local physical copies (CI-M2)" bash -c 'node packages/app/scripts/copy-workspace-deps.mjs'

# Decide how to invoke Playwright.
#
# CI-L1 (v0.2.2): previously the command was passed through `bash -c` with
# `"${e2e_cmd[*]}"` which flattened the array to a space-joined string and
# broke multi-word arguments like `E2E_SPEC='foo bar'`. Now we pushd/popd
# and invoke the array directly so quoting is preserved.
declare -a e2e_cmd
if [[ -n "${USE_XVFB:-}" ]]; then
  if ! command -v xvfb-run >/dev/null 2>&1; then
    fail "USE_XVFB=1 but xvfb-run is not installed"
    fail "  install with: sudo pacman -S xorg-server-xvfb"
    exit 127
  fi
  e2e_cmd=(xvfb-run --auto-servernum npm run e2e)
else
  e2e_cmd=(npm run e2e)
fi

if [[ -n "${E2E_SPEC:-}" ]]; then
  info "Filtering specs: $E2E_SPEC"
  e2e_cmd+=(-- --grep "$E2E_SPEC")
fi

# Helper that pushd's into packages/app, runs the array, and popd's back.
# Allows `run_step` to wrap the whole thing in its timing/status reporting
# without losing signal forwarding or array quoting.
run_playwright_e2e() {
  pushd packages/app >/dev/null || return 1
  "${e2e_cmd[@]}"
  local status=$?
  popd >/dev/null || return "$status"
  return "$status"
}

run_step "Playwright e2e" run_playwright_e2e

ci_summary "e2e"
exit "$CI_FAIL_COUNT"
