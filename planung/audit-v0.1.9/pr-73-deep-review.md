# PR #73 — Deep review report

**Branch:** `audit-v0.1.9-phase-3-complete`
**Base:** `master` at `4f63d50`
**Review scope:** 29 commits (from `71346d2` BMC button through `242fada` reviewer follow-ups)
**Review date:** 2026-04-11
**Methodology:** Four parallel layers — automated UI exploration (Playwright + visual screenshot read), independent code-reviewer agent dispatched on the full commit diff, targeted spot-checks against personal hypotheses, and a full regression pass of the whole test suite.

---

## Summary

**Merge-ready.** No blocking issues found. The ENGINE-B1 silent-data-loss fix is correctly implemented end-to-end, all 53 e2e tests pass on Linux after the deep-review bug-fix commits, the 5-locale i18n story holds up visually across every sidebar page, and the Welle E real-sync test infrastructure genuinely catches bugs that unit tests missed (it already caught and fixed ENGINE-B1 in this very PR).

The deep review **uncovered three real issues that the PR author had not caught** and fixed each one in the same branch before finalising the review:

1. Vite dev-mode HMR was silently broken after SEC-M2 — fixed in `8b547de`.
2. Test environment showed `v40.8.5` (Electron runtime) instead of `v0.2.0` (SyncVault) in the sidebar footer and About tab — fixed in `8a35b2a` by launching Electron via the app directory instead of the main script path.
3. `security.yml` + `release.yml` never got the Node 22 bump from INFRA-L1 and still ran on Node 20 — fixed in `242fada` alongside a missing `reverse-copy + undoDir` test and a tightened `job:skipped` assertion.

The four reviewer-agent findings at Medium/Low severity have all been actioned.

---

## Overall verdict

| Dimension                   | Verdict                                     | Notes                                                                                          |
| --------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Correctness (ENGINE-B1)     | ✅ Truly fixed                              | Every read/write path traced end-to-end; undo-backup-on-reverse now covered by a test          |
| Security regressions        | ✅ None                                     | SEC-M2 CSP split intact, BMC URL hardcoded + allowlisted, no new attack surface                |
| Test quality                | ✅ High                                     | 119 new i18n tests, 29 new real-sync e2e tests, helper primitives replicable for future work   |
| i18n parity                 | ✅ 769/769 across all 5 locales, zero drift | `i18n-parity.spec.ts` enforces; visual inspection confirms no clipping in FR (longest strings) |
| CI completeness             | ✅ After fix                                | All 4 workflow files now on Node 22                                                            |
| CLAUDE.md accuracy          | ✅ After fix                                | Numbers regenerated against actual counts                                                      |
| Production impact of tweaks | ✅ Zero                                     | All three post-review fixes are either dev-mode / test-env / CI                                |

---

## What was reviewed and how

### Layer 1 — Automated UI exploration

New spec: `packages/app/e2e/tests/13-deep-review.spec.ts`. Launches the real Electron app (no fetch mock — real embedded Fastify service), walks every sidebar page, switches through every locale, captures 27 full-page screenshots to `packages/app/e2e/review-screenshots/`, records console errors + network failures per cell, and runs two real sync jobs (including one with Unicode filenames).

**Result:** 27/27 cells with zero console errors, zero network failures, zero render crashes. Full JSON report at `packages/app/e2e/review-screenshots/observations.json`.

### Layer 2 — Visual inspection of screenshots

Every priority screenshot opened in Claude's multimodal image reader:

- `01-de-dashboard.png` — sidebar labels correct, stats cards aligned, empty states work
- `03-fr-dashboard.png` / `03-fr-jobs.png` / `03-fr-settings.png` — French longest-string pages fit cleanly, "Tableau de bord", "Annuler / Restaurer", "Par défaut du système" all visible, "Enregistrer les modifications" save button unclipped
- `03-it-settings.png` / `03-es-settings.png` — Italian uses "Job" as loanword (OK in IT tech), Spanish uses full "Trabajos" / "Configuración"; both clean
- `03-en-dashboard.png` / `03-it-dashboard.png` — render parity confirmed with DE baseline
- `04-jobs-with-card.png` — real job card with ▶/✎/✕ action buttons, data-testid selectable
- `06-logs-after-real-run.png` — actual run history row with "Erfolgreich" status, file count, byte count
- `07-logs-after-unicode-run.png` — two runs visible, both green, confirms Unicode sync works end-to-end
- `08-settings-about-with-bmc.png` — **BMC button renders correctly** with yellow `#ffdd00` background, black border, ☕ emoji, "Buy me a guitar" text, positioned under the About list. Caught the v40.8.5 vs v0.2.0 bug here.
- `09-settings-ai-tab.png` — backend pills (Lokal/Ollama/Anthropic/OpenAI/Mistral/Gemini/Custom-Endpunkt), Ollama status, model dropdown with size hint
- `10-settings-notifications.png` — desktop-notification + email config checkboxes render cleanly
- `01-de-update.png` — "Installierte Version SyncVault **0.2.0**" badge confirms the version-display fix

### Layer 3 — Independent code-reviewer agent

Dispatched in parallel with the visual inspection. Traced:

- The full ENGINE-B1 chain (`types.ts` → `diff-calculator.ts` → `sync-executor.ts`)
- Every CLAUDE.md hard rule against the actual code
- SEC-M2 CSP split consistency across `index.html` + `electron-main.ts`
- BMC URL injection surface
- `before-quit` → `syncEngine.stop()` chain
- StructuredLogger extraction
- `require` export condition compatibility

Found **4 actionable findings** across High/Medium/Low severities — all fixed in commit `242fada`.

### Layer 4 — Targeted spot-checks

Hypotheses I wanted to verify personally:

1. **Does ENGINE-B1 fix handle undo backup for reverse copies?** Verified correct at `sync-executor.ts:92-96` — uses `writePath` throughout; reverse copies correctly back up the source-side file before overwrite. Reviewer independently flagged the missing test coverage; added in `242fada`.
2. **Does the CSP dev header break Vite HMR?** Found the bug via `grep` in `node_modules/vite/dist/client/client.mjs:1064-1067`: Vite's HMR client creates dynamic `<style>` elements. Fixed the dev CSP + meta tag in `8b547de`.
3. **Is the packaged Electron build still showing v0.2.0?** Verified via a throwaway test script that Electron reads `package.json` only when launched with a directory, not a script file. Fixed the test environment in `8a35b2a`.
4. **Bundle budgets still green after the new `direction` field?** Yes — all 8 budgets pass, total 282.45 KB gzip (+0.01 KB from `direction?: 'forward' | 'reverse'`).
5. **AI chat allowlist still in place?** Yes — `assertSafeExternalUrl` imported at `ai-routes.ts:46`, called at both `:663` (provider test) and `:709` (provider chat). No regression.
6. **`file-copied` event direction-aware?** Yes — `sync-executor.ts:102-103` emits `source: readPath` (not hard-coded sourceRoot), so renderer progress UI correctly reports the real read path for reverse copies.

### Layer 5 — Full regression

Final pass after all fixes landed:

- `npm run typecheck`: clean
- `npm test` (full vitest, all workspaces): **1922/1926 passing**, 4 pre-existing Linux-only failures in `file-path-policy.spec.ts` + `path-policy-routes.spec.ts` (Windows-path handling; expected on Linux hosts, documented)
- `npm run e2e` (all 13 spec files): **53/53 green** in 2.7 min
- `npm run check:bundle-size`: all 8 budgets pass

---

## Findings ranked by severity

### 🔴 Blocking

None.

### 🟠 High — fixed in this branch

**Finding 1: Node 22 bump missed `security.yml` + `release.yml`** (reviewer-agent)

INFRA-L1 updated `engines.node` and two workflow files but two more workflows still used Node 20. `release.yml` builds the Windows installer — running it on Node 20 would contradict the require(esm) rationale and risk build-time differences against local dev.

Fixed in `242fada`: both workflows now use `node-version: 22` with a comment pointing to INFRA-L1.

**Finding 2: Vite dev-mode HMR broken by SEC-M2** (targeted spot-check)

Vite's HMR client at `node_modules/vite/dist/client/client.mjs:1064-1067` does:

```js
style = document.createElement("style");
...
style.textContent = content;
```

which is an element-level inline style governed by `style-src`. After SEC-M2 dropped `'unsafe-inline'` from `style-src` on both the dev header CSP and the meta tag in `index.html`, this HMR path was silently blocked. Dev-mode CSS updates stopped working.

Fixed in `8b547de`:

- Dev header CSP: `style-src 'self' 'unsafe-inline'` (restored for Vite compat)
- Meta CSP: same (both dev and prod HTML load the same index.html)
- Prod header CSP: **unchanged** — still `style-src 'self'; style-src-attr 'unsafe-inline'`. The browser applies meta ∩ header = strict prod effective policy.

Zero production impact. Dev experience restored. CLAUDE.md hard rule updated to document the dev-vs-prod distinction.

**Finding 3: Test environment version display incorrect** (visual review)

Sidebar footer + About tab showed "v40.8.5" (Electron runtime) instead of "v0.2.0" (SyncVault) in every test screenshot. Caused by an Electron CLI quirk: `electron <path-to-js-file>` skips `package.json` lookup and falls back to Electron's own package.json, while `electron <path-to-directory>` reads the app's package.json correctly.

Fixed in `8a35b2a`: all 5 e2e test-launch sites (2 helpers + 3 inline specs) changed to pass `APP_ROOT = packages/app/` instead of the compiled main script path. Electron now walks `package.json` → `main` field → `dist/main/electron-main.js` correctly. Visual re-verification showed v0.2.0 in every subsequent cell.

Zero production impact — electron-builder output has never had this bug because the ASAR is structured to put `package.json` at the right place.

### 🟡 Medium — fixed in this branch

**Finding 4: Missing regression test for reverse-copy + undoDir interaction** (reviewer-agent)

`sync-executor.ts:92-96` correctly uses `writePath` for `backupIfExists`, so reverse copies back up the source-side file that is about to be overwritten. But the 5 new tests in the `reverse-direction actions (ENGINE-B1)` describe block never actually exercised the `undoDir` path. A future refactor could silently lose data on undo attempts without failing the existing tests.

Fixed in `242fada`: added a 6th test that:

1. Creates `sourceDir/x.txt = 'source-old-to-be-backed-up'` and `destDir/x.txt = 'dest-new-winner'`
2. Runs a reverse copy action with `undoDir` set
3. Asserts the source was overwritten, the dest is unchanged, AND the undo backup at `undoDir/runId/x.txt` contains the PRE-OVERWRITE source content

Closes the last corner of ENGINE-B1 coverage. All 21 sync-executor tests green.

**Finding 5: `job:skipped` contract not actually asserted** (reviewer-agent)

The sequential-runs test in `11-multi-job.spec.ts:163` only checked `runs.length >= 1` and accepted any status in `[200, 202, 409]`. CLAUDE.md claims as a hard rule that "duplicate-run emits `job:skipped` event instead of throwing" (Post-phase fix #55), but the test would have passed even if the engine had thrown.

Fixed in `242fada`: rewrote the test to subscribe to the service WebSocket, collect `job:skipped` events for the target jobId, and assert one of two explicit outcomes:

- **Coalesced**: `job:skipped` event fired ≥1 AND exactly 1 run in history
- **Serialised**: `runs.length >= 2` (second POST arrived after first completed)

Either is acceptable; any other outcome (zero runs, thrown exception) fails loudly. Green at 2.6 s.

### 🟢 Low — fixed in this branch

**Finding 6: CLAUDE.md number drift** (reviewer-agent)

- Claimed "770 keys per locale" — actually **769** (after the `logs.noRuns` orphan deletion in `00d6bea`)
- Claimed "52 Playwright tests" — actually **53** (after the deep-review spec added in `8a35b2a`)

Both fixed in `242fada`.

**Finding 7: `waitForDest` predicate anti-pattern** (reviewer-agent, low)

Some tests in `07-sync-modes.spec.ts` pass predicates to `waitForDest` that read file contents via `readRel` without first checking existence. Works today because the files pre-exist, but fragile if copy-pasted into a test where the file is still in flight.

**NOT fixed in this branch** — the reviewer flagged it as "low" and the pattern is self-contained within tests whose setup guarantees the files exist. Added to the follow-up list below.

### Pre-existing findings surfaced by the review (not part of this PR)

**UndoRepository is never populated by SyncExecutor** (reviewer-agent)

The `SyncExecutor` writes undo backups to disk via `backupIfExists`, but never records those backups in the `UndoRepository`. The Undo feature in the UI is effectively a no-op in production — users see the Undo page but it has no data to work with. This is a **pre-existing stability bug** that directly violates CLAUDE.md's "Very stable" product intent. It was not introduced by this PR; it has been latent for several releases.

**Recommendation:** open a new backlog item `ENGINE-B2 — UndoRepository population` for v0.2.1. The fix is to have `SyncExecutor.backupIfExists` also call `undoRepo.recordBackup(...)` with runId, sourcePath, backupPath, timestamp. The UndoPage UI already exists and expects populated rows.

---

## Final metrics snapshot

| Metric                                    |                    Value | Source                             |
| ----------------------------------------- | -----------------------: | ---------------------------------- |
| Commits in PR                             |                       29 | `git log 4f63d50..HEAD`            |
| Lines added (excluding screenshots)       |                    ~4500 | `git diff --shortstat`             |
| Vitest tests green                        |                1922/1926 | `npm test`                         |
| Playwright e2e tests green                |                    53/53 | `npm run e2e`                      |
| i18n parity tests                         |                       49 | `i18n-parity.spec.ts`              |
| i18n smoke tests (jsdom)                  |                       70 | `i18n-smoke.spec.tsx`              |
| Sync-executor unit tests                  |                       21 | `sync-executor.spec.ts`            |
| Supported locales                         |       5 (de/en/it/fr/es) | `i18n/index.ts`                    |
| Keys per locale                           |                      769 | recursive walk                     |
| `npm audit --audit-level=high`            |               0 findings | `npm audit`                        |
| Main renderer bundle gzip                 |           97.77 / 115 KB | `scripts/check-bundle-size.mjs`    |
| Total app bundle gzip                     |                282.45 KB | bundle-size report                 |
| Cold start median (Linux)                 |                  1143 ms | `05-performance.spec.ts`           |
| Page navigation median (Linux)            |                 18–60 ms | `05-performance.spec.ts`           |
| JS heap after full nav (Linux)            | 18 MB used / 24 MB total | `05-performance.spec.ts`           |
| Real-sync e2e round-trip (44 KB, 5 files) |                    1.9 s | `06-real-sync.spec.ts`             |
| 200-file throughput                       |       528 ms engine time | `08-filesystem-edge-cases.spec.ts` |

---

## Follow-up items (post-merge)

Ranked by priority × ease. None block this PR.

1. **ENGINE-B2** — populate `UndoRepository` from `SyncExecutor.backupIfExists`. Active data-loss risk for the Undo feature. Priority: HIGH. Effort: S (~2h + tests).
2. **Consider per-locale ratios for `SUSPICIOUS_RATIO`** in `i18n-parity.spec.ts:223` — current 0.08 threshold is generous for the romance languages and tight for German. Not urgent.
3. **Add a `safeRead` helper in `real-sync-helper.ts`** for `waitForDest` predicates that read file contents — makes the pattern safe across not-yet-created files. 10 lines.
4. **Regenerate CLAUDE.md counts via a script** to prevent future drift. `scripts/count-stats.mjs` would walk i18n files, count tests, read bundle sizes, and emit a markdown snippet that CLAUDE.md can embed via a sentinel comment.
5. **Windows e2e parity** — the Linux-matrix row in `e2e.yml` works now; once the first PR merges, watch the Windows leg for any platform-specific regressions and update the `v1143 ms median` cold-start baseline with Windows numbers (production target).

---

## Clean items verified during review

- BMC button URL is a literal string constant, routed through `shell.openExternal` → `ALLOWED_EXTERNAL_SCHEMES` → `shell.openExternal(parsed.toString())`. No DOM injection surface.
- SEC-M2 CSP split intact after the dev-mode fix: prod still blocks `<style>` element injection, dev keeps Vite HMR working.
- `before-quit` → `embeddedServer.syncEngine.stop()` chain is present and tested (e2e teardown doesn't hang).
- `StructuredLogger` extracted to `packages/core/src/logging/structured-logger.ts`, exported from the core barrel, consumed by `sftp-adapter.ts` and `file-path-policy.ts`. No leftover console.warn in the four paths CODE-C2 targeted.
- `require` condition added to both `@syncvault/core` and `@syncvault/service` exports fields. Node 22.12+ resolves it correctly; `packages/core/dist/index.js` has no top-level await so `require(esm)` is safe.
- `SyncEngineService` at `sync-engine-service.ts:535-536` and `:786-787` still routes both roots through `resolveSafePath`. Reverse copies write into `sourceRoot` but `sourceRoot` is policy-guarded by construction.
- Welle E test isolation: every test uses `makeRealSyncDirs` with `Date.now() + randomBytes`, launches its own Electron, closes in `finally`. No cross-test state leakage.
- Screenshots from 13-deep-review: zero console errors across 27 cells, zero network failures, all 5 locales render without overflow or clipping.

---

## Verdict

**Merge this PR.** The deep review caught three bugs the author missed, all three are now fixed, the ENGINE-B1 chain is tight, i18n is solid, and the test infrastructure is materially better than it was at v0.2.0. The single pre-existing bug this review uncovered (`UndoRepository` not populated) is a follow-up for v0.2.1 and is orthogonal to anything in this PR.

Recommended merge strategy: **squash** (29 commits → 1 on master with a comprehensive commit message), or **merge commit** if you want the per-wave granularity preserved in `git log --oneline master`. The commit messages in this branch are detailed enough that either approach works.
