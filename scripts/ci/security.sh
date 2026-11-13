#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# SyncVault — local security scanners (mirrors .github/workflows/security.yml)
# ---------------------------------------------------------------------------
# Three layers, matching the remote Security workflow:
#   1. npm audit via check-npm-audit.mjs: BLOCKING on HIGH/CRITICAL in the
#      full tree (minus a documented dev-only allowlist) and on MODERATE+ in
#      the shipped tree (--omit=dev) — see that script
#   2. Semgrep auto ruleset            (optional — skipped if not installed)
#   3. eslint-plugin-security          (runs via `npx eslint .`, non-blocking)
#
# Usage:
#   bash scripts/ci/security.sh
#   SECURITY_STRICT=1 bash scripts/ci/security.sh   # make ESLint+Semgrep blocking
#
# Installing the optional tools:
#   Semgrep: pip install semgrep   (or)   docker pull returntocorp/semgrep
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

# ─────────────────────────────────────────────────────────────────────────
# 1. npm audit — blocking on HIGH/CRITICAL
# ─────────────────────────────────────────────────────────────────────────
# Full dev+prod audit, blocking on HIGH/CRITICAL, minus an explicit, justified
# allowlist of dev-only / upstream-unfixable advisories; plus the shipped tree
# (--omit=dev), blocking from MODERATE up. See scripts/ci/check-npm-audit.mjs.
run_step "npm audit (HIGH+ all, MODERATE+ shipped)" node scripts/ci/check-npm-audit.mjs

# ─────────────────────────────────────────────────────────────────────────
# 2. Semgrep — optional, non-blocking unless SECURITY_STRICT=1
# ─────────────────────────────────────────────────────────────────────────
if command -v semgrep >/dev/null 2>&1; then
  if [[ -n "${SECURITY_STRICT:-}" ]]; then
    run_step "Semgrep (auto ruleset)" semgrep scan --config=auto --error --quiet
  else
    run_step_optional "Semgrep (auto ruleset)" semgrep scan --config=auto --quiet
  fi
else
  skip "Semgrep (auto ruleset) — not installed (pip install semgrep)"
  CI_STEP_RESULTS+=("WARN|Semgrep (auto ruleset)|skipped")
fi

# ─────────────────────────────────────────────────────────────────────────
# 3. ESLint security plugin — non-blocking by default
# ─────────────────────────────────────────────────────────────────────────
if [[ -n "${SECURITY_STRICT:-}" ]]; then
  run_step "ESLint security" npx eslint .
else
  run_step_optional "ESLint security" npx eslint .
fi

ci_summary "security"
exit "$CI_FAIL_COUNT"
