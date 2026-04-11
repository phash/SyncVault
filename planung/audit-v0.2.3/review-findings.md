# SyncVault v0.2.3 — Forward baseline of open findings

**Baseline date:** 2026-04-11
**Master HEAD:** `f2c0bd4` (v0.2.3 + CLAUDE.md post-release learnings)
**Scope:** what is **actually still open** as of v0.2.3, after three
releases of audit work (v0.2.0 two waves, v0.2.1, v0.2.2, v0.2.3)
cleared most of the original v0.1.9 and v0.2.1-closeout backlog.

This doc exists because
[`audit-v0.2.1/review-findings.md`](../audit-v0.2.1/review-findings.md)
and [`audit-v0.1.9/phase-3-backlog.md`](../audit-v0.1.9/phase-3-backlog.md)
had accumulated dozens of items marked "open" that are in fact fixed —
a reader opening those files today cannot tell the backlog from the
changelog without a git-archaeology session. This file holds the
forward view; the older files are kept as historical paper trail with
inline "FIXED in vX.Y.Z" annotations.

If you are planning the next release, **start here**.

---

## Executive summary

**Security posture:** strong. No CRITICAL or HIGH security findings
open. The v0.2.2 FILE-POLICY-H1 + SEC-M4 fix closed the last Linux
allowlist-bypass class, `realpathSync.native()` now defeats symlink /
junction escape, and `POST /api/known-hosts` is audit-logged on
fingerprint replacement.

**Stability posture:** strong for the primary path. The four
STABILITY-HIGH items from the v0.2.1 closing review (AbortSignal in
executor, awaited before-quit, undoDir wired, fileLogBuffer flushed
on abort) all shipped in v0.2.3. Cancel, shutdown, Undo, and
per-file log completeness are no longer silent failure modes.

**Test coverage posture:** the **highest-impact gap remaining** is
TEST-GAP-1 + TEST-GAP-2: no e2e that exercises a non-local adapter
(FTP/SFTP/S3/OneDrive) and no partial-write/interrupted-copy test.
Both are HIGH. The real-sync e2e pattern is excellent for local, but
the adapters have only unit coverage — a bug-class that the v0.2.1
ENGINE-B1 post-mortem explicitly warned would be missed that way.

**Architectural debt:** PERF-A1 (bare HTTP layer) and PERF-A2
(single-process IPC) are both LOW — the bundle-size + cold-start
budgets are being met without either refactor. No pressure.

---

## HIGH — still open

### TEST-GAP-1 — No e2e for FTP / SFTP / S3 / OneDrive adapters

**From:** v0.2.1 closing review, test-review agent
**Severity:** HIGH
**Effort:** M (SFTP is the easy start — `docker run atmoz/sftp` in
Playwright `globalSetup`, ~4-6h)

All seven real-sync specs under `packages/app/e2e/tests/` use
`type: 'local'`. The ENGINE-B1 post-mortem explicitly called out the
risk of unit-testing adapters: mocked adapters happily report "file
copied" without ever touching a filesystem. An SFTP-side bug of the
same shape would not be caught by the current suite.

**Recommended first test:** SFTP via `atmoz/sftp` Docker image in
`globalSetup`, parallel to the existing local-sync test matrix.
Cover both directions (upload + download) and the newer-wins conflict
path. The helper at `packages/app/e2e/helpers/real-sync-helper.ts`
already abstracts the boilerplate — ~20 lines per new test.

**Bonus:** once the SFTP pattern is in place, FTP via
`stilliard/pure-ftpd` and S3 via `minio` are cheap additions. OneDrive
needs a full OAuth dance and probably stays mock-only for the CI
environment.

---

### TEST-GAP-2 — No partial-write / interrupted-copy test

**From:** v0.2.1 closing review, stability agent (HIGH → rolled into
test backlog)
**Severity:** HIGH
**Effort:** S (~2h)

The STABILITY-C2 fix (temp-file + rename) in v0.2.2 is supposed to
prevent partial writes from looking "newer than source" to the next
diff run, but there is no regression test. Easy to regress accidentally
by someone simplifying the executor copy loop.

**Test plan:** in `sync-executor.spec.ts`, inject a Writable that
`destroy()`s after N bytes into `fs.createWriteStream` (via
mock of `fs.copyFile` or a custom copy path). Assert:

- The `.svtmp-<runId>` artefact is either cleaned up or still carries
  the partial content (never the real destination path).
- The destination file is either absent or unchanged from its
  pre-copy state.
- The run's `filesCopied` counter for that file is 0.
- A run-error row is recorded with the copy error.
- The next `diff-calculator` run does **not** treat any leftover
  partial as "newer than source".

---

## MEDIUM — still open

### SEC-M1 — Electron `sandbox: true` retest

**Target:** v0.3.0+
**Effort:** M (most spent investigating IPC ergonomics)
**Location:** `packages/app/src/main/electron-main.ts`

CLAUDE.md historically said `sandbox: false` is required because
Electron 40's sandboxed preload blocks `ipcRenderer.invoke`. Needs a
retest on the current Electron 40.8.5 to confirm that claim still
holds. If it no longer does, flip to `sandbox: true` for the strongest
Chromium renderer isolation.

**Test plan:** temporarily set `sandbox: true`, launch the packaged
app, click through Jobs / Pipeline / Settings / Photo-Sync, verify
every IPC call still works. If it breaks, file an upstream issue.

---

### SEC-M3 — PBKDF2 → Argon2id for backup encryption

**Target:** v1.0.0 (breaking change to on-disk format)
**Effort:** L (~2-3 days — must retain PBKDF2 decrypt for BC)
**Location:** `packages/core/src/encryption/crypto-provider.ts`

Current: PBKDF2-HMAC-SHA512 with 100,000 iterations. OWASP recommends
210,000 iterations or better yet Argon2id. The existing header
version field gives us a clean migration path: new encryptions use
Argon2id, old ones decrypt through the legacy path.

---

### STABILITY-M1 — Error-code propagation to runs row

**From:** v0.2.1 stability review (M1)
**Location:** `sync-executor.ts` copy/delete loops

EBUSY, ENOSPC, EACCES all stringified into one `error` message on the
run. ENOSPC is retried per-file when it will just fail the whole plan
(waste of time + log noise); EBUSY is not retried at all when a brief
backoff would succeed against a transient lock.

**Fix plan:**

- Capture `err.code` in the per-file error path, write it to a new
  `error_code` column on `runs` (or a new structured field in the
  error log row).
- On ENOSPC: abort the run immediately with a `disk_full` state.
- On EBUSY: retry up to 3 times with 100/500/2000 ms backoff before
  failing the single file.

---

### STABILITY-M2 — Empty intermediate dirs after failed copy

**From:** v0.2.1 stability review (M2)
**Location:** `sync-executor.ts` copy prelude

`mkdirSync(recursive)` before `copyFile`. If the copy fails, the
intermediate directories stay on the destination. Cosmetic only —
next run sees them and fills them — but adds noise during failure
investigation.

**Fix plan:** on copy failure, walk back up from the destination path
and `rmdir` (non-recursive) each intermediate dir that is now empty
and was created by this run. Track "created by this run" in a set
during the copy loop.

---

### STABILITY-M5 — `vss-provider.ts` is exported but never called

**From:** v0.2.1 stability review (M5)
**Location:** `packages/core/src/vss/` + `sync-engine-service.ts`

Open-file backup is advertised as a feature ("Volume Shadow Copy for
locked files") and the provider itself is implemented. Nothing in
the sync pipeline ever invokes it. A file locked by another process
(a running database, Outlook, a game save) fails with EBUSY and the
user gets an unhelpful error.

**Fix plan:**

- In `SyncEngineService.executeSync`, if the source adapter is local
  AND the platform is Windows, allocate a VSS snapshot and pass the
  snapshot root as the scanner's `rootPath`.
- Ensure `deleteShadowCopy` runs in a `try/finally` around the whole
  run (the existing provider does this correctly in isolation).
- Add an e2e that writes a file, opens an exclusive file handle to
  it in the test, and asserts the sync succeeds (on Windows runners
  only).

---

### TEST-GAP-5 — Reverse-copy + encryption interaction untested

**From:** v0.2.1 test review
**Effort:** S (~2h)

The semantics are not even pinned down: if a `sync-two` job writes
a newer destination file back through the encryption layer to the
source, does the source-side file get **re-encrypted** with the same
key? The v0.2.1 ENGINE-B1 fix implemented the reverse copy but never
documented whether reverse copy is encryption-aware.

**Fix plan:** first add a test that pins the current behaviour.
Second, document it. Third, if the current behaviour is wrong, fix
it with a second test that asserts the corrected semantics.

---

### TEST-GAP-6 — Concurrent / overlapping runs of the same job

**From:** v0.2.1 test review

The v0.2.2 "silent job skip" pattern (emits `job:skipped` instead of
throwing) is unit-tested but not exercised at the filesystem level.
No test asserts that concurrent runs cannot clobber each other's
`.svtmp-<runId>` temp files or produce half-migrated states.

---

### TEST-GAP-7 — FilePathPolicy thin on Unicode / long paths / reserved names

**From:** v0.2.1 test review, overlaps with TEST-T2 fuzzing

The path-policy spec covers the obvious cases (traversal, absolute
requirement, null bytes) but not:

- Unicode normalisation attacks (NFC vs NFD equivalence)
- Windows reserved names (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`,
  `LPT1-9`) — an allowlist root of `C:\Users\me\Documents` + a file
  named `Documents\CON.txt` is a corner
- Long paths (>260 chars without `\\?\` prefix on Windows)
- Mixed slash directions (`C:/Users\me\Documents`)

TEST-T2 (property-based fuzzing) should land first and will probably
catch most of these automatically.

---

### TEST-T2 — Property-based fuzzing for FilePathPolicy + workflow schemas

**From:** v0.1.9 Phase 3 backlog
**Effort:** M (~4-6h)
**Tooling:** `@fast-check/vitest`

Generate random paths with Unicode, control chars, backslashes,
forward slashes, URL escapes; verify `resolveSafePath` either
accepts them (and the result is inside an allowed root via post-hoc
realpath assertion) or rejects them. Same for workflow step configs.

Expected finds: short-path (8.3) confusion, NFC/NFD issues, reserved-name
surfaces.

---

## LOW — still open

### SEC-L09 / SEC-L12 — Relay peer identity via ed25519

**Target:** v1.0.0 (multi-computer sync is still opt-in)

The v0.2.2 fail-closed fix for relay (SEC-L12 part 1) closed the
"server-not-ready fail-open" bug. The underlying design issue — any
peer with the shared auth token can register as any peerId — is
tracked as SEC-L09. Fix is per-peer ed25519 keypair, message signing
on the wire, and a `known_peers` table for first-use approval.

### SEC-L11 — `assertSafeExternalUrl` DNS-rebinding TOCTOU

**Target:** v0.3.0+

`dns.resolve()` happens once in the safety check, `fetch()` re-resolves
during the actual request. An attacker-controlled resolver could
return a public IP for validation and a private IP (`169.254.169.254`,
`127.0.0.1`) for the fetch. `redirect: 'error'` does not help because
the second resolution is on the original hostname, not a Location.

**Fix:** use an `undici` Agent with a custom `connect` function that
re-verifies the connected `remoteAddress` is not private.

### STABILITY-L1 — Wallclock `Date.now()` for run timestamps

**Target:** v1.0.0

`startedAt` / `finishedAt` can produce `finishedAt < startedAt` on
NTP skew or VM resume. Replace with `process.hrtime.bigint()` for
duration, wallclock only for display timestamps.

### STABILITY-L2 — `markAsFinished` + `logs.create` not transactional

**Target:** v1.0.0

Crash between the two leaves a run marked `Success` with no final
summary log. Fix: single `db.transaction(() => {...})()`.

### STABILITY-L4 — Scanner builds full `FileTree` in RAM

**Target:** v1.0.0

`Promise.all(tasks)` per subdir means 1 M files = 1 M `FileInfo`
objects held live. Unbounded memory pressure during large backups.
Fix: streaming scanner that emits entries incrementally; requires a
bigger refactor of the diff calculator which currently wants the
full tree.

### SEC-H3 cleanup — `_legacyDecryptApiKey` removal

**Target:** v0.3.0 (the JSDoc already says so)

The legacy scrypt-encrypted AI keys path is `@deprecated` since the
second wave of v0.2.0. Remove after v0.3.0, along with
`migrateAiKeysToKeytar`. Users who haven't opened the app since v0.1.9
will need to re-enter their AI keys — documented in the v0.3.0
upgrade notes.

### PERF-A1 — Bare `http.createServer` instead of Fastify (embedded case)

**Target:** (whenever) — not needed based on current perf measurements
**Effort:** L

Saves 5-8 MB from the packed service and 50-150 ms of startup per the
original Welle D estimates. Not worth the churn while the current
bundle is meeting the gzip budget. Re-evaluate when cold start creeps
back above 1.5 s on the Welle D baseline machine.

### PERF-A2 — Single-process IPC instead of HTTP loopback

**Target:** (whenever) — blocked on PERF-A1
**Effort:** XL

Eliminates the loopback port (attack surface shrinks to 0) and
removes all HTTP serialisation overhead. Requires rewiring
`useServiceApi.ts` from `fetch` to `ipcRenderer.invoke`. Only worth
doing if PERF-A1 doesn't get close enough to the startup target.

---

## Fixed since the v0.2.1 closing review

For completeness, the following items were open at the time of the
v0.2.1 closing review and are now closed. This is a pointer table —
full detail lives in the per-release notes.

| Finding                | Closed in                   | Commit    |
| ---------------------- | --------------------------- | --------- |
| FILE-POLICY-H1         | v0.2.2                      | `b751408` |
| SEC-M4                 | v0.2.2                      | `b751408` |
| SEC-M5                 | v0.2.2                      | `3ee2fba` |
| ENGINE-B2              | v0.2.3                      | `bca814f` |
| ENGINE-B3              | v0.2.2                      | `eb520a3` |
| ENGINE-B4              | v0.2.2                      | `eb520a3` |
| CI-M1                  | v0.2.2                      | `1337f67` |
| CI-L1                  | v0.2.2                      | `1337f67` |
| SEC-L12 (fail-closed)  | v0.2.2                      | `1337f67` |
| CODE-C4-GAP            | v0.2.2                      | `eb520a3` |
| TEST-B1                | v0.2.2                      | `eb520a3` |
| TEST-GAP-3             | v0.2.2                      | `eb520a3` |
| TEST-GAP-4             | v0.2.2                      | `eb520a3` |
| STABILITY-C1           | v0.2.2                      | `1229a25` |
| STABILITY-C2           | v0.2.2                      | `1229a25` |
| STABILITY-H1           | v0.2.3                      | `2ef0b53` |
| STABILITY-H2           | v0.2.3                      | `bca814f` |
| STABILITY-H3           | v0.2.3                      | `bca814f` |
| STABILITY-H4           | v0.2.3                      | `2ef0b53` |
| STABILITY-M3           | v0.2.3                      | `ea02409` |
| STABILITY-M4           | v0.2.3 (doc)                | `ea02409` |
| STABILITY-M6           | v0.2.3                      | `ea02409` |
| STABILITY-L3           | v0.2.3                      | `ea02409` |
| STABILITY-L5           | v0.2.3                      | `ea02409` |
| CODE-C1 / C2 / C3 / C4 | v0.2.0 2nd wave             | `acf6cee` |
| SEC-M2 (CSP)           | v0.2.0 2nd wave             | `acf6cee` |
| TEST-T3                | v0.2.0 2nd wave             | `acf6cee` |
| DOC-D1                 | v0.2.0 2nd wave             | `acf6cee` |
| FILE-POLICY-L1         | v0.2.2 (subsumed by H1 fix) | `b751408` |

---

## Still-open items by release target

| Release        | Items                                                                                                                                     |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **v0.3.0**     | SEC-M1 sandbox retest · SEC-H3 legacy decrypt removal · SEC-L11 DNS rebinding · STABILITY-M1/M2/M5 · TEST-GAP-1/2/5/6/7 · TEST-T2 fuzzing |
| **v1.0.0**     | SEC-M3 Argon2id · SEC-L09 ed25519 peer identity · STABILITY-L1/L2/L4                                                                      |
| **(whenever)** | PERF-A1 (Fastify → bare HTTP) · PERF-A2 (single-process IPC)                                                                              |

---

## Cross-references

- Historical v0.1.9 audit summary:
  [`../audit-v0.1.9/README.md`](../audit-v0.1.9/README.md)
- Historical v0.2.1 closing review (point-in-time, some items fixed
  since — check the inline status lines):
  [`../audit-v0.2.1/review-findings.md`](../audit-v0.2.1/review-findings.md)
- Phase 3 backlog (historical open-items list):
  [`../audit-v0.1.9/phase-3-backlog.md`](../audit-v0.1.9/phase-3-backlog.md)
- Release notes: [`../releases/v0.2.1.md`](../releases/v0.2.1.md),
  [`../releases/v0.2.2.md`](../releases/v0.2.2.md),
  [`../releases/v0.2.3.md`](../releases/v0.2.3.md)
- Architecture reference: [`../arc42.md`](../arc42.md) §11
- Product concept: [`../konzept.md`](../konzept.md) § "Bekannte offene Punkte"
- Decision records: [`../adr/`](../adr/)
- Dev conventions + hard rules: [`../../CLAUDE.md`](../../CLAUDE.md)
