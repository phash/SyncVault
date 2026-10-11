#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# SyncVault — local CI shared helpers
# ---------------------------------------------------------------------------
# Sourced by scripts/ci/*.sh. Provides:
#   - colour output helpers (section, pass, fail, warn, info, skip)
#   - run_step: wraps a command, prints pass/fail with elapsed time, tracks
#               failure count in CI_FAIL_COUNT so the outer script can exit
#               with a non-zero status at the end.
#   - ci_summary: prints a final pass/fail banner and returns the overall
#                 exit code.
#
# Not executable on its own — intended to be `source`d.
# ---------------------------------------------------------------------------

set -uo pipefail

# Colours (disabled if stdout is not a TTY or NO_COLOR is set).
if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
  _CI_RED=$'\033[31m'
  _CI_GREEN=$'\033[32m'
  _CI_YELLOW=$'\033[33m'
  _CI_BLUE=$'\033[34m'
  _CI_CYAN=$'\033[36m'
  _CI_BOLD=$'\033[1m'
  _CI_RESET=$'\033[0m'
else
  _CI_RED=''
  _CI_GREEN=''
  _CI_YELLOW=''
  _CI_BLUE=''
  _CI_CYAN=''
  _CI_BOLD=''
  _CI_RESET=''
fi

# Failure counter for this script invocation. Each run_step increments it on
# failure; each caller reads it at the end via ci_summary.
CI_FAIL_COUNT=${CI_FAIL_COUNT:-0}
CI_STEP_RESULTS=()

section() {
  printf '\n%s%s==> %s%s\n' "$_CI_BOLD" "$_CI_CYAN" "$*" "$_CI_RESET"
}

info() {
  printf '%s  ℹ %s%s\n' "$_CI_BLUE" "$*" "$_CI_RESET"
}

pass() {
  printf '%s  ✓ %s%s\n' "$_CI_GREEN" "$*" "$_CI_RESET"
}

fail() {
  printf '%s  ✗ %s%s\n' "$_CI_RED" "$*" "$_CI_RESET" >&2
}

warn() {
  printf '%s  ⚠ %s%s\n' "$_CI_YELLOW" "$*" "$_CI_RESET" >&2
}

skip() {
  printf '%s  ○ %s (skipped)%s\n' "$_CI_YELLOW" "$*" "$_CI_RESET"
}

# run_step <label> -- <command ...>
#
# Runs the command, measures elapsed time, prints a pass/fail line, and
# records the result for ci_summary. Failures increment CI_FAIL_COUNT but
# do NOT abort the script — callers run all steps, report everything, then
# exit with the final status. Use run_step_fatal if a step must abort.
run_step() {
  local label="$1"
  shift
  if [[ "${1:-}" == "--" ]]; then
    shift
  fi

  section "$label"
  local start end elapsed status
  start=$(date +%s)
  if "$@"; then
    status=0
  else
    status=$?
  fi
  end=$(date +%s)
  elapsed=$((end - start))

  if [[ $status -eq 0 ]]; then
    pass "$label (${elapsed}s)"
    CI_STEP_RESULTS+=("PASS|$label|${elapsed}s")
  else
    fail "$label FAILED (${elapsed}s, exit $status)"
    CI_STEP_RESULTS+=("FAIL|$label|${elapsed}s")
    CI_FAIL_COUNT=$((CI_FAIL_COUNT + 1))
  fi
  return 0
}

# run_step_fatal <label> -- <command ...>
#
# Like run_step but aborts the script immediately on failure. Use for
# prerequisites where later steps cannot meaningfully run.
run_step_fatal() {
  local label="$1"
  shift
  if [[ "${1:-}" == "--" ]]; then
    shift
  fi

  section "$label"
  local start end elapsed status=0
  start=$(date +%s)
  # NOT `if ! "$@"; then status=$?`: inside that branch `$?` is the status of
  # the negation (0), so a failed typecheck or build exited this job with 0
  # and `all.sh` reported the gate green.
  "$@" || status=$?
  if ((status != 0)); then
    end=$(date +%s)
    elapsed=$((end - start))
    fail "$label FAILED (${elapsed}s, exit $status) — aborting"
    CI_STEP_RESULTS+=("FAIL|$label|${elapsed}s")
    CI_FAIL_COUNT=$((CI_FAIL_COUNT + 1))
    ci_summary "$(basename "$0" .sh)"
    exit "$status"
  fi
  end=$(date +%s)
  elapsed=$((end - start))
  pass "$label (${elapsed}s)"
  CI_STEP_RESULTS+=("PASS|$label|${elapsed}s")
}

# run_step_optional <label> -- <command ...>
#
# Like run_step, but failure is recorded as "SKIP" and does NOT count toward
# CI_FAIL_COUNT. Use for tools that may not be installed locally (semgrep).
run_step_optional() {
  local label="$1"
  shift
  if [[ "${1:-}" == "--" ]]; then
    shift
  fi

  section "$label"
  local start end elapsed status
  start=$(date +%s)
  if "$@"; then
    status=0
  else
    status=$?
  fi
  end=$(date +%s)
  elapsed=$((end - start))

  if [[ $status -eq 0 ]]; then
    pass "$label (${elapsed}s)"
    CI_STEP_RESULTS+=("PASS|$label|${elapsed}s")
  else
    warn "$label failed (${elapsed}s, exit $status) — non-blocking"
    CI_STEP_RESULTS+=("WARN|$label|${elapsed}s")
  fi
  return 0
}

ci_summary() {
  local job_name="${1:-ci}"
  printf '\n%s%s── Summary: %s ──%s\n' "$_CI_BOLD" "$_CI_CYAN" "$job_name" "$_CI_RESET"
  if [[ ${#CI_STEP_RESULTS[@]} -eq 0 ]]; then
    info "No steps recorded"
    return 0
  fi

  local result label elapsed
  for entry in "${CI_STEP_RESULTS[@]}"; do
    result="${entry%%|*}"
    local rest="${entry#*|}"
    label="${rest%|*}"
    elapsed="${rest##*|}"
    case "$result" in
      PASS) printf '  %s✓%s %-60s %s\n' "$_CI_GREEN" "$_CI_RESET" "$label" "$elapsed" ;;
      FAIL) printf '  %s✗%s %-60s %s\n' "$_CI_RED"   "$_CI_RESET" "$label" "$elapsed" ;;
      WARN) printf '  %s⚠%s %-60s %s\n' "$_CI_YELLOW" "$_CI_RESET" "$label" "$elapsed" ;;
      *)    printf '    %-60s %s\n' "$label" "$elapsed" ;;
    esac
  done

  printf '\n'
  if [[ $CI_FAIL_COUNT -eq 0 ]]; then
    printf '%s%s✓ %s: all checks passed%s\n\n' "$_CI_BOLD" "$_CI_GREEN" "$job_name" "$_CI_RESET"
  else
    printf '%s%s✗ %s: %d step(s) failed%s\n\n' "$_CI_BOLD" "$_CI_RED" "$job_name" "$CI_FAIL_COUNT" "$_CI_RESET"
  fi
}

# Convenience: require a binary on PATH or exit with a clear message.
require_bin() {
  local bin="$1"
  if ! command -v "$bin" >/dev/null 2>&1; then
    fail "required binary '$bin' not found on PATH"
    exit 127
  fi
}

# Change to the repo root (directory containing package.json with name syncvault).
cd_repo_root() {
  local dir
  dir="$(cd "$(dirname "${BASH_SOURCE[1]}")/../.." && pwd)"
  cd "$dir" || {
    fail "cannot cd to repo root at $dir"
    exit 1
  }
}
