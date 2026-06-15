# SyncVault — Reliability / Stability / Data-Integrity Review

**Date:** 2026-06-15
**Reviewer dimension:** Reliability / Stability / Data-Integrity (highest priority — backup tool)
**Scope:** core (sync engine, DB, adapters, undo, verification), service (Fastify, sync orchestration), app (Electron main)
**Method:** read-only review of `dist`-boundary source + specs; no build/test run.

---

## Executive summary

The codebase is in good shape on the previously-audited stability axes. I
verified each backlog item and they are **present and correctly implemented**:

| Backlog item                                                                              | Status                                                                                      |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| STABILITY-H1 (abort in copy AND delete loop)                                              | ✅ present — `sync-executor.ts:100-103, 189-192`                                            |
| before-quit calls `syncEngine.stop()` before `close()`                                    | ✅ present — `electron-main.ts:373-388`                                                     |
| orphan `running` sweep on start                                                           | ✅ present — `run-repository.ts:96-103`, called `sync-engine-service.ts:284`                |
| Undo restore: delete-vs-overwrite, 409 target-exists, EXDEV copyFile + best-effort unlink | ✅ present — `run-routes.ts:264-345`                                                        |
| SEC-M4 / A-1 canonical-path reuse in **routes**                                           | ✅ present — `photo-routes.ts:114-166`, `run-routes.ts:230-345`                             |
| per-file errors don't abort the run, not swallowed                                        | ✅ present — `sync-executor.ts:167-171`, `file-scanner.ts` routes through logger + callback |
| STABILITY-H4 (buffer flush on all exit paths)                                             | ✅ present — `sync-engine-service.ts:895-896, 990-991`                                      |
| atomic temp-file + rename                                                                 | ✅ present — `sync-executor.ts:145-156`                                                     |

The net-new findings below are mostly **medium/low**. The two that matter most
for a backup tool's "silent data loss is the worst outcome" rule are
**REL-01** (executor's per-file write loop is the one fs path that was NOT given
the A-1 canonical-path / re-validate treatment the routes got) and **REL-02**
(a copy failure _after_ the original was moved to undo-trash leaves the
destination missing that file with only a 30-day-expiry trash copy as backstop).

---

### [REL-01] Sync executor copy/delete loop uses un-revalidated joined paths (SEC-M4 / A-1 gap in the engine itself)

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/core/src/sync-engine/sync-executor.ts:118-156` (copy), `:195-204` (delete); roots validated once at `packages/service/src/services/sync-engine-service.ts:734-743`
- **Product impact:** {stable} — a symlink/junction planted inside the source or destination tree _during_ a run can redirect a write outside the allowlist; the routes were hardened against exactly this (A-1) but the engine's own write loop was not.
- **Problem:** `executeSync` validates `sourceRoot` + `destRoot` once via `resolveSafePath` before the run, then hands the _raw_ roots to the executor. The executor builds `readPath`/`writePath` with `join(root, relPath)` and calls `mkdir(dirname(writePath), {recursive:true})` + `rename(tmp, writePath)` + `rm(destPath)` **without re-validating the canonicalised target per file**. `mkdir(..., {recursive:true})` and `rename` follow symlinks/junctions; an attacker with local FS write (the same threat model the A-1 route fix addresses) can plant a junction at `destRoot/sub` between the pre-flight validation and the per-file op and redirect the write/delete outside the allowlist. The scanner ignores symlinks on the _read_ side (`file-scanner.ts:131`), which narrows but does not close the _write_ side — `mkdir -p` through a planted junction and `rename` into it are still reachable. CLAUDE.md's audit-A-1 rule ("use the canonical value for every downstream fs op AND re-validate after mkdir recursive") is honoured in `photo-routes.ts` but not in the engine, which is the higher-volume fs path.
- **Fix:** pass `allowedRoots` into `SyncExecutor` (constructor option) and, inside the copy/delete loop, after computing `writePath`/`destPath` and after the `mkdir(..., {recursive:true})`, call `resolveSafePath(writePath, { allowedRoots })` (and for reverse actions, the source write target) and use the returned canonical value for `rename`/`rm`. Mirror the `photo-routes.ts:151-160` "re-validate after mkdir" pattern exactly. Keep `allowedRoots` optional so existing unit-test call sites that pass none keep working (defense-in-depth, same posture as `LocalFsAdapter`).
- **Test:** real-sync e2e (extend `06-real-sync.spec.ts` / `08-filesystem-edge-cases.spec.ts`): create source+dest tmp dirs inside an allowlisted root, plant a junction `dest/escape -> <outside-root>`, queue a copy to `dest/escape/x.txt`, run the job via UI, assert the file did NOT appear outside the root and the run records a per-file error. Plus a core unit test in `sync-executor.spec.ts` asserting `execute()` with `allowedRoots` rejects a write whose canonical target escapes.

---

### [REL-02] Copy failure after undo-backup move leaves destination missing the file (non-atomic backup+overwrite)

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/core/src/sync-engine/sync-executor.ts:124-156` + `backupIfExists` `:283-309`
- **Product impact:** {stable} — for an overwrite action, the existing good destination file is `rename`d into undo-trash _first_; if the subsequent copy of the new content fails, the destination no longer has the file and the only copy is in `undo-trash` with a 30-day expiry.
- **Problem:** The order is: (1) `backupIfExists` `rename`s the current `writePath` into `undoDir/<runId>/<rel>` (line 300) and emits `undo-backup-created`; (2) `mkdir`; (3) `copyFile(readPath, tmpPath)` → `rename(tmpPath, writePath)`. If step 3 throws (source unreadable mid-run, dest volume full, permission flip), the catch cleans up `tmpPath`, records a per-file error, and continues. The destination is now **missing** the file that was there before the run started — it lives only in undo-trash. For a backup _destination_ this is usually recoverable on the next run (source still has it), but for a **sync-two reverse action** (`direction:'reverse'`, writePath = sourceRoot) the _source_ file was moved to trash and the copy-from-dest failed → the user's source-side file is gone from its location until a manual undo restore, and undo rows expire after 30 days (`sync-engine-service.ts:841`). The window is small but the loss is silent (per-file error in the log, run still reports Warning, not a hard stop).
- **Fix:** copy-to-tmp _before_ moving the existing file aside. Reorder to: `copyFile(readPath, tmpPath)` → (only on success) `backupIfExists(writePath)` → `rename(tmpPath, writePath)`. That way a copy failure aborts the file with the original still in place. The undo-backup move then happens only when the new content is already staged on the same volume and the final `rename` is the only remaining step. If the post-backup `rename` still fails, restore the backup (`rename(backupPath, writePath)`) before recording the error so the destination is never left empty.
- **Test:** `sync-executor.spec.ts` — overwrite action where `readPath` is made unreadable (chmod 000 / delete after plan) so `copyFile` throws; assert the original `writePath` content is unchanged on disk (NOT moved to trash) and the run records a per-file error. Repeat for a `direction:'reverse'` action asserting the source file survives.

---

### [REL-03] Sync run reports Success without ever verifying the destination on disk

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/core/src/sync-engine/sync-executor.ts:159-166` (counts `filesCopied++` immediately after `rename`), `packages/service/src/services/sync-engine-service.ts:938-942` (status derived from `errors.length` only); verification is a _separate_ manual route `verification-routes.ts:32`
- **Product impact:** {stable} — CLAUDE.md's load-bearing rule is "a sync that reports success but didn't actually copy the file is worse than a loud error." The run is marked `Success` purely on `copyFile`+`rename` not throwing; no post-write read-back/size/hash check confirms the bytes landed.
- **Problem:** `rename` returning without error is strong on a single volume, but the success status is computed from `result.errors.length` alone. There is no opt-in "verify after write" that re-stats or re-hashes the destination as part of the run. The `BackupVerifier` (full SHA-256 compare) exists but is only reachable via a manual `POST /jobs/:id/verify` and stores its report in an **in-memory** map, so it is not part of the run's recorded outcome and is lost on restart (see REL-06). A truncated copy caused by a buggy filesystem driver, an antivirus that silently quarantines the just-written file, or a network-mounted dest that lies about `rename` success would still record `Success`.
- **Fix:** add an opt-in per-job `verifyAfterWrite` option that, after each `rename`, re-`stat`s `writePath` and compares size against `action.fileInfo.size` (cheap, no re-hash) — on mismatch, push a per-file error so the run downgrades to Warning. A stronger `verifyHash` mode can reuse `BackupVerifier.verifyFile`. Default off for performance, but surface it prominently for backup-type jobs. This converts "silent success on a bad write" into a loud per-file error.
- **Test:** real-sync e2e — enable `verifyAfterWrite`, monkeypatch/inject a copy that writes truncated bytes, assert the run ends Warning with a per-file mismatch error and the UI shows it. Plus `sync-executor.spec.ts` unit asserting a size mismatch after rename produces a `file-error`.

---

### [REL-04] `runShutdownJobsWithDeadline` and concurrent `executeSync` both call `markAsFinished` on the same run (double-finalize / lost final status)

- **Severity:** low
- **Confidence:** medium
- **Location:** `packages/service/src/services/sync-engine-service.ts:448-460` (deadline abort path) vs `:902-942` (executeSync finalize)
- **Product impact:** {stable} — at shutdown a run can be marked `Cancelled` by the deadline loop and then have its `finished_at`/status partly rewritten by the executor's own finalize, or vice-versa; the recorded outcome is whichever write lands last.
- **Problem:** When the deadline hits, the loop calls `entry.abortController.abort()` then immediately `markAsFinished(Cancelled)` for each still-running job (lines 450-456). But `executeSync` for that same job is still awaiting `executor.execute()`; when it returns it runs through `flushFileLogBuffer()` and then `if (signal.aborted) { delete; return }` (line 902) — so in the normal case it correctly returns without re-finalizing. The gap: there is no synchronisation between the two writers, and the 200 ms grace (line 464) is best-effort. If `executor.execute()` happened to resolve _between_ the `abort()` and the executor's next abort-check such that `executeSync` reaches line 938 `markAsFinished(Success/Warning)` _after_ the deadline loop wrote `Cancelled`, the final status flips back to Success even though the run was force-aborted. `stop()` (line 491) has the same shape. It is a narrow timing window because the abort-check is at the top of each file iteration, but it is unguarded.
- **Fix:** make `markAsFinished` idempotent on already-terminal rows: `UPDATE runs SET status=?, finished_at=? WHERE id=? AND status='running'`. The executor's finalize then no-ops if the deadline path already marked it Cancelled, and the orphan sweep semantics are preserved. This is the cleanest single-point fix and also hardens REL-05.
- **Test:** `run-repository.spec.ts` — call `markAsFinished(id, Cancelled)` then `markAsFinished(id, Success)`; assert status stays `Cancelled`. Integration in `sync-engine-service.spec.ts` driving the deadline path concurrently with a completing run.

---

### [REL-05] `cancelJob` finalizes the run synchronously while the executor may still be writing files (status set before work stops)

- **Severity:** low
- **Confidence:** medium
- **Location:** `packages/service/src/services/sync-engine-service.ts:165-195`
- **Product impact:** {stable} — the run is recorded `Cancelled` and `job:finished` is emitted _immediately_ on the API call, but the executor only stops at the next file boundary, so up to one more file is copied/deleted after the run is reported finished.
- **Problem:** `cancelJob` calls `abort()` then synchronously `markAsFinished(Cancelled)` + emits `job:finished` (lines 181-194). The executor checks `signal?.aborted` at the _top_ of each loop iteration, so the file currently mid-copy completes and (for delete) one more `rm` may run before the loop notices. Meanwhile the UI has already been told the run is finished+cancelled. The undo/file-log buffers for that trailing file are flushed by `executeSync`'s abort-return (correct), so no log loss — but the recorded `files_copied`/`files_deleted` stats are **not** updated for work done after cancel (executeSync's `updateStats` at line 908 is skipped on the aborted path), so the run row under-reports what actually happened on disk. For a backup tool, the disk and the record disagree.
- **Fix:** either (a) let `executeSync` own the finalize on abort (have `cancelJob` only `abort()` + log the request, and let the aborted-return path in `executeSync` write the final `Cancelled` status + the real post-abort stats), or (b) keep the synchronous mark but update stats from the executor's partial `result` on the aborted-return path. Option (a) is more consistent with the in-code comment at lines 171-174 ("do NOT delete from runningJobs here — let executeSync handle cleanup") which already states the intent that executeSync owns cleanup — yet the status write was left in `cancelJob`, contradicting that comment. Aligning them removes the inconsistency.
- **Test:** integration — cancel a job mid-plan, then assert `files_copied` in the run row equals the number of files actually present in dest (not the pre-cancel snapshot). Real-sync e2e variant checking dest filesystem count == recorded count.

---

### [REL-06] Verification reports stored only in an unbounded in-memory map — lost on restart, grows forever

- **Severity:** low
- **Confidence:** high
- **Location:** `packages/service/src/routes/verification-routes.ts:13` (`const verificationReports = new Map<...>()`), populated `:63`, never evicted
- **Product impact:** {stable, perf} — a backup-verification result (the thing that proves the backup is intact) is not persisted: it vanishes on service restart and the map leaks one full report (every file's two hashes) per verify call for the process lifetime.
- **Problem:** `verifyRun` produces a `VerificationReport` containing `files: FileVerificationResult[]` (one entry per file, each with source+dest hash). It is stuck into a module-level `Map` keyed by runId and never removed. `GET /runs/:id/verification` reads it back, but after any restart the answer is 404 even though the run still exists in the DB. For a large backup the report can be many MB and it is held in heap indefinitely (no LRU, no expiry, no cap). This both loses durable evidence of backup integrity and is a slow memory leak in a long-running service.
- **Fix:** persist verification outcomes to the DB (a `verifications` table, or at minimum the summary counts + a capped sample of mismatches on the `runs` row), and drop the in-memory map or bound it (LRU + max entries). The summary (verified/mismatched/missing/errors counts) is small and belongs in durable storage so the Dashboard can show "last verified: green/red" across restarts.
- **Test:** integration — run verify, restart the server (new `createServer` on the same DB file), `GET /runs/:id/verification`, assert the report (or at least the summary) is still available. Plus a unit asserting the in-memory store is bounded.

---

### [REL-07] `resumeJob` executes the remaining plan against the _current_ job config, not the config captured at pause time

- **Severity:** low
- **Confidence:** high
- **Location:** `packages/service/src/services/sync-engine-service.ts:218-268` (resume) + `:1081-1082` (re-reads `job.source.path` / `job.destination.path`)
- **Product impact:** {stable} — if the user edits the job's source or destination path between pausing and resuming, the persisted remaining plan (relative paths computed against the OLD roots) is replayed against the NEW roots, copying files to the wrong place or reading from the wrong source.
- **Problem:** The remaining plan stored at pause (`markAsPaused`, JSON of `SyncPlan`) holds only _relative_ paths. On resume, `executeSyncResume` re-derives `sourceRoot`/`destRoot` from the live `job` row (lines 1081-1082). A PUT `/jobs/:id` between pause and resume (allowed — pause does not lock the job) changes those roots. The relative paths from the old diff are then joined onto the new roots, which can copy a half-finished plan into an unrelated destination. There is no guard that the job's roots/type are unchanged since the pause.
- **Fix:** snapshot the resolved `sourceRoot`/`destRoot` (and ideally `job.type` + `conflictStrategy`) into the persisted paused state alongside `remaining_plan`, and on resume either (a) use the snapshotted roots, or (b) compare them to the current job and refuse with a clear 409 ("job configuration changed since pause — start a fresh run") if they differ. Option (b) is safest for a backup tool.
- **Test:** integration — start a job, pause mid-plan, PUT a new destination path, resume; assert either the original destination is used or the resume is rejected, and that no files land in the new destination from the stale plan.

---

### [REL-08] SFTP `connect()` leaks the SSH client + handshake listeners when the handshake fails

- **Severity:** low
- **Confidence:** medium
- **Location:** `packages/core/src/adapters/sftp-adapter.ts:139-229`
- **Product impact:** {stable} — on a failed/rejected handshake (unknown host key, auth failure, network drop) the `SSHClient` socket and its `ready`/`error` listeners are never torn down because the rejection path does not call `disconnect()`/`end()`.
- **Problem:** `connect()` attaches `.on('ready')` and `.on('error')` and rejects the promise on error, but never calls `this.sshClient.end()` on the failure path. Callers that `await connect()` and catch the rejection have no signal that they must also call `disconnect()` (and `disconnect()` is only documented for the success path). Repeated failed connects (e.g. a scheduled job pointing at a host whose key was rotated → `HostKeyChangedError` every tick) accumulate half-open ssh2 clients and their socket handles. Lower impact today because the adapters are **not wired into the sync engine** (`job-routes.ts:32-46` rejects non-local jobs), so this is reachable only via the test-connection routes — but it is a latent leak for when adapters are wired.
- **Fix:** in the `connect()` promise, on both the `error` path and the `sftp()`-callback error path, call `this.sshClient.end()` before `reject(...)`. Mirror the same for FTP/S3/OneDrive adapters' connect failure paths. Add a `removeAllListeners()` on teardown to avoid listener accumulation across retries on a reused instance.
- **Test:** `sftp-adapter.spec.ts` — mock a handshake that emits `error`; assert `end()` was called and no `ready`/`error` listeners remain on the client after the rejection.

---

### [REL-09] FAT32 (2 s mtime granularity) destinations re-copy every file every run unless the user knows to set `source-wins`

- **Severity:** low
- **Confidence:** high
- **Location:** `packages/core/src/sync-engine/diff-calculator.ts:95-98` (`MTIME_TOLERANCE_MS = 1_000`)
- **Product impact:** {perf, stable} — the comment itself acknowledges FAT32's 2 s rounding is not covered, so a backup to a FAT32 USB stick or SD card re-copies unchanged files every run (throughput loss) and, in sync-two, can mis-fire the reverse path on a 2 s mtime jitter.
- **Problem:** The tolerance is 1000 ms with size-equality as the guard. FAT32 rounds mtime to 2 s, so a file whose source mtime is `X` and FAT32-dest mtime is `X+1.4s` (within FAT rounding) has `|Δ| > 1000` → treated as modified → re-copied. The mitigation ("set conflictStrategy to source-wins") is buried in a code comment and is not surfaced to the prosumer user the product targets. Re-copying everything also re-triggers the undo-backup move for every file (REL-02 exposure ×N) and floods the logs.
- **Fix:** raise the tolerance to 2000 ms (covers FAT32) — the comment says the only blocker is regenerating diff-calculator fixtures, which is cheap and worth it; OR detect the destination filesystem granularity and pick the tolerance dynamically; OR at minimum surface a UI hint when a job's destination is on a FAT volume. Per the "easy to use" rule, the user should never have to know what `source-wins` means to back up to a USB stick.
- **Test:** `diff-calculator.spec.ts` — source mtime `X`, dest mtime `X+1500ms`, equal size → assert `toSkip` (not `toCopy`) at the 2 s tolerance.

---

### [REL-10] `LocalFsAdapter.write` is non-atomic (truncate-in-place) — unlike the executor's temp+rename

- **Severity:** low
- **Confidence:** high
- **Location:** `packages/core/src/adapters/local-fs-adapter.ts:75-80`
- **Product impact:** {stable} — `writeFile(safePath, content)` truncates and rewrites in place, so a crash mid-write leaves a truncated file; this contradicts the STABILITY-C2 atomic temp+rename guarantee the sync executor carefully implements.
- **Problem:** The executor (the primary sync path) uses temp+rename (`sync-executor.ts:145-148`). But `LocalFsAdapter.write` — used by the workflow executor copy/move operations and any future adapter-wired sync — does a direct `writeFile`, which opens with `O_TRUNC`. A power loss between truncate and full write yields a zero-or-partial-length file at the real destination. The two write paths in the same codebase solve the same problem inconsistently (CLAUDE.md global rule: "wenn zwei Codestellen dasselbe Problem unterschiedlich lösen, eine angleichen").
- **Fix:** make `LocalFsAdapter.write` use the same temp+rename dance: write to `safePath + '.svtmp-<rand>'`, then `rename` into place, with best-effort tmp cleanup on failure. Factor the temp+rename helper out of `SyncExecutor` into a shared core util so both paths share one implementation.
- **Test:** `local-fs-adapter.spec.ts` — assert that during `write`, no partial file is observable at the final path (e.g. inject a failure after tmp write but before rename and assert the original/empty state, never a truncated target).

---

### [REL-11] `verifyFile` returns `status:'error'` when the SOURCE is missing — indistinguishable from a real read error, and never flags dest-only orphans

- **Severity:** info
- **Confidence:** high
- **Location:** `packages/core/src/verification/backup-verifier.ts:125-177`
- **Product impact:** {stable} — verification walks only the source tree (`collectFiles(sourceRoot)`), so a file that exists in the destination but NOT in source is never examined, and a transient source-read failure is reported as `'error'` with no detail.
- **Problem:** Two minor correctness gaps: (1) the report iterates source files only (line 71), so it cannot detect extra/stale files in the backup destination (relevant for sync-one mirror jobs where orphans should have been deleted). (2) `verifyFile` collapses "source vanished mid-verify" into the generic `'error'` bucket with no message, making a flaky verification hard to diagnose. Neither is data loss, but for a tool whose verification is the integrity proof, the report is weaker than it looks.
- **Fix:** (1) optionally also walk the destination tree and flag dest-only files as a distinct `'orphan'` status for mirror jobs; (2) keep the error message (already redacted at the route layer) attached to the result so the report explains _why_ a file errored.
- **Test:** `backup-verifier.spec.ts` — dest-only file present → assert it is surfaced (orphan) for a mirror verification; source unreadable mid-run → assert a descriptive error result.

---

## Verified-OK (no action needed)

- **Abort in both loops** (`sync-executor.ts:100-103, 189-192`) — correct; delete loop also gated by `!cancelled` at `:186`.
- **Atomic temp+rename for the happy path** (`:145-156`) with tmp cleanup on failure — correct (but see REL-02 for the backup-ordering edge and REL-01 for path re-validation).
- **before-quit order** (`electron-main.ts:363-388`): shutdown jobs → `syncEngine.stop()` → `await close()` with deadlines — correct; deadlines prevent quit hang.
- **Orphan sweep** runs first in `start()` (`sync-engine-service.ts:284`) before scheduler arms — correct ordering; sweep SQL targets `status='running'`.
- **Undo restore**: 409 on delete+target-exists (`run-routes.ts:264-277`), overwrite-undo intentionally overwrites, EXDEV copyFile + best-effort unlink, DB row deleted only after fs success (`:342-345`) — all correct, and canonical paths reused (A-1).
- **STABILITY-H4 buffer flushing** on every exit path of `executeSync`/`executeSyncResume` including catch and abort — correct.
- **DB durability** (`database.ts:225-240`): WAL + `synchronous=NORMAL` is the documented safe-with-WAL setting; reasoned trade-off for metadata (file data durability comes from temp+rename, not SQLite). FK cascade + busy_timeout sound.
- **Path policy** (`file-path-policy.ts`): `resolveSafePath` does lexical resolve + `realpathSync` symlink deref + denylist + allowlist; `dereferenceSymlinks` never throws and walks to the longest existing ancestor — robust. (REL-01 is about callers not _reusing_ its return in the engine, not about the function itself.)
- **Scanner error handling** (`file-scanner.ts`): readdir/stat/hash errors routed through StructuredLogger + optional `onError` callback, never silently dropped; symlinks ignored on read.
- **`runningJobs` dedup**: silent-skip on already-running (`runJob:140-145`) with a `createSkipped` audit row — correct.
- **WS auth fail-closed** (`ws-routes.ts:104-114`): rejects on missing server token, timing-safe compare; client set cleaned on close/error — no obvious socket leak.
- **Scheduler teardown** (`job-scheduler.ts:84-106`): cron tasks stopped, watchers closed, debounce timers cleared on stop and removeJob — no leak.
- **Per-file errors** never abort the run and are recorded (`sync-executor.ts:167-171`); run downgrades to Warning via `errors.length` (`sync-engine-service.ts:938`).

---

## Findings table (severity-sorted)

| ID     | Severity | Title                                                                                                  |
| ------ | -------- | ------------------------------------------------------------------------------------------------------ |
| REL-01 | medium   | Sync executor copy/delete loop uses un-revalidated joined paths (A-1 gap in the engine)                |
| REL-02 | medium   | Copy failure after undo-backup move leaves destination missing the file (non-atomic backup+overwrite)  |
| REL-03 | medium   | Sync run reports Success without verifying the destination on disk                                     |
| REL-04 | low      | `runShutdownJobsWithDeadline`/`stop` and `executeSync` both call `markAsFinished` (double-finalize)    |
| REL-05 | low      | `cancelJob` finalizes run synchronously while executor may still write; post-cancel stats not recorded |
| REL-06 | low      | Verification reports in unbounded in-memory map — lost on restart, grows forever                       |
| REL-07 | low      | `resumeJob` replays stale plan against current (possibly edited) job roots                             |
| REL-08 | low      | SFTP `connect()` leaks SSH client + listeners on handshake failure                                     |
| REL-09 | low      | FAT32 2 s mtime granularity re-copies every file every run unless user sets `source-wins`              |
| REL-10 | low      | `LocalFsAdapter.write` is non-atomic (truncate-in-place), inconsistent with executor                   |
| REL-11 | info     | `verifyFile` source-only walk + error-bucket collapse weakens the integrity report                     |
