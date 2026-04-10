#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# SyncVault — local CI full suite (mirrors all GitHub workflows)
# ---------------------------------------------------------------------------
# Runs ci.sh → security.sh → e2e.sh sequentially and prints one combined
# summary. Each inner script is self-contained; this wrapper just chains
# them so you can type `npm run ci:local` and walk away.
#
# Usage:
#   bash scripts/ci/all.sh
#   CI_FAST=1 bash scripts/ci/all.sh         # skip build + e2e (fastest dev loop)
#   CI_SKIP_E2E=1 bash scripts/ci/all.sh     # run ci + security, skip e2e
#   CI_SKIP_SECURITY=1 bash scripts/ci/all.sh
# ---------------------------------------------------------------------------

set -uo pipefail

# shellcheck source=./lib.sh
source "$(dirname "$0")/lib.sh"
cd_repo_root

JOB_RESULTS=()

run_job() {
  local name="$1"
  local script="$2"
  section "JOB: $name"
  local start end elapsed
  start=$(date +%s)
  if bash "$script"; then
    end=$(date +%s)
    elapsed=$((end - start))
    JOB_RESULTS+=("PASS|$name|${elapsed}s")
    return 0
  else
    local status=$?
    end=$(date +%s)
    elapsed=$((end - start))
    JOB_RESULTS+=("FAIL|$name|${elapsed}s")
    return "$status"
  fi
}

overall_status=0

run_job "ci" "scripts/ci/ci.sh" || overall_status=$?

if [[ -z "${CI_SKIP_SECURITY:-}" ]]; then
  run_job "security" "scripts/ci/security.sh" || overall_status=$?
else
  skip "security job (CI_SKIP_SECURITY)"
  JOB_RESULTS+=("SKIP|security|-")
fi

if [[ -z "${CI_SKIP_E2E:-}" && -z "${CI_FAST:-}" ]]; then
  # e2e re-builds the renderer itself, but ci.sh already did that. Let e2e
  # skip the rebuild to save ~20s.
  CI_SKIP_BUILD=1 run_job "e2e" "scripts/ci/e2e.sh" || overall_status=$?
else
  skip "e2e job (CI_SKIP_E2E or CI_FAST)"
  JOB_RESULTS+=("SKIP|e2e|-")
fi

printf '\n%s%s════════════ Local CI — final summary ════════════%s\n' "$_CI_BOLD" "$_CI_CYAN" "$_CI_RESET"
for entry in "${JOB_RESULTS[@]}"; do
  result="${entry%%|*}"
  rest="${entry#*|}"
  name="${rest%|*}"
  elapsed="${rest##*|}"
  case "$result" in
    PASS) printf '  %s✓%s %-40s %s\n' "$_CI_GREEN"  "$_CI_RESET" "$name" "$elapsed" ;;
    FAIL) printf '  %s✗%s %-40s %s\n' "$_CI_RED"    "$_CI_RESET" "$name" "$elapsed" ;;
    SKIP) printf '  %s○%s %-40s %s\n' "$_CI_YELLOW" "$_CI_RESET" "$name" "$elapsed" ;;
  esac
done
printf '\n'

if [[ $overall_status -eq 0 ]]; then
  printf '%s%s✓ Local CI: all jobs green%s\n\n' "$_CI_BOLD" "$_CI_GREEN" "$_CI_RESET"
else
  printf '%s%s✗ Local CI: at least one job failed%s\n\n' "$_CI_BOLD" "$_CI_RED" "$_CI_RESET"
fi

exit "$overall_status"
