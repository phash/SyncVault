# Local CI

Scripts in this directory mirror the GitHub Actions workflows so we can run
the exact same checks on a developer workstation — no network round-trip,
no opaque runners, no waiting for a green checkmark on github.com.

The GitHub workflows under `.github/workflows/` are currently **disabled**
(see `gh workflow list --all`). This local pipeline is the authoritative
pre-merge gate.

## Files

| File          | Mirrors                    | What it does                                                                                        |
| ------------- | -------------------------- | --------------------------------------------------------------------------------------------------- |
| `lib.sh`      | —                          | Shared helpers: colour output, `run_step`, `run_step_fatal`, `run_step_optional`, `ci_summary`      |
| `ci.sh`       | `.github/workflows/ci.yml` | typecheck → lint → vitest → build → Vite renderer build → bundle-size guard                         |
| `security.sh` | `security.yml`             | `check-npm-audit.mjs`: HIGH+ in all deps, MODERATE+ in shipped deps (blocking) + Semgrep (optional) |
| `e2e.sh`      | `e2e.yml`                  | Build workspaces → Vite → Playwright Electron e2e (53 tests)                                        |
| `all.sh`      | all three                  | Runs ci → security → e2e sequentially with a final aggregated summary                               |

## Quick reference

```bash
npm run ci:local           # full suite: ci + security + e2e (~5 min)
npm run ci:local:fast      # ci + security only, skip e2e + heavy build (~1 min)
npm run ci:local:ci        # just the ci.sh job (typecheck + lint + test + build)
npm run ci:local:security  # just security checks
npm run ci:local:e2e       # just Playwright e2e (assumes build is fresh)
```

Environment overrides:

| Variable             | Effect                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------- |
| `CI_FAST=1`          | Skip build + e2e steps. Useful inner loop while iterating on lint / types / unit tests.                         |
| `CI_SKIP_E2E=1`      | Run ci + security only. Same as passing `ci:local:fast` but keeps the build + bundle-size step.                 |
| `CI_SKIP_SECURITY=1` | Run ci + e2e only. Useful if `npm audit` registry lookups are slow.                                             |
| `CI_SKIP_BUILD=1`    | (e2e.sh only) skip the workspace build. Use when `ci.sh` already ran and the build is fresh.                    |
| `USE_XVFB=1`         | (e2e.sh only) wrap Playwright in `xvfb-run`. Required on headless hosts. Install: `pacman -S xorg-server-xvfb`. |
| `SECURITY_STRICT=1`  | (security.sh) make Semgrep blocking instead of a warning.                                                       |
| `NO_COLOR=1`         | Disable ANSI colours.                                                                                           |

## Optional tools

- **Semgrep** — not installed by default. Install with `pip install semgrep`
  to get layer 2 of the security job. Without it the step is reported as
  skipped but the overall security job still passes.
- **xvfb-run** — only needed if you're on a headless host without an X
  display. Local dev workstations running a normal desktop don't need it.

## Why not just keep using GitHub Actions?

GitHub CI had been silently failing on master for weeks because of a
pre-existing libsecret issue that predated any of the Phase 3 work, and the
failures were masked by dependabot's own green checkmarks. Moving the gate
local means:

1. You see failures **immediately**, in your terminal, with full output.
2. No surprise when you push — either it passed on your machine or you
   already know it's broken.
3. No dependency on GitHub's Ubuntu runner shape (we package native modules
   for Electron's ABI; the remote `ubuntu-latest` runner had a different
   ABI than our local Node + Electron combo, which caused part of the
   recurring pain).
4. The CI scripts double as the release runbook — `npm run ci:local` before
   a release is the same as what CI would do.

When we're ready to re-enable GitHub workflows (for PRs from external
contributors, for example), run:

```bash
gh workflow enable CI
gh workflow enable 'E2E Tests'
gh workflow enable Security
gh workflow enable Release
```
