# Disabled GitHub Actions workflows

**These workflow files are intentionally NOT in `.github/workflows/`.**
GitHub Actions only auto-discovers workflows inside `.github/workflows/`,
so moving them into this sibling directory disables them completely —
more robustly than `gh workflow disable` (which is invisible in the repo
and can be flipped back with a single CLI call).

## Why disabled

These four workflows — `ci.yml`, `e2e.yml`, `security.yml`, `release.yml` —
had been silently red on master for weeks before v0.2.1 because of a
libsecret / Electron ABI drift on the `ubuntu-latest` runner. The failures
were masked by Dependabot's own smaller workflow reporting green. During
the v0.2.1 release closeout we moved the pre-merge / pre-release gate
local and disabled the remote workflows.

The authoritative CI gate is now `npm run ci:local`, implemented by
`scripts/ci/*.sh`. It mirrors the exact same checks the YAML files
describe (typecheck, lint, vitest, build, bundle-size, npm audit, Semgrep,
eslint-security, Playwright e2e), but runs on the developer workstation
instead of the remote runner.

See [`CLAUDE.md` § CI — local-first](../../CLAUDE.md) for the full
hard-rule writeup.

## How to re-enable (do not do this without asking)

```bash
git mv .github/workflows-disabled/ci.yml        .github/workflows/ci.yml
git mv .github/workflows-disabled/e2e.yml       .github/workflows/e2e.yml
git mv .github/workflows-disabled/security.yml  .github/workflows/security.yml
git mv .github/workflows-disabled/release.yml   .github/workflows/release.yml
```

Then also:

- Delete the CLAUDE.md "CI — local-first (HARD RULE)" section
- Delete or update the `feedback_ci_local_first.md` memory file
- Update `scripts/ci/README.md` to note remote CI is back
- Decide whether to keep `scripts/ci/*.sh` as a secondary local gate
  or remove them entirely

Before hitting `git push`, triple-check that the original libsecret
drift has been resolved — otherwise master will go red again immediately.

## Previous CI-M1 finding

The v0.2.1 closing-of-session audit (code-reviewer agent) flagged that
while the workflows were marked `disabled_manually` via `gh workflow
disable`, their YAML files still had live `on: push` / `on: pull_request`
triggers. A `git push --tags` of v0.2.2 could have unexpectedly triggered
`release.yml` if the soft-disable flipped. Moving the files out of
`.github/workflows/` closes that gap — no YAML file in this directory
is ever discovered by GitHub Actions, regardless of enablement state.
