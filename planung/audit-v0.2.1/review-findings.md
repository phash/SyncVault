# SyncVault v0.2.1 — End-of-session review findings

> 📜 **Historical point-in-time document (v0.2.1, 2026-04-11).**
> Most findings in this file have been closed in v0.2.2 and v0.2.3.
> **For the current open-items baseline, read
> [`../audit-v0.2.3/review-findings.md`](../audit-v0.2.3/review-findings.md).**
> This file is preserved for historical context — reproduction
> sketches, exploit details, and original reporter notes — and each
> individual finding has been annotated inline with a `Status: FIXED
in vX.Y.Z (commit …)` line where applicable.

**Session date:** 2026-04-11
**Master HEAD at review time:** `7fed7a7` (v0.2.1)
**Scope:** closing-of-session reviews after the v0.2.1 release. Four
parallel reviews were dispatched — code, test, security, stability.
This document consolidates the findings.

The reviews did **not** block the v0.2.1 release (which had already
shipped). They inform the v0.2.2 backlog.

## Executive summary

**Posture:** Strong overall. No CRITICAL findings in any of the
reviews. The ENGINE-B1 fix is minimal and well-tested. The CI pipeline
is idiomatic. CSP hardening, shared Pino redact, workflow `.strict()`,
keytar migration, SFTP TOFU, SSRF guard, and rate limiting all held up
under independent re-audit.

**The one urgent finding** is **FILE-POLICY-H1** (see below): Linux
`v0.2.1` users have effectively NO allowlist enforcement when they run
a fresh install without touching Settings first. Combined with the
already-known FILE-POLICY-L1 (no always-denied paths on Linux), a
Linux user can sync `/etc` → an SFTP remote of their choice on
day one. This is **shipped in the v0.2.1 AppImage + deb**. Fixing it
should be the first v0.2.2 task.

---

## HIGH — FILE-POLICY-H1: Fresh install has no allowlist enforcement on any OS

**Status: FIXED in v0.2.2 (commit `b751408`)** — POSIX denylist entries added
(`/etc`, `/proc`, `/sys`, `/dev`, `/boot`, `/root`, `~/.ssh`, `~/.gnupg`),
`getDefaultAllowedRoots()` made POSIX-aware, and `executeSync()` falls back
to defaults instead of `undefined`.

**Reporter:** code-reviewer agent (session 2026-04-11)
**Severity:** HIGH (Linux), MEDIUM (Windows)
**Files:**

- `packages/core/src/models/file-path-policy.ts:64-84` — `getAlwaysDeniedPaths()`
- `packages/core/src/models/file-path-policy.ts:169-182` — `getDefaultAllowedRoots()`
- `packages/service/src/services/sync-engine-service.ts:531-537, 782-787`
- `packages/service/src/routes/path-policy-routes.ts:49`

### Three compounding bugs

1. **`getAlwaysDeniedPaths()` is Windows-only** (known as FILE-POLICY-L1).
   Returns only `C:\Windows`, `%APPDATA%\@syncvault`, `%USERPROFILE%\.ssh`.
   On Linux/macOS the denylist is empty, so `/etc`, `/root`, `/boot`,
   `/proc`, `/sys`, `/dev`, `~/.ssh`, `~/.gnupg` are all legal sources
   and destinations.

2. **`getDefaultAllowedRoots()` is Windows-only.** Reads only
   `USERPROFILE` env var — on Linux/macOS this is unset, so the
   function returns `[]`. The UI GET endpoint displays these "defaults"
   but they are cosmetic and never enforced.

3. **`executeSync()` does not fall back to defaults on unset setting.**
   It calls `parseAllowedRootsFromSettings()` which returns `undefined`
   (= skip allowlist) when nothing is stored. So on a fresh install
   WITHOUT the user having opened the Path Policy settings:
   - **Linux:** denylist empty + defaults empty + setting unset →
     zero enforcement. `source=/etc` accepted, job runs.
   - **Windows:** denylist populated + defaults populated but setting
     unset → denylist still enforced (covers `C:\Windows`) but
     allowlist skipped, so any path under the user profile is fine
     even if the user only wants to allow `Documents`.

### Exploit / misuse scenarios

- **Linux user mistake:** User pastes `/etc` into the source field by
  accident, job runs, `/etc` gets backed up to SFTP in plaintext.
- **Authenticated attacker:** Someone with an auth token (borrowed
  laptop, XSS-in-future-markdown-render, or dev env token leak) on
  Linux can create a backup job with `source=/etc` or `source=/home/*/.ssh`
  and exfiltrate to an attacker-controlled remote.
- **Reverse-copy amplification:** The new ENGINE-B1 reverse copy
  writes to `join(sourceRoot, relPath)`. A sync-two job with
  `sourceRoot=~/Documents/evil → /etc` (symlink, see SEC-M1 below)
  would write dest-side changes back into `/etc` with no allowlist
  check.

### Fix plan (recommended for v0.2.2)

- (a) Add Linux/macOS entries to `getAlwaysDeniedPaths()`:
  `/etc`, `/proc`, `/sys`, `/dev`, `/boot`, `/root`,
  `$HOME/.ssh`, `$HOME/.gnupg`, `$HOME/.config/SyncVault`,
  `$HOME/.local/share/SyncVault`.
- (b) Make `getDefaultAllowedRoots()` POSIX-aware: read `$HOME`, use
  `~/Documents`, `~/Pictures`, `~/Music`, `~/Videos`, `~/Desktop`.
- (c) In `executeSync()` and `executeSyncResume()`, fall back to
  `getDefaultAllowedRoots()` when `parseAllowedRootsFromSettings()`
  returns `undefined`. Alternatively, persist the defaults as the
  stored value on first boot in `settings`. The second option is
  preferable — it surfaces the current allowlist in the UI even
  for users who never touched settings.
- (d) Add a `file-path-policy.spec.ts` platform-aware test:
  on Linux, assert `getAlwaysDeniedPaths()` contains `/etc` and
  `$HOME/.ssh`. On Windows, keep the existing `itWin` checks.
- (e) Add a `sync-engine-service.spec.ts` regression test:
  fresh in-memory DB with no settings → `executeSync` with
  `source=/etc` (or equivalent Windows path) → expect rejection.

### Tracking

Opened as **FILE-POLICY-H1** in this document. Supersedes and subsumes
the older one-line **FILE-POLICY-L1** mention in CLAUDE.md and
`arc42.md` §11.1.

---

## MEDIUM — SEC-M4: Symlink / junction bypass of FilePathPolicy

**Status: FIXED in v0.2.2 (commit `b751408`)** — `resolveSafePath()` now
calls `fs.realpathSync.native()` via a `dereferenceSymlinks` helper before
the allowlist/denylist check. Walks upward to first existing ancestor for
not-yet-created destinations.

**Reporter:** security-review agent
**Files:**

- `packages/core/src/models/file-path-policy.ts:131-161` (`resolveSafePath`)
- `packages/core/src/sync-engine/file-scanner.ts:84` (correct, skips
  symlinks during walk, but only for descendants)

**Gap:** `resolveSafePath()` calls `path.resolve()` (purely lexical)
only — never `fs.realpath()`. `getAlwaysDeniedPaths()` and the
allowlist compare are both done on the lexical string. The scanner
skips symlinks it encounters while walking, but the `rootPath` itself
is never dereferenced.

**Exploit:** A symlink at `~/Documents/evil → /etc` (Linux) or a
directory junction `Documents\evil → C:\Windows\System32` (Windows)
passes both the structural check AND the allowlist check, then the
scanner reads the contents of the target and the backup job copies
them to a destination. The ENGINE-B1 reverse-copy path makes this
worse: `writePath = join(sourceRoot, relPath)` will _write_ through
the junction, not just read.

**Fix plan (v0.2.2):**

- In `resolveSafePath`, when the path exists on disk, call
  `fs.realpathSync(input)` before the allowlist + denylist check.
  Match on the realpath, not the lexical resolve.
- If the path does not exist yet (new destination), walk upward to
  the first existing ancestor and resolve that, rejecting if any
  segment along the way is a symlink to outside the allowed roots.
- Combine with the FILE-POLICY-H1 fix for the default-allowlist
  problem.

---

## MEDIUM — SEC-M5: `POST /api/known-hosts` overwrites fingerprints without audit log

**Status: FIXED in v0.2.2 (commit `3ee2fba`)** — POST handler now looks up
existing entry first and emits a structured `host_key_replaced_via_api`
warn log with host/port/old+new fingerprint before calling `approve()`.

**Reporter:** security-review agent
**Files:**

- `packages/core/src/db/repositories/known-hosts-repository.ts:68-79`
- `packages/service/src/routes/known-hosts-routes.ts:53-69`

**Gap:** CODE-C5 added audit logging for host key transitions on the
_connect_ path (`sftp-adapter.ts:172`). But the `POST /api/known-hosts`
route uses `ON CONFLICT DO UPDATE` and silently overwrites any
existing fingerprint without emitting a warn/audit log event.

**Exploit:** Attacker with auth token (borrowed laptop, time-limited
token leak, future XSS) posts a new fingerprint for an already-
approved production SFTP host. Next sync silently trusts the
attacker-controlled MITM host. Audit log contains nothing.

**Fix plan (v0.2.2):**

- In `knownHostsRoutes` POST handler: look up existing entry first;
  if the fingerprint differs, emit a Winston `warn` event
  `host_key_replaced_via_api` with `host`, `port`, `old_fingerprint`,
  `new_fingerprint` _before_ calling `approve()`.
- Alternative: `approve()` takes an optional logger and logs
  internally on UPSERT-diff.

---

## MEDIUM — ENGINE-B3: Delete actions ignore `direction`, asymmetric with copy

**Status: FIXED in v0.2.2 (commit `eb520a3`)** — `SyncAction` narrowed
into a discriminated union where only `type: 'copy'` carries `direction`;
delete actions no longer accept the field. Asymmetry now enforced by the
type system, not by convention.

**Reporter:** code-reviewer agent
**File:** `packages/core/src/sync-engine/sync-executor.ts:119-144`

`SyncExecutor.deleteAction()` always deletes from `destRoot`
regardless of whether `action.direction` is set. Today
`DiffCalculator` never emits a reverse delete (sync-two orphans
become reverse copies at `diff-calculator.ts:139`), so the bug is
latent. But the asymmetry is enforced only by convention — a future
mode that _does_ need reverse deletes (e.g. fully symmetric two-way
mirror with deletion propagation) would re-create the ENGINE-B1 bug
class.

**Also:** `packages/core/src/models/types.ts:208-232` currently
allows `direction` on any `SyncAction` type, which is misleading.

**Fix plan (v0.2.2):**

- Either add `direction` handling to the delete loop (with a matching
  unit test), OR
- Narrow the type: only `type: 'copy'` actions carry `direction`;
  delete actions omit it entirely; document the delete asymmetry at
  the `SyncAction` interface.

---

## MEDIUM — ENGINE-B4: `DiffCalculator.makeSkipAction()` returns `type: 'copy'`

**Status: FIXED in v0.2.2 (commit `eb520a3`)** — `'skip'` added to the
`SyncActionType` union; `makeSkipAction()` returns a proper skip variant.
The executor's discriminated-union switch now statically rejects any
future "concat toSkip into toCopy" refactor landmine.

**Reporter:** code-reviewer agent
**File:** `packages/core/src/sync-engine/diff-calculator.ts:179-186`

A skip action is currently modelled as a copy action with no write
side effect. It happens to work because `plan.toSkip` is only counted,
never executed. But a future refactor that iterates across
`plan.toCopy.concat(plan.toSkip)` (easy to imagine during a dry-run
mode) would silently execute the skipped files as real copies.

**Fix plan (v0.2.2):**

- Add `'skip'` to the `SyncActionType` union and change the return
  type accordingly, OR
- Add a runtime assertion in `SyncExecutor.run` that no action with
  `type === 'skip'` reaches the executor.

---

## MEDIUM — CI-M1: GitHub workflow YAMLs still have live triggers

**Status: FIXED in v0.2.2 (commit `1337f67`)** — workflow YAMLs moved to
`.github/workflows-disabled/` so there is no path for an accidental
soft-disable flip via `gh workflow enable`. Intent is now auditable from
`git diff` alone.

**Reporter:** code-reviewer agent
**Files:** `.github/workflows/{ci,e2e,security,release}.yml`

The workflows are disabled via `gh workflow disable`, but their YAML
files still declare `on: push`, `on: pull_request`, and in
`release.yml` `on: push tags`. The soft-disable state is:

- Invisible in the repo (nothing in `git log` says "disabled")
- Undone by any `gh workflow enable` or migration tool
- Particularly scary for `release.yml`: a tag push would have
  triggered a release build against the broken libsecret drift if
  enablement flipped

**Fix plan (v0.2.2):**

- Gate every trigger on an explicit guard like `if: false` at the
  job level, OR
- Rename the files to `.disabled.yml` so the intent is auditable from
  `git diff` alone
- Add a loud comment at the top of each file pointing at
  `CLAUDE.md § CI — local-first` and `scripts/ci/README.md`

---

## LOW — CI-L1: `scripts/ci/e2e.sh` spec-filter quoting is fragile

**Status: FIXED in v0.2.2 (commit `1337f67`)** — replaced the
`bash -c "cd packages/app && ..."` wrapper with `pushd packages/app; ...; popd`.
Array quoting preserved, signal forwarding fixed.

**Reporter:** code-reviewer agent
**File:** `scripts/ci/e2e.sh:62`

`bash -c "cd packages/app && ${e2e_cmd[*]}"` flattens the array to a
space-joined string. `E2E_SPEC='foo bar'` will split into two grep
args. Also wrapping in `bash -c` loses `set -u` propagation and
breaks signal forwarding.

**Fix:** use `pushd packages/app; "${e2e_cmd[@]}"; popd` or run the
npm script with `--prefix packages/app`.

---

## LOW — TEST-B1: E2E test asserts against non-existent status value

**Status: FIXED in v0.2.2 (commit `eb520a3`)** — dead `'completed'` branch
removed from the `expect(...).toContain(run.status)` assertion.

**Reporter:** code-reviewer agent
**File:** `packages/app/e2e/tests/10-run-status-errors.spec.ts:197`

`expect(['completed', 'success']).toContain(run.status)`. `RunStatus`
in `packages/core/src/models/types.ts:26` only defines `'success'`.
The OR branch is dead code — if the service ever starts emitting
`'completed'` by accident this test would not flag it.

**Fix:** drop `'completed'`.

---

## LOW — CODE-C4-GAP: Zod workflow schemas are only half-strict

**Status: FIXED in v0.2.2 (commit `eb520a3`)** — all thirteen
`z.object({ ...CommonStepFields, … })` discriminated-union members now
carry `.strict()`. Negative tests added under TEST-GAP-3.

**Reporter:** security-review agent
**File:** `packages/core/src/models/workflow-schemas.ts:156-208`

All thirteen per-type `*ConfigSchema` objects use `.strict()` (good),
but each discriminated-union member
`z.object({ ...CommonStepFields, type, config })` does NOT. Zod
default-strips unknown top-level keys (`id`, `type`, `config`,
`retryCount`, `retryDelayMs`) rather than rejecting them. The commit
comment promises "catches UI typos at the 400-response boundary" —
partial.

**Fix:** append `.strict()` to each of the thirteen `z.object({ ...CommonStepFields, … })`
members.

---

## LOW — SEC-L11: `assertSafeExternalUrl` has DNS-rebinding TOCTOU

**Status: STILL OPEN as of v0.2.3** — requires attacker-controlled DNS +
valid auth token. Low-risk. Tracked for v0.3.0+ (undici Agent with
`connect`-time remoteAddress re-check).

**Reporter:** security-review agent
**File:** `packages/service/src/routes/url-safety.ts:30-65`

`dns.resolve()` is called once, then `openAiCompatibleChat` does its
own `fetch()` which re-resolves DNS. An attacker-controlled resolver
can return a public IP for the validation call and a private IP
(169.254.169.254, 127.0.0.1) for the fetch. `redirect: 'error'` does
not help because the second resolution is on the original hostname,
not a Location header.

**Requires:** valid auth token + attacker-controlled DNS. LOW.

**Fix:** pin the resolution — either (a) resolve to an IP, require
the fetch URL to use that literal IP with a `Host:` header set to the
original hostname, or (b) use an `undici` Agent with a custom
`connect` function that re-verifies the connected `remoteAddress` is
not private. Option (b) is cleaner.

---

## LOW — SEC-L12 (expands SEC-L09): Relay peerId hijack + fail-open on missing token

**Status: PARTIALLY FIXED in v0.2.2 (commit `1337f67`)** — fail-closed
landed: `if (!currentToken) return socket.close(4401, 'Server not ready')`.
The peerId hijack half still tracked under SEC-L09 (ed25519 peer identity,
v0.3.0+).

**Reporter:** security-review agent
**File:** `packages/service/src/routes/relay-routes.ts:20-36`

`peerId` comes from `request.query` unchecked. No length limit, no
charset restriction, no identity verification — any client with the
shared `auth_token` can register as ANY peerId, kick off the
existing connection for that peerId
(`relay-server.ts:56-58`: `existing.close(1000, 'replaced')`), and
then receive inbound `request` messages destined for the impersonated
peer.

**Also fail-open:** `if (currentToken && …)` — if
`settings.get('auth_token')` ever returns a falsy value (test DB
wipe, future bug), the check skips and the relay becomes
unauthenticated.

**Fix plan:**

- Identity part: keep tracking as SEC-L09 (ed25519 peer identity)
- Fail-closed: add `if (!currentToken) return socket.close(4401, 'Server not ready')` now
  (1-line change, no crypto required)

---

## Test suite gaps (TEST-GAP-1 … TEST-GAP-7)

**Reporter:** test-review agent. These are tracked together because
they all point at the same pattern: strong unit coverage, weak
integration coverage of non-local paths and multi-run interactions.

| ID         | Gap                                                                                        | Cost   | Status                             |
| ---------- | ------------------------------------------------------------------------------------------ | ------ | ---------------------------------- |
| TEST-GAP-1 | No e2e for FTP / SFTP / S3 / OneDrive adapters (all 7 real-sync specs use `type: 'local'`) | HIGH   | 🟥 open                            |
| TEST-GAP-2 | No partial-write / interrupted-copy test (no ENOSPC, EACCES, mid-stream abort)             | HIGH   | 🟥 open                            |
| TEST-GAP-3 | `.strict()` on workflow schemas has **no negative test** (CODE-C4 guarantee undefended)    | HIGH   | ✅ fixed v0.2.2 (commit `eb520a3`) |
| TEST-GAP-4 | No test calling `createServer()` without `enableAuth` and asserting 401                    | MEDIUM | ✅ fixed v0.2.2 (commit `eb520a3`) |
| TEST-GAP-5 | Reverse-copy + encryption interaction untested (semantics not even pinned down)            | MEDIUM | 🟥 open                            |
| TEST-GAP-6 | Concurrent / overlapping runs of the same job not covered at filesystem level              | MEDIUM | 🟥 open                            |
| TEST-GAP-7 | `file-path-policy.spec.ts` is thin on Unicode, long paths (>260), reserved names, spaces   | MEDIUM | 🟥 open                            |

**Recommended test-side v0.2.2 sequence:**

1. **TEST-GAP-3 first** — 15 lines, blocks future regression of CODE-C4.
   Add `packages/core/src/models/workflow-schemas.spec.ts` tests: for
   each of the 13 config schemas, pass `{...valid, bogus: 1}`, assert
   throws.
2. **TEST-GAP-4 second** — 10 lines in `server.spec.ts`. Enforces the
   "auth is mandatory by default" hard rule in CI.
3. **TEST-GAP-2 third** — partial-write test in `sync-executor.spec.ts`.
   Inject a write stream that errors after N bytes; assert dest is
   either absent or pre-copy, error is recorded, `filesCopied` for that
   file is 0.
4. **TEST-GAP-1 fourth** — stand up at least one non-local adapter e2e
   (recommend SFTP via `docker run atmoz/sftp` in Playwright
   `globalSetup`).
5. **TEST-GAP-5 fifth** — reverse + encryption e2e so the semantics
   get pinned down before a user hits the corner first.

---

## Code / process observations (not defects)

From the code reviewer:

- The ENGINE-B1 fix is minimal and correct. The `direction` field
  with a `'forward'` default covers backwards compatibility. The 5 unit
  tests cover all four combinations (forward/reverse × undoDir/no
  undoDir × mixed-plan). The E1.3 / E1.5 real-sync tests lock in the
  end-to-end behaviour.
- `structured-logger.ts` and `logger-config.ts` are both small, well
  scoped, well documented. The `withRedactDefaults()` merge handles
  `undefined` / `true` / `false` / object cases cleanly.
- The CSP split between dev and prod is properly documented inline —
  rare to see a policy with this level of "why not just remove it"
  justification.
- `before-quit → syncEngine.stop()` is enforced by the handler AND by
  the real-sync e2e tests that would hang without it.
- The real-sync helper is the right level of abstraction — the
  ~15-lines-per-new-test rule from CLAUDE.md actually holds.

From the security reviewer:

- `timingSafeEqual` + length guard before compare (`auth.ts:54`)
  avoids the common trap of feeding unequal-length buffers to
  `timingSafeEqual`.
- `hostVerifier` closure captures references at entry rather than
  reading `this.config` live — prevents TOCTOU against a mutated
  adapter instance.
- `path.relative()`-based relativePath generation in
  `file-scanner.ts:110` is the right pattern and cannot be tricked
  into emitting `..` prefixes as long as the walker skips symlinks
  (which it does).

---

## Known-closed items verified by the reviews

The security reviewer explicitly spot-checked the v0.1.9 audit
findings and confirmed all remain closed in v0.2.1:

- **SEC-1** — auth mandatory: `timingSafeEqual` + length guard at
  `packages/service/src/auth.ts:51-56`. Token auto-generated on first boot.
- **SEC-C2** — path policy at runtime: both forward and resume paths
  call `resolveSafePath` (`sync-engine-service.ts:535-536, 786-787`)
- **SEC-C3** — SSRF guard: `assertSafeExternalUrl` called on both chat
  and test paths (`ai-routes.ts:663, 709`), `redirect: 'error'` at
  `ai-providers.ts:149`
- **SEC-H1** — SFTP TOFU: constructor throws without `knownHosts`
  (`sftp-adapter.ts:128-133`), `hostVerifier` fails closed
- **SEC-H2** — allowlisted `openExternal`: non-allowlisted schemes
  rejected (`ipc-handlers.ts:119`), BMC URL is hardcoded
- **SEC-M2** — CSP: prod header strict, dev keeps `'unsafe-inline'`
  on style-src only in the `isDev` branch
  (`electron-main.ts:142-147`)
- **CODE-C1** — shared Pino redact: `withRedactDefaults` is the ONLY
  path used by `createServer()`
- **CODE-C5** — SFTP audit logging on connect path (unknown +
  mismatch + match all logged)
- **ENGINE-B1** — reverse-copy: `sync-executor.ts:86-96` picks
  read/write paths from `direction`; upstream `resolveSafePath` runs
  on both roots so reverse does not open a new escape vector;
  `relativePath` cannot contain `..`
- **Rate limiting** — global 100/min (`server.ts:125-134`), overrides
  in place
- **before-quit** — `syncEngine.stop()` before `close()`
  (`electron-main.ts:262-278`)
- **keytar migration** — skipped for `:memory:` DBs in tests
  (`server.ts:181`)

---

## Stability review (folded in after agent completed)

The stability-review agent ran to completion and produced a 9.6 KB
report identifying 2 CRITICAL silent-failure modes, 4 HIGH concerns,
6 MEDIUM concerns, and 5 LOW / observability gaps. The two CRITICAL
items were fixed in the same session as the rest of the v0.2.2
work; the HIGH / MEDIUM / LOW items are tracked below for v0.2.3+.

### CRITICAL — STABILITY-C1: File-scanner silently drops unreadable files/dirs

**Status: FIXED in v0.2.2 (commit `1229a25`)**

**Files:** `packages/core/src/sync-engine/file-scanner.ts:60-65`, `:102-107`, `:125-128`

Pre-v0.2.2 the scanner caught `readdir` / `stat` / hash errors with a
single `console.warn` line carrying no structured metadata, no runs-
table entry, no event emission. A backup source with a permission-
denied subtree or a transient lock completed with status `Success` and
a `filesScanned` count lower than reality. Silent subset data loss.

**Fix (v0.2.2):**

- `FileScanner` now accepts an optional `StructuredLogger` via
  constructor (CODE-C2 pattern). Defaults to a prefixed console
  logger so existing callers keep working.
- All three `console.warn` sites route through `this.logger.warn(...)`
  with structured `{ path, kind, error }` metadata.
- New `ScanOptions.onError` callback gets called with a structured
  `ScanError` for each unreadable entry, so the sync engine can
  surface the error to the runs table in a follow-up wiring step.
- 5 new STABILITY-C1 tests in `file-scanner.spec.ts` lock the
  behaviour in: logger routing, onError invocation per unreadable
  dir, logger-only fallback, no false positives on clean scans,
  continue-past-error behaviour.

### CRITICAL — STABILITY-C2: No temp-file+rename means partial writes silently become "newer"

**Status: FIXED in v0.2.2 (commit `1229a25`)**

**Files:** `packages/core/src/sync-engine/sync-executor.ts:95-96`

Pre-v0.2.2 the executor called `copyFile(readPath, writePath)` directly
into the destination. If the process was killed mid-copy (crash, OOM,
SIGKILL during stop(), power loss), the destination had a half-file
whose mtime was AFTER both the source and the previous destination
mtime. On the next `sync-two` run with `newer-wins`, the diff
calculator saw the half-file as the newer side and the ENGINE-B1
reverse-copy path then overwrote the good source with the half-file.
**Silent reverse-overwrite of good source data on the next sync.**

**Fix (v0.2.2):**

Copy to `writePath + .svtmp-<runId>` first, then `rename()` into
place. Both `fs.copyFile` + `fs.rename` are atomic per-file on POSIX;
`rename` is also atomic on NTFS same-volume (MoveFileExW). Cross-
filesystem rename falls back to copy+unlink — not fully atomic but
the user still sees either the old file or the complete new file,
never a truncated tail with a fresh mtime.

Temp-file cleanup on copy failure is best-effort (`rm().catch(…)`);
a stray `.svtmp-<runId>` is strictly better than a half-file at the
real destination.

### HIGH stability concerns — all fixed in v0.2.3

| ID  | File                                                    | Summary                                                                                                                                                                                                                                         | Status                             |
| --- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| H1  | `sync-executor.ts` / `sync-engine-service.ts:149, :340` | `cancelJob` can't interrupt an in-flight plan — no `AbortSignal` in executor, for-loop runs to completion. For a 10k-file plan cancel takes as long as the run. Also breaks shutdown guarantees.                                                | ✅ fixed v0.2.3 (commit `2ef0b53`) |
| H2  | `packages/app/src/main/electron-main.ts:262-278`        | `before-quit` does not await. `syncEngine.stop()` is sync + returns void; `embeddedServer.close()` is unawaited. In-flight `copyFile` promises don't drain.                                                                                     | ✅ fixed v0.2.3 (commit `bca814f`) |
| H3  | `sync-engine-service.ts:592, :804`                      | `SyncExecutor` instantiated WITHOUT `undoDir`, so `backupIfExists` never runs at all. Overwrites are unconditional. Wider than ENGINE-B2 — that one said "UndoRepository never populated"; this says "Undo backups also never written to disk". | ✅ fixed v0.2.3 (commit `bca814f`) |
| H4  | `sync-engine-service.ts:634, :722, :844, :939`          | 100-entry `fileLogBuffer` flushed every 100 entries, but NOT flushed on `signal.aborted`, exception catch, or pause. Up to 99 completed per-file log entries silently disappear per cancelled/failed run.                                       | ✅ fixed v0.2.3 (commit `2ef0b53`) |

### MEDIUM stability concerns — partially fixed in v0.2.3

| ID  | Topic                                                                                                                                                                                            | Status                                              |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| M1  | EBUSY / ENOSPC / EACCES are all stringified to one error message — no error-code propagation to runs. ENOSPC retried per-file when it will fail the whole plan; EBUSY not retried at all.        | 🟥 open                                             |
| M2  | `mkdir(recursive) + copyFile` leaves empty intermediate dirs on the destination if the copy fails (cosmetic slowdown only).                                                                      | 🟥 open                                             |
| M3  | `diff-calculator.ts:66` uses `a.mtime === b.mtime` on ms-precision floats. Cross-FS backup (NTFS→FAT32) rarely matches exactly → every run re-copies every file. No tolerance window.            | ✅ fixed v0.2.3 (commit `ea02409`) — 1 s window     |
| M4  | `newer-wins` with equal mtimes silently biases to source (`>=`). Two writes in the same FS second → source wins, discards dest.                                                                  | ✅ documented v0.2.3 (commit `ea02409`)             |
| M5  | **`vss-provider.ts` is exported but never called** by `sync-engine-service` or `sync-executor`. Open-file backup is advertised as a feature but files locked by another process fail with EBUSY. | 🟥 open                                             |
| M6  | `chokidar` watcher uses default `atomic` setting — VSCode save (write tmp → rename) can trigger both `unlink` and `add` within 100 ms, racing the debounce window.                               | ✅ fixed v0.2.3 (commit `ea02409`) — `atomic: true` |

### LOW / observability gaps — partially fixed in v0.2.3

- **L1** 🟥 open — Run `startedAt` / `finishedAt` use `Date.now()` wallclock.
  Clock-backward (NTP skew, VM resume) can produce `finishedAt < startedAt`.
- **L2** 🟥 open — `markAsFinished` + `logs.create` are not in a transaction.
  Crash between the two leaves a run marked Success with no final
  summary log.
- **L3** ✅ fixed v0.2.3 (commit `ea02409`) — `LocalFsAdapter.list` now
  surfaces the count of entries that disappeared between `readdir` and
  `stat` via a `console.warn` line.
- **L4** 🟥 open — Scanner builds full `FileTree` in RAM via
  `Promise.all(tasks)` on every subdir. 1 M files = 1 M `FileInfo`
  objects held live. Unbounded memory pressure during large backups.
- **L5** ✅ fixed v0.2.3 (commit `ea02409`) — `migrateAiKeysToKeytar()`
  is now awaited before `createServer()` returns, so the first ~100 ms
  of server uptime no longer sees `null` AI keys.

### Confirmed good patterns (stability review)

- AES-GCM IV uniqueness: `crypto-provider.ts:54-55` generates a fresh
  `randomBytes(12)` per `encrypt` call. No deterministic derivation,
  no counter, no reuse risk.
- Pause → `remainingPlan` → resume is correctly persisted via
  `markAsPaused(run.id, JSON.stringify(remainingPlan))` and
  `findLatestByJobIdAndStatus` avoids the stale-skipped-run masking.
- ENGINE-B1 reverse path fully mirrors the forward path — same
  try/catch, same event emission, same error bucket.
- Log batch insert uses `db.transaction(() => { ... })()` — atomic
  per flush.
- VSS provider, where it IS called, uses try/finally to guarantee
  `deleteShadowCopy` — GC is correct in isolation.
- Duplicate-run silent skip creates a Skipped run row for audit — the
  cron clock-backward case is covered.
- `LocalFsAdapter` defense-in-depth path policy via `checkPath` on
  every method.

---

## Review metadata

| Review    | Agent type                  | Runtime  | Output lines | Status           |
| --------- | --------------------------- | -------- | ------------ | ---------------- |
| Code      | `superpowers:code-reviewer` | ~3 min   | 135 (JSONL)  | ✅ completed     |
| Test      | general-purpose             | ~1.5 min | 80 (JSONL)   | ✅ completed     |
| Security  | general-purpose             | ~2.5 min | 122 (JSONL)  | ✅ completed     |
| Stability | general-purpose             | > 3 min  | 90+ (JSONL)  | ⏳ still running |

All reviews were run against master HEAD `7fed7a7` (v0.2.1) without
writing any code — pure Read/Grep/Glob inspection.
