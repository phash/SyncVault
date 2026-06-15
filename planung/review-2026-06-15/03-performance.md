# SyncVault Performance Review — 2026-06-15

**Reviewer:** Senior performance auditor (read-only pass)
**Scope:** PERFORMANCE across `core`, `service`, `app`.
**Baseline:** `planung/audit-v0.1.9/welle-d-report.md` (282 KB gzip total, 97.79 KB main entry, xyflow 8.5% headroom; cold-start/nav numbers never collected on Windows — see START-04).
**Method:** Direct read of core hot paths (scanner, executor, diff, verifier, crypto, adapters, photo-organizer, pack) + three parallel sub-audits (DB layer, React renderer, Electron startup/bundle). Nothing was modified.

## Executive summary

The 2026-05 perf audit already closed the worst DB and progress-fanout problems (WAL pragmas, `createMany` transactions, `ProgressThrottle`, run/undo pagination). What remains splits into three buckets:

1. **Throughput cliffs in the sync engine itself** — the executor copies files **strictly serially** (`await copyFile` one at a time), so a backup of 50k small files pays full per-file syscall latency in series and never saturates the disk; the scanner hashes via **whole-file `readFile`** (OOM on a multi-GB file) while the verifier already streams; and the recursive scanner fans out with **unbounded `Promise.all`** (fd/handle exhaustion on a deep tree). These are the findings that most directly violate "throughput limited by disk not the engine."

2. **Unbounded memory** — STABILITY-L4 confirmed: both source and dest trees are held **entirely in RAM** as `Map`s before the diff runs; on a 1M-file tree that is hundreds of MB of live `FileInfo` objects plus the full `SyncPlan` array. The remote adapters' `read()/write()` interface is **whole-file `Buffer`** by contract (S3/FTP/SFTP/OneDrive), and `pack.ts` buffers each file fully into the tar stream.

3. **Renderer jank on realistic data** — two unbounded lists (UndoPage, Dashboard activity feed with an O(runs×jobs) `.find` per row), per-cell `Intl` formatter construction, per-page WebSocket connections that re-render the whole page tree on every progress event, and an unvirtualized compare-tree that freezes on folder expand.

Highest-priority fixes, in order: **PERF-01** (serial copy loop), **PERF-02** (whole-file hash in scanner), **PERF-03** (scanner unbounded fan-out), **PERF-04 / STABILITY-L4** (whole-tree in RAM), **UI-01/UI-02** (unbounded renderer lists), **UI-04** (WS render storm).

---

## CORE — sync engine throughput & memory

### [PERF-01] Sync executor copies files strictly serially — never saturates the disk

- **Severity:** high
- **Confidence:** high
- **Location:** `packages/core/src/sync-engine/sync-executor.ts:96-182` (copy loop) and `:187-224` (delete loop)
- **Product impact:** {perf} The copy loop `await`s one `copyFile` + `mkdir` + optional `stat`/`rename` per file before starting the next. For a backup of N small files this is N × (per-file syscall + I/O latency) **in series** — the dominant cost in a typical "back up my Documents folder" run (lots of small files). With ~1 ms effective per-file overhead, 50k files ≈ 50 s of pure serialization on top of the bytes; a concurrency of 4–8 typically yields a 3–6× wall-clock improvement on SSD/NVMe because the OS overlaps metadata ops and DMA. This is the single biggest gap against "throughput limited by disk not the engine."
- **Problem:** No concurrency. Each iteration does `await mkdir(...)`, `await copyFile(...)`, `await rename(...)` sequentially; the next file cannot start until the current one's `rename` resolves. The disk queue depth is effectively 1.
- **Fix:** Process `plan.toCopy` through a bounded worker pool (e.g. a small `p-limit`-style semaphore, concurrency 4–8, configurable). Preserve ordering only where it matters (it doesn't for independent files). Keep the existing per-file try/catch, the `.svtmp-<runId>` atomic rename, the abort/pause checks (check `signal?.aborted` before dispatching each task), and emit progress from each completed task. Deletes can stay serial or use a smaller pool. The `bytesCopied`/`filesCopied` counters must become atomic increments inside the task. Make concurrency a `SyncExecutorOptions` field defaulting to e.g. 4 so it is tunable and testable.
- **Test:** Real-sync e2e (`packages/app/e2e` real-sync helper) with 5,000 small files; assert wall-clock drops materially vs serial and that destination byte-for-byte matches. Unit test in `sync-executor.spec.ts`: a plan of N copies with an instrumented fake fs that records max in-flight concurrency == the configured limit, and that abort still stops at a task boundary (extend the existing `AbortSignal (STABILITY-H1)` describe block — ABI guard rules in CLAUDE.md require the abort + reverse-direction guarantees survive any executor change).

### [PERF-02] Scanner hashes via whole-file `readFile` — OOM on a large file, while the verifier already streams

- **Severity:** high
- **Confidence:** high
- **Location:** `packages/core/src/sync-engine/file-scanner.ts:232-235` (`computeFileHash` → `await readFile(filePath)` then `createHash`)
- **Product impact:** {stable, perf} `readFile` loads the entire file into a single `Buffer` before hashing. A 4 GB video or disk image allocates 4 GB of RSS in one shot — over Node's default ~2 GB buffer/string ceiling this throws `ERR_FS_FILE_TOO_LARGE` outright, and below it spikes RSS by the full file size per concurrent hash. For a backup-verification job (`computeHash: true`) over a media library this is a hard memory cliff. Inconsistency: `backup-verifier.ts:213-230` already does the right thing with `createReadStream` + incremental `hash.update`.
- **Problem:** Whole-file buffering for a streamable operation.
- **Fix:** Mirror the verifier: `createReadStream(filePath)` piped into `createHash('sha256')`, resolve on `end`. Constant memory regardless of file size. (Same root cause in `photo-organizer.ts:134-137` — PERF-07.)
- **Test:** Hash a 3 GB sparse/fixture file with `computeHash: true`; assert peak RSS stays flat (a few MB) vs the file size, and the digest equals the streamed verifier digest for the same bytes. Add to `file-scanner.spec.ts`.

### [PERF-03] Scanner recurses with unbounded `Promise.all` — fd / handle exhaustion on wide or deep trees

- **Severity:** high
- **Confidence:** high
- **Location:** `packages/core/src/sync-engine/file-scanner.ts:114-134` (`walkDirectory` pushes every child into `tasks` and `await Promise.all(tasks)`); `:177-192` each `processFile` may open a file handle for hashing
- **Product impact:** {stable, perf} `walkDirectory` issues `readdir`/`stat` for **all** entries in **all** directories concurrently with no cap — the recursion expands the entire tree into simultaneously-pending promises. On a tree with tens of thousands of files this opens thousands of concurrent `stat`/`open` operations; combined with PERF-02's `readFile` (when hashing) it can blow the OS file-descriptor limit (`EMFILE`) and thrash the disk with random I/O instead of sequential, _reducing_ throughput. The "scan both source and dest" path (`sync-engine-service.ts:759,777`) doubles it.
- **Problem:** No concurrency bound on the fan-out; effective parallelism = tree size.
- **Fix:** Bound the walk with a shared semaphore (concurrency ~32–64 for stat-only, lower when hashing). Either gate each `processFile`/`walkDirectory` task through the limiter, or switch to an explicit queue/`for await ... readdir` with a worker pool. Keep `onError` semantics. This also makes memory growth incremental rather than all-at-once.
- **Test:** Scan a synthetic tree of 50k files across 5k dirs; assert it completes without `EMFILE` and that max concurrent open handles stays under the configured cap (instrument via a wrapped fs). `file-scanner.spec.ts`.

### [PERF-04 / STABILITY-L4] Entire source AND dest file trees held in RAM before diff — unbounded memory

- **Severity:** high
- **Confidence:** high
- **Location:** `packages/core/src/sync-engine/file-scanner.ts:81-84` (`result: FileTree = new Map()` accumulates every file); consumed in `sync-engine-service.ts:759` (`sourceTree`), `:776-783` (`destTree`), `:791` (`diffCalc.calculate(sourceTree, destTree, ...)`); plan arrays built in `diff-calculator.ts:31-63`
- **Product impact:** {stable} Confirms the known STABILITY-L4 backlog item. Both trees are fully materialized as `Map<string, FileInfo>` and held simultaneously, then the `SyncPlan` adds parallel arrays of action objects. Each `FileInfo` is ~100–200 B with its key string; a 1M-file backup → ~200–400 MB of live objects for the maps **plus** the plan arrays, all resident at once. For the prosumer target this is fine at 10k–100k files but degrades badly toward 1M and risks OOM in the embedded Node service (shared heap with Fastify). The diff (`diff-calculator.ts:39-61`) also requires both maps complete before it can start, so there is zero overlap between scan and execute.
- **Problem:** Batch architecture — scan-all → diff-all → execute-all. Peak memory = |source| + |dest| + |plan|.
- **Fix:** This is a real architectural change; scope it deliberately (the brief flags it as known/deferred). Options, smallest first: (a) cap and document a supported file-count ceiling and surface a warning past it; (b) stream the diff — sort both sides by relative path (or scan dest into the map, then stream source entries, emitting copy/skip actions and deleting matched dest keys, so only one full tree + a delta is resident); (c) full streaming pipeline (scan → diff → execute as a bounded queue) which also unlocks PERF-01's concurrency naturally. Do NOT attempt this in the same PR as PERF-01/02/03 — land those first, then revisit L4 with a target file-count in the spec.
- **Test:** Scan-and-diff a 500k-entry synthetic tree; record peak RSS. After a streaming diff, peak RSS should track one tree + delta, not two trees + plan. Add a memory-ceiling regression to the core test suite.

### [PERF-05] BackupVerifier hashes serially and hashes the source file twice on the missing-dest path

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/core/src/verification/backup-verifier.ts:84-116` (serial `for` loop, one `verifyFile` awaited at a time); `:142` then `:151` (source hashed again); `collectFiles` `:186-208` builds the full relative-path array in RAM
- **Product impact:** {perf} Verification re-reads and SHA-256-hashes **every byte of both source and dest** strictly serially (`backup-verifier.ts:151-152` hashes source then dest, each via a full stream read). For a 100 GB backup that is 200 GB of sequential reads with disk queue depth 1 and no overlap — verification of a large backup takes far longer than necessary. Hashing is CPU+I/O bound and parallelizes well across files. Minor: on the `missing` branch the source is hashed at `:142` and, if dest existed, would be hashed again at `:151` (not double on the same path, but `verifyFile` always hashes source fresh even when a prior call could have cached it). `collectFiles` also holds the entire path list in memory (same class as L4 but verify-only).
- **Problem:** Serial verification loop; no file-level concurrency.
- **Fix:** Run `verifyFile` through a bounded pool (concurrency 4–8) like PERF-01, accumulating results; keep progress emission per completed file. Streaming hash is already correct here.
- **Test:** Verify a 2,000-file fixture; assert wall-clock scales with concurrency and report counts are unchanged. `backup-verifier.spec.ts`.

### [PERF-06] Adapter interface forces whole-file `Buffer` for all remote backends (S3/FTP/SFTP/OneDrive)

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/core/src/adapters/file-system-adapter.ts` (`read(): Promise<Buffer>` / `write(content: Buffer)`); implementations: `s3-adapter.ts:113-153` (`transformToByteArray()` + `PutObjectCommand{Body: content}`), `sftp-adapter.ts:264-289` (`Buffer.concat(chunks)`), `ftp-adapter.ts:59-83` (`Buffer.concat(chunks)`), `local-fs-adapter.ts:70-80`
- **Product impact:** {stable, perf} Every adapter `read()` collects the entire object/file into one `Buffer` and `write()` takes one `Buffer`. A remote sync of a 4 GB file allocates 4 GB before transfer and risks the same `ERR_FS_FILE_TOO_LARGE`/OOM as PERF-02. **Mitigating context:** the _active_ local-to-local executor path uses `copyFile` (streaming, fine) and these adapters are currently only reachable via remote sync / workflow paths that are not yet wired into the main executor (`sync-engine-service.ts:705-718` rejects non-local with "Only local-to-local sync is currently supported"). So the cliff is latent, not on today's hot path — but it is baked into the interface and will bite the moment remote sync ships.
- **Problem:** The `FileSystemAdapter` contract is buffer-in/buffer-out, precluding streaming by design.
- **Fix:** When remote sync is implemented, add streaming methods to the interface (`createReadStream(path): Readable` / `writeStream(path, Readable)`), and have the executor pipe source→dest. S3 supports `Upload` (multipart) from a stream; ssh2/basic-ftp already expose streams (the SFTP/FTP adapters collect streams into buffers purely to satisfy the buffer contract). Defer until remote sync is on the roadmap; flag in the interface doc now.
- **Test:** Stream a 1 GB object through each adapter; assert flat RSS. Adapter-level integration tests.

### [PERF-07] PhotoOrganizer reads each image fully into RAM for hashing (whole-file `readFile`)

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/core/src/photo-sync/photo-organizer.ts:134-137` (`hashFile` → `readFile` then `createHash`), called per image at `:106`; the whole `organize` loop is serial (`:83-127`)
- **Product impact:** {perf, stable} Same whole-file-buffer cliff as PERF-02, on a path that runs over a photo library — RAW/`.cr2`/`.nef` files are routinely 30–80 MB each, and the loop reads each fully into a `Buffer` to hash for duplicate detection. Serial too, so a 10k-photo import is 10k sequential `readExif` + `readFile`-and-hash round trips with queue depth 1. The plan it returns (`moves`/`duplicates`/`noExif`) is also fully materialized (feeds the unvirtualized UI-08 table).
- **Problem:** Whole-file `readFile` + serial loop.
- **Fix:** Stream the hash (`createReadStream` + `createHash`) like the verifier; run the per-file work through a bounded pool. EXIF read already only needs the file header — verify `exif-reader.ts` doesn't itself `readFile` the whole image (if it does, read only the leading bytes).
- **Test:** Organize a 1,000-file fixture with large images; assert flat RSS and faster wall-clock with concurrency. `photo-organizer.spec.ts`.

### [PERF-08] `pack.ts` buffers each file fully into the tar stream with no backpressure

- **Severity:** low
- **Confidence:** medium
- **Location:** `packages/core/src/workflow/operations/pack.ts:64-92` (`writeTarEntries`: `const content = await fsp.readFile(filePath); output.write(content)`)
- **Product impact:** {perf, stable} Each archived file is read fully into a `Buffer` (`:78`) then `output.write(content)` (`:79`) onto a `PassThrough` without awaiting drain. For a workflow `pack` step over large files this both spikes RSS by the file size and ignores backpressure — `PassThrough` will buffer unbounded if the gzip/brotli compressor is slower than the reads, growing heap until the archive finishes. The serial loop is fine for archiving (order matters in tar), but the per-file buffering is the issue.
- **Problem:** Whole-file read + unbounded `PassThrough.write` (no drain await).
- **Fix:** For each entry, write the 512-byte header, then `pipeline(createReadStream(filePath), output, { end: false })` (or pump chunks honoring the `write()` return value / `drain` event), then the padding. Keeps memory flat and applies backpressure from the compressor.
- **Test:** Pack a directory containing a 1 GB file; assert peak RSS stays bounded. `pack.spec.ts`.

### [PERF-09] CryptoProvider encrypt/decrypt operate on whole buffers (latent, paired with adapter buffering)

- **Severity:** info
- **Confidence:** high
- **Location:** `packages/core/src/encryption/crypto-provider.ts:49-94` (`encrypt`/`decrypt` take and return full `Buffer`); `Buffer.concat([cipher.update(input), cipher.final()])` at `:59`, `:87`
- **Product impact:** {perf} The crypto API is buffer-in/buffer-out, so encrypted backups would double the PERF-06 memory cost (plaintext + ciphertext both resident). Not on today's hot path (encryption isn't wired into the local executor). `pbkdf2Sync` at 100k iterations (`:129-137`) is correctly per-file-salt but is synchronous — if encryption ever runs inside the embedded service it blocks the event loop ~tens of ms per derivation; prefer `pbkdf2` (async) or a worker. Flag for when encryption ships.
- **Problem:** Whole-buffer crypto + sync KDF.
- **Fix:** When encryption is added to the sync path, expose `createCipheriv`/`createDecipheriv` as transform streams the executor can pipe through, and move PBKDF2 off the main thread. Defer.
- **Test:** N/A until wired in.

---

## SERVICE — startup, DB, IPC

(DB and startup detail audited in depth; full per-finding blocks below were produced by focused sub-audits and verified against source.)

### [START-01] `ssh2` + `exifreader` eagerly loaded into the Electron main process via core barrel re-exports

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/core/src/adapters/index.ts:12-13` (re-exports `HostKey*Error` from `./sftp-adapter.js`) → `sftp-adapter.ts:6` (`import { Client } from 'ssh2'`); `packages/core/src/index.ts:57` (re-export `ExifReader`) → `photo-sync/exif-reader.ts:6` (`import ExifReaderLib from 'exifreader'`)
- **Product impact:** {perf} `electron-main.ts` `await import('@syncvault/service')` statically pulls the full `@syncvault/core` barrel. `createAdapter` correctly lazy-loads s3/sftp/ftp/onedrive (aws-sdk's ~1.25 s require cost stays off the path — good), but the barrel's error-class re-exports force `sftp-adapter.js` to evaluate eagerly, dragging `import 'ssh2'` (~52 ms) and `exifreader` (~9 ms) ≈ **60 ms** onto cold-start before the DB even opens. Pure dead weight for the common local-sync user.
- **Problem:** Barrel re-exports of error classes / `ExifReader` force their heavy-import modules to load eagerly.
- **Fix:** Move `HostKey*Error` (and the type-only `StructuredLogger`) into a dependency-free `adapters/host-key-errors.ts` and re-export from there so `adapters/index.ts` no longer pulls `sftp-adapter.js`. Make `exif-reader.ts` lazy-`import('exifreader')` inside the read method, or drop `ExifReader`/`PhotoOrganizer` from the top-level core barrel and import them from sub-paths where used.
- **Test:** Cold-start median via `05-performance.spec.ts` on Windows with the real service path (see START-04); or a module-load-delta assertion.

### [START-02] Renderer first paint serialized behind `waitReady()` AND a full `/api/settings` round-trip

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/app/src/renderer/main.tsx:34-95` (`bootstrap()`): `await waitReady()` (L39) → `await applySavedLanguage()` (L70, does its own `fetch('/api/settings')`) → `createRoot().render()` (L75-82)
- **Product impact:** {perf} React does not mount until the embedded service is fully ready (DB open + 7 migrations + keytar migration + route registration + `listen()`) **and** a second serialized `/api/settings` HTTP round-trip completes. The inline `#splash` keeps the first _frame_ cheap (no white flash — good), but time-to-interactive is gated on the full service boot plus an extra serial fetch.
- **Problem:** Sequential `waitReady()` → `applySavedLanguage()` → mount instead of parallel.
- **Fix:** Mount React immediately with the default locale (splash still visible); run `applySavedLanguage()` and `waitReady()` concurrently (`Promise.all`) and apply the language post-mount via `i18n.changeLanguage`. The settings fetch already tolerates a not-yet-ready service (falls back to `de`).
- **Test:** `05-performance.spec.ts` `appShellMs` before/after; assert `/api/settings` is not on the critical path.

### [START-03] AI-key keytar migration awaited inside `createServer()` on every boot

- **Severity:** low
- **Confidence:** high
- **Location:** `packages/service/src/server.ts:230-247` (`await migrateAiKeysToKeytar(...)`)
- **Product impact:** {perf} `createServer()` (which the renderer bootstrap depends on) blocks on an OS-keyring migration every boot. It's a no-op after first run but still does DB reads per provider key + at least one keyring round-trip; cold libsecret/Credential Manager calls can be slow.
- **Fix:** Gate on a one-time settings/schema flag so the 2nd+ boot skips the keyring entirely, or kick the migration off after `listen()` resolves rather than before `createServer` returns (AI routes already tolerate a brief null-key window).
- **Test:** Time the 2nd-boot `createServer` on a populated DB; assert zero keytar calls on the migrated path.

### [START-04] Cold-start perf spec stubs the real service (`SYNCVAULT_E2E`) — startup cost is invisible to the gate

- **Severity:** low
- **Confidence:** high
- **Location:** `packages/app/src/main/electron-main.ts:47` (`if (process.env['SYNCVAULT_E2E'] === '1') return { success: true }`) vs `05-performance.spec.ts:78,192` (launches with `SYNCVAULT_E2E: '1'` + fetch mock)
- **Product impact:** {perf} The one automated cold-start benchmark launches with the embedded service stubbed out and a mocked fetch — it never opens the DB, runs migrations, or loads ssh2/exifreader (START-01). The 1.5 s target is measured against a stub; the spec's actual ceiling is a 15 s tripwire. START-01/02/03 regressions cannot be caught by this gate.
- **Fix:** Add a second, non-mocked cold-start measurement (real embedded service, real DB in a tmp `--user-data-dir`, no `SYNCVAULT_E2E`) asserting `< 1500 ms` on Windows; or document that the 1.5 s number must be measured manually.
- **Test:** New `launchMeasured()` variant without the E2E stub; assert `total.median < 1500` on Windows.

### [DB-01] `findLatestByJobIdAndStatus` does a residual status filter — missing `(job_id, status, started_at)` index

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/core/src/db/repositories/run-repository.ts:78-85`; indices at `packages/core/src/db/database.ts:138-139`
- **Product impact:** {perf} `WHERE job_id=? AND status=? ORDER BY started_at DESC LIMIT 1` can use `idx_runs_job_started(job_id, started_at)` for the job+order but applies `status` as a row-by-row residual filter. Finding the latest _running/paused_ run for a job with thousands of _success_ runs walks every run for that job newest-first until a status match — O(runs-per-job), on the hot resume/scheduler path (`sync-engine-service.ts:234`).
- **Fix:** Add `CREATE INDEX IF NOT EXISTS idx_runs_job_status_started ON runs(job_id, status, started_at DESC)` in a new migration (V8). Keep `idx_runs_job_started` for the un-statused `findByJobId`.
- **Test:** Seed 1 job with 50k `success` + 1 `running`; `EXPLAIN QUERY PLAN` should show `SEARCH ... USING INDEX idx_runs_job_status_started` and the call becomes a single seek.

### [DB-02] OFFSET-based pagination degrades on deep pages of the unbounded runs/logs/undo tables

- **Severity:** medium
- **Confidence:** high
- **Location:** `run-repository.ts:41-48,69-76`; `log-repository.ts:44-52`; `undo-repository.ts:46-52`
- **Product impact:** {perf} `LIMIT ? OFFSET ?` makes SQLite generate-and-discard the first N rows; page K costs O(K·pageSize) reads even with the right index. `runs`/`logs` grow unbounded (one log row per copied file). Deep paging into a 100k-row log (page 400 = skip 80k) re-walks 80k index entries per request.
- **Fix:** Offer keyset pagination for the high-volume log/run views: opaque cursor (`timestamp,id` / `started_at,id`), `WHERE ... AND (timestamp, id) > (?, ?) ORDER BY ... LIMIT ?`. Covering indices already support it with no discard. Keep OFFSET for bounded tables (jobs/settings). Additive; existing callers unaffected.
- **Test:** Seed 200k logs for one run; bench `findByRunId(limit:200, offset:180000)` (OFFSET, grows linearly) vs keyset at the same depth (flat).

### [DB-03] Unbounded no-arg `findAll` / `findByRunId` branches can materialize a whole growing table

- **Severity:** medium
- **Confidence:** medium
- **Location:** `undo-repository.ts:38-44` (no-options: `SELECT * FROM undo_items ORDER BY expires_at` — no LIMIT); `log-repository.ts:36-42` (no-options: all logs for a run). `run-repository.ts:41-48` defaults to LIMIT 100 (safe).
- **Product impact:** {stable, perf} `UndoRepository.findAll()` and `LogRepository.findByRunId()` retain a "return everything" branch when called without `{limit,offset}`. `undo_items` accrues one row per overwritten/deleted file across all runs; a run's logs can be tens of thousands. A no-arg call is a synchronous `.all()` that materializes the whole result set, blocking the event loop and allocating a multi-MB array — the exact problem pagination was added to fix, still reachable via the default call (and consumed by the unbounded UI-01 undo list).
- **Fix:** Require a limit at the call sites, or make the default branch apply a hard `LIMIT MAX_PAGE_LIMIT` cap. `idx_undo_expires` already covers the order, so adding LIMIT is free.
- **Test:** Seed 200k undo_items; call `findAll()` no-args; measure event-loop block + peak RSS; add cap; confirm bounded.

### [PERF-IPC] Single-process IPC + bare HTTP layer (PERF-A1/A2, deferred)

- **Severity:** info
- **Confidence:** high
- **Location:** architecture-wide: embedded Fastify on `localhost:7432`, renderer fetches over HTTP; `server.ts`
- **Product impact:** {perf} Known/deferred PERF-A1 (bare HTTP layer) + PERF-A2 (single-process IPC). For localhost with small JSON payloads this is fine; the cost only matters if a route ever returns a large unpaginated body (see DB-03). No action now beyond keeping payloads paginated.
- **Fix:** None now; revisit only if profiling shows localhost HTTP serialization on a hot path.
- **Test:** N/A.

**DB layer — clean findings (verified, no action):** WAL/`synchronous=NORMAL`/`busy_timeout`/16 MB cache set once at `createDatabase` (`database.ts:221-245`), no per-query pragma churn; `COUNT(*)` used for all counts (no SELECT-\*-then-count); no N+1; `LogRepository.createMany`/`UndoRepository.createMany` correctly wrap bulk inserts in a single `db.transaction()` with a hoisted statement; better-sqlite3's statement cache absorbs the per-call `prepare()` so re-preparing in methods is not a per-row recompile. Migrations short-circuit on `currentVersion` (no table scan on steady-state boot). `sweepOrphanRunningRuns` uses `idx_runs_status` (not a full scan) and runs after `listen()` (off the window-readiness path).

---

## APP — React renderer

### [UI-01] UndoPage renders the entire undo history with no pagination or virtualization

- **Severity:** high
- **Confidence:** high
- **Location:** `packages/app/src/renderer/pages/UndoPage.tsx:310-378` (`items.map`); fed by `hooks/useServiceApi.ts:399-401` (`fetchUndoItems` → `GET /api/undo`, no `limit`/`offset`)
- **Product impact:** {perf} Unlike LogsPage and the run-log modal (paginated in commit 362c0b6), the undo list is fully unbounded — `fetchUndoItems()` requests with no limit and `items.map()` renders every row. The undo table grows one row per overwritten/deleted file; a single large sync can produce thousands. Each row mounts two checkboxes + a button and computes `fileName()` (regex+split) twice. At N=2000 that's ~6000 DOM nodes + 4000 string ops on every render and on every selection toggle (no row memo → toggling re-renders the whole list). Commit time > 100 ms.
- **Fix:** Mirror the LogsPage pattern: `PAGE_SIZE=20` + `page` state, `useMemo` slice, the existing `<nav className="sv-pagination">`. Pass `limit`/`offset` through to `fetchUndoItems` like `fetchRuns`. Memoize `fileName(item.originalPath)` once per row. (Pairs with DB-03's unbounded backend query.)
- **Test:** Seed 2000 undo items; Profiler a single checkbox toggle — current renders 2000 `<tr>`, after fix ≤20; commit < 16 ms.

### [UI-02] Dashboard "Recent Activity" renders all runs with an O(runs × jobs) lookup per row

- **Severity:** high
- **Confidence:** high
- **Location:** `packages/app/src/renderer/pages/DashboardPage.tsx:531-611` (`runs.map`, per-row `jobs.find` at `:532`); jobs list `:639-646` does `runs.find(...)` + `Array.from(jobProgress.values()).some(p => runs.find(...))` per job
- **Product impact:** {perf} `fetchRuns({limit:200})` bounds the fetch (not unbounded), but the 200-row feed renders with no pagination and each row does `jobs.find(j => j.id === run.jobId)` (linear). O(200·J) `.find` per render. The jobs list is worse: per job it rebuilds the progress scan. Because DashboardPage calls `useWebSocket()`, every `job:progress` event re-renders the page and re-runs all these scans.
- **Fix:** `jobMap = useMemo(() => new Map(jobs.map(j => [j.id, j])), [jobs])` (LogsPage already does this at `:173-177`); replace every `jobs.find` with `jobMap.get`. Pre-compute `runningJobIds` once as a `Set`. Cap/paginate the feed.
- **Test:** 200 runs + 50 jobs, WS progress ~5/s; Profiler DashboardPage commit per event before/after.

### [UI-04] Each page mounts its own `useWebSocket` — every WS event re-renders the whole page tree

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/app/src/renderer/hooks/useWebSocket.ts:59-194`; consumed independently in `DashboardPage.tsx:99`, `JobsPage.tsx:130`, `LogsPage.tsx:97`
- **Product impact:** {perf} No shared WS context — each page opens its own `ws://localhost:7432/ws`. `setLastEvent` fires on _every_ inbound message (high-frequency `job:progress`/`step:log` during a sync); because `lastEvent` is page-root state and no list rows are `React.memo`'d, a sync emitting tens of events/s triggers tens of full-tree reconciliations/s (Dashboard's 4 stat cards + feed + jobs list + LogConsole, or Jobs' full card grid). The service already throttles the outward stream to ~10 fps (`PROGRESS_THROTTLE_MS=100`), which caps the worst case, but the renderer still reconciles the whole tree per delivered event.
- **Fix:** Hoist a single `WebSocketProvider` above `AppShell` (one connection); split high-churn `jobProgress` into its own context/selector so `lastEvent` consumers don't re-render on progress; `React.memo` the row components. `NavigationContext` (`NavigationContext.tsx:66-69`) is correctly memoized — use as template.
- **Test:** Sync emitting ~20 events/s with 50 JobCards; Profiler commits/sec before/after memo + split context.

### [UI-05] `JobCard` is not memoized and receives freshly-built `Map`/array props every render

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/app/src/renderer/components/JobCard.tsx:90` (no `React.memo`); `:289-293` builds `new Map(Array.from(...))` every render; `:129-133` inline `Array.from(...).flatMap(...).sort(...)`. Rendered at `JobsPage.tsx:564-577,591-604`
- **Product impact:** {perf} JobsPage wires WS events into `useWorkflowProgress`, so every event re-renders JobsPage and all JobCards (plain function components). Even unchanged cards reconcile, and `LivePipelineGraph` gets a brand-new `Map` each render, defeating downstream memo.
- **Fix:** `React.memo(JobCard)`; move the `stepStatuses` Map build and `allLogs` flatMap/sort into `useMemo` keyed on `runProgress`. (Callbacks are already `useCallback`'d — good.)
- **Test:** 50 jobs, one running; Profiler — currently all 50 re-render per event, after memo only the running card.

### [UI-07] CompareViewPage flattens and renders the full file tree with no virtualization

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/app/src/renderer/pages/CompareViewPage.tsx:307-370` (`flatNodes.map`); `flattenTree` `:130-142`; `handleToggleExpand` `:438-452` rebuilds both whole trees per expand; fed by `fetchComparePlan` (`useServiceApi.ts:393-395`, no limit)
- **Product impact:** {perf} A compare plan for a real backup can list tens of thousands of files; one `<li>` per expanded node with a checkbox + `formatBytes`, no windowing. `handleToggleExpand` immutably rebuilds _both_ entire trees on each expand, then `flattenTree` re-runs and the whole list re-renders — clicking a folder on a 10k-file plan freezes the UI for seconds. The worst jank risk in the app.
- **Fix:** Virtualize the flattened list (add `react-window`, ~6 KB, for the two panels) or cap + lazy-expand; clone only the affected branch on toggle, not both trees; memoize `formatBytes` (UI-03).
- **Test:** 10k-file plan, expand a top-level folder; Profiler commit < 100 ms (currently seconds).

### [UI-08] PhotoSyncPage renders moves/duplicates/noExif tables unvirtualized

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/app/src/renderer/pages/PhotoSyncPage.tsx:362-385,408-431,453-466`; plan from `fetchPhotoSyncPlan` (`useServiceApi.ts:411-419`, no limit)
- **Product impact:** {perf} A photo-organize scan returns thousands of moves; each tab `.map()`s the full array into `<tr>` with a fresh inline `style={{...}}` per cell. Only the active tab renders (bounds to one list) but each is unbounded.
- **Fix:** Virtualize/paginate each table (UI-01 pattern); hoist the repeated inline cell `style` to a CSS class.
- **Test:** 5000-move scan; Profiler moves-tab first paint < 100 ms.

### [UI-03] Fresh `Intl.DateTimeFormat`/`Intl.NumberFormat` constructed inside every list-row render

- **Severity:** medium
- **Confidence:** high
- **Location:** `LogsPage.tsx:78-84` (per row `:411,:420`), `UndoPage.tsx:27-32` (per row `:346`), `DashboardPage.tsx:84-90` (per row `:574,:672`) + inline `:482-485`, `JobCard.tsx:48-54`, `CompareViewPage.tsx:366` (`formatBytes` per node)
- **Product impact:** {perf} `Intl.*Format` _construction_ (locale resolution) is the expensive part; `.format()` is cheap. Building one per cell = 20–200 constructions per render, compounding UI-01/02/07/08.
- **Fix:** Hoist module-level singleton formatters; have `formatDate`/`formatBytes` call them. The same `formatDate`/`formatBytes` is copy-pasted across 4+ files — extract a shared `utils/format.ts` (matches the "extract when 3×" rule).
- **Test:** Microbench `formatDate` 10k calls before/after; Profiler self-time on a 20-row table body.

### [UI-06] `MiniPipelineView` re-fetches the job over HTTP; effect depends on `t` (unstable identity)

- **Severity:** low
- **Confidence:** medium
- **Location:** `packages/app/src/renderer/components/MiniPipelineView.tsx:59-144`; rendered per running job at `DashboardPage.tsx:355`
- **Product impact:** {perf} Effect deps `[jobId, api, t]`; `t` can change identity on i18n events and the component re-mounts whenever the Dashboard running-jobs list re-renders (every WS event, per UI-04). Each mount fires `api.fetchJob(jobId)` — an HTTP round-trip — for static pipeline nodes, potentially repeatedly during a sync.
- **Fix:** Drop `t` from deps (re-translate on render, don't refetch); or fetch once and cache nodes by jobId at parent level. Combined with UI-04 the refetch storm disappears.
- **Test:** Network panel: start a sync; count `GET /api/jobs/:id` during 30 s of events — should be 1/job, not 1/event.

### [UI-09] LogConsole uses `key={idx}` and does `jobs.find` per event (list capped at 100)

- **Severity:** low
- **Confidence:** medium
- **Location:** `packages/app/src/renderer/components/LogConsole.tsx:58-61` (`jobName` closure with `jobs.find`), `:154-163` (`entries.map` with `key={idx}`)
- **Product impact:** {perf} Bounded at 100 entries (good) and progress logs throttled to currentFile changes (good). Minor: `key={idx}` defeats reconciliation when the buffer slices its head (`:123` `slice(-maxLines)`) — every shift remaps all keys, re-rendering all 100 lines instead of one; `jobName` runs `jobs.find` per event.
- **Fix:** Stable key (`${entry.timestamp}-${idx}` or a monotonic id); pass a `jobMap` for O(1) name lookup.
- **Test:** Stream 500 events; Profiler LogConsole — current re-renders all visible lines once capped, after stable keys only the new line commits.

### [UI-10] Dashboard derived stats recomputed in render body (not memoized)

- **Severity:** low
- **Confidence:** high
- **Location:** `packages/app/src/renderer/pages/DashboardPage.tsx:145-153` (`activeJobs`, `lastRun`, `errorsToday` with `new Date()`+`setHours` per run, `totalFilesSynced` reduce)
- **Product impact:** {perf} These iterate `runs`(≤200)/`jobs`/`workflows` on every render including every WS-triggered re-render; `errorsToday` constructs a `Date` and calls `setHours` inside the `.filter` once per run per render. `nextScheduledJobs` (`:155-201`) is already `useMemo`'d — inconsistent.
- **Fix:** `useMemo` the four values keyed `[runs, jobs, workflows]`; hoist the `today` midnight timestamp out of the filter.
- **Test:** Profiler DashboardPage render self-time during a sync, 200 runs, before/after.

### [START-05] xyflow lazy chunk at 8.5% headroom — bump-fragile (not on startup path)

- **Severity:** low
- **Confidence:** high
- **Location:** `scripts/check-bundle-size.mjs:59-60` (80 KB budget) + `packages/app/vite.config.ts:22` (`xyflow: ['@xyflow/react','@dagrejs/dagre']`)
- **Product impact:** {perf} xyflow is the tightest budget (73.17/80 KB gzip). Correctly code-split (loads only with PipelineEditorPage) so it doesn't touch cold start — the risk is purely a future minor bump silently breaching the gate.
- **Fix:** None now; check the changelog and re-run `npm run check:bundle-size` in any `@xyflow`/`@dagrejs` bump PR.
- **Test:** `npm run check:bundle-size` after build.

### [START-06] Window uses `backgroundColor`+splash but not `show:false`/`ready-to-show`

- **Severity:** info
- **Confidence:** high
- **Location:** `packages/app/src/main/electron-main.ts:110-125` (`new BrowserWindow`, no `show:false`)
- **Product impact:** {perf} `show:true` default paints the frame before the renderer's first frame, but `backgroundColor:'#151921'` + inline `#splash` means a dark splash, not a white flash (intentional, good). No defect — only a marginal refinement.
- **Fix:** Optional `show:false` + `win.once('ready-to-show', () => win.show())`; verify it doesn't regress the deliberately-instant appearance.
- **Test:** Visual; `05-performance.spec.ts` `firstPaintMs`.

**Renderer — already correctly bounded (no action):** LogsPage paginates (`PAGE_SIZE=20`, fetch `limit:200`) and the run-log modal is server-paginated (commit 362c0b6); `NavigationContext` value and `useServiceApi` return are `useMemo`'d; `LogConsole` caps at 100 lines and throttles progress; `useWorkflowProgress` caps logs at 200/step; the service-side `ProgressThrottle` (100 ms) already collapses the WS fan-out.

---

## Severity-sorted findings table

| ID       | Sev    | Title                                                                         |
| -------- | ------ | ----------------------------------------------------------------------------- |
| PERF-01  | high   | Sync executor copies files strictly serially — never saturates disk           |
| PERF-02  | high   | Scanner hashes via whole-file `readFile` — OOM on large file                  |
| PERF-03  | high   | Scanner recurses with unbounded `Promise.all` — fd/EMFILE exhaustion          |
| PERF-04  | high   | Entire source+dest trees held in RAM before diff (STABILITY-L4 confirmed)     |
| UI-01    | high   | UndoPage list fully unbounded — no pagination/virtualization                  |
| UI-02    | high   | Dashboard activity feed O(runs×jobs) `.find` per row                          |
| PERF-05  | medium | BackupVerifier hashes serially (200 GB sequential on a 100 GB backup)         |
| PERF-06  | medium | Adapter interface forces whole-file `Buffer` for all remote backends          |
| PERF-07  | medium | PhotoOrganizer whole-file `readFile` per image + serial loop                  |
| START-01 | medium | ssh2 + exifreader eagerly loaded into main process via core barrel            |
| START-02 | medium | First paint serialized behind waitReady() + extra /api/settings fetch         |
| DB-01    | medium | `findLatestByJobIdAndStatus` residual status filter — missing composite index |
| DB-02    | medium | OFFSET pagination degrades on deep pages of unbounded runs/logs/undo          |
| DB-03    | medium | Unbounded no-arg `findAll`/`findByRunId` can materialize whole table          |
| UI-04    | medium | Per-page `useWebSocket` re-renders whole page tree per WS event               |
| UI-05    | medium | `JobCard` not `React.memo`'d; new Map/array props every render                |
| UI-07    | medium | CompareViewPage file tree unvirtualized; rebuilds both trees per expand       |
| UI-08    | medium | PhotoSyncPage moves/dupes/noExif tables unvirtualized                         |
| UI-03    | medium | Fresh `Intl.*Format` constructed per list cell (4+ files)                     |
| PERF-08  | low    | `pack.ts` buffers each file fully into tar stream, no backpressure            |
| START-03 | low    | AI-key keytar migration awaited inside createServer every boot                |
| START-04 | low    | Cold-start perf spec stubs the real service — cost invisible to gate          |
| START-05 | low    | xyflow lazy chunk at 8.5% headroom — bump-fragile                             |
| UI-06    | low    | `MiniPipelineView` refetches job over HTTP; effect dep on `t`                 |
| UI-09    | low    | LogConsole `key={idx}` + per-event `jobs.find` (capped at 100)                |
| UI-10    | low    | Dashboard derived stats recomputed in render body                             |
| PERF-09  | info   | CryptoProvider whole-buffer encrypt/decrypt + sync PBKDF2 (latent)            |
| PERF-IPC | info   | Single-process IPC + bare HTTP (PERF-A1/A2, deferred)                         |
| START-06 | info   | Window uses backgroundColor+splash but not show:false/ready-to-show           |

**Note on test discipline (CLAUDE.md):** PERF-01 touches the `SyncExecutor` copy loop — any change there MUST keep the `reverse-direction` (ENGINE-B1) and `AbortSignal` (STABILITY-H1) guarantees and be covered by a real-sync e2e (two tmp dirs, UI click, assert destination on disk), not just unit tests.
