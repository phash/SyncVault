# Functional Correctness Review — `packages/core`

**Reviewer:** senior functional-correctness audit
**Date:** 2026-06-15
**Scope:** `packages/core` ONLY — sync engine, adapters, encryption, verification,
photo-sync, VSS, models, DB repositories. READ-ONLY review; no source modified.
**Method:** deep read of every load-bearing module + targeted greps; three
breadth sub-agents (adapters / crypto+verify / photo+vss) whose claims were
re-verified against the actual code before inclusion. Findings the sub-agents
got wrong (S3 `isDirectory:false`, "OneDrive response body leak") were
downgraded or dropped after verification.

Severity key: **critical** = data loss / corruption / RCE / auth bypass ·
**high** = wrong results / crash / security weakness · **medium** = degraded /
missing edge case · **low** = minor-but-real · **info** = nit.

---

## Backlog item status (verified against current code)

| Backlog ID                                               | Status                              | Evidence                                                                                                                                                                                 |
| -------------------------------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SEC-M4 (lexical path policy → symlink bypass)            | **FIXED**                           | `file-path-policy.ts:164-211,227-266` — `dereferenceSymlinks()` realpaths longest existing ancestor; denylist+allowlist run on dereffed path. (TOCTOU caveat → FUNC-L-12)                |
| ENGINE-B3 (executor ignores `direction`)                 | **FIXED (copy loop)** / **partial** | `sync-executor.ts:118-120` honours direction on copy. Delete loop still forward-only (`:197`) — but `SyncDeleteAction` carries no `direction`, so this is correct-by-type today. No bug. |
| ENGINE-B4 (`makeSkipAction` returns `type:'copy'`)       | **FIXED**                           | `diff-calculator.ts:226` now `type:'skip'`; `SyncPlan.toSkip: SyncSkipAction[]` (`types.ts:303`).                                                                                        |
| STABILITY-M2 (empty intermediate dirs not removed)       | **STILL PRESENT**                   | → FUNC-M-05. No `rmdir`/empty-dir cleanup anywhere in `sync-engine/`.                                                                                                                    |
| M5 (VSS exported but never called)                       | **STILL PRESENT**                   | `VSSProvider` only referenced in `vss-provider.spec.ts`; no production caller. Dead/unwired. → FUNC-INFO-13.                                                                             |
| L1 (wallclock cron timestamps)                           | **STILL PRESENT (low)**             | `job-scheduler.ts` delegates to node-cron system clock; no DST/monotonic handling. Inherent to node-cron; → FUNC-L noted only.                                                           |
| L4 (scanner / adapters unbounded RAM)                    | **STILL PRESENT**                   | → FUNC-M-08. `file-scanner.ts:233` reads whole file to hash; every adapter buffers whole files; `pack.ts` buffers whole archive.                                                         |
| FILE-POLICY-H1 (Linux policy not enforced fresh install) | **FIXED**                           | `resolveAllowedRootsForSync()` (`file-path-policy.ts:365-380`) always returns an array, never `undefined`; POSIX denylist populated (`:89-114`).                                         |

---

## NET-NEW findings

### [FUNC-H-01] DiffCalculator ignores `hash` — silent content divergence when size+mtime collide

- **Severity:** high
- **Confidence:** high
- **Location:** `packages/core/src/sync-engine/diff-calculator.ts:95-98` (`isSameFile`); dead field `packages/core/src/models/types.ts:221` (`FileInfo.hash`)
- **Product impact:** {stable} A silently-modified file with identical size and a preserved/reset mtime is treated as in-sync and never backed up — the exact "reports success but didn't copy" failure the product charter ranks as the worst outcome.
- **Problem:** `isSameFile` compares only `size` + `mtime`-within-1 s. The `FileScanner` can compute a SHA-256 (`computeHash`, `file-scanner.ts:177-192`) and stores it on `FileInfo.hash`, but the diff never reads it. So enabling hash/"thorough" scanning has **zero** effect on copy decisions. Same-size in-place edits with frozen mtime (ransomware canaries, restore tools that preserve mtime, bit-flips that keep length, FAT 2 s rounding that lands inside the 1 s window) are classified identical → skipped. The `hash` field is dead weight.
- **Fix:** When both `a.hash` and `b.hash` are present, require `a.hash === b.hash` in addition to size, and treat mtime only as a fast-path pre-filter: `if (a.size !== b.size) return false; if (a.hash && b.hash) return a.hash === b.hash; return Math.abs(a.mtime - b.mtime) < TOL;`. Plumb a `verify`/`computeHash` flag from job options into the scan so the hash is actually present when the user opts into integrity-checked sync.
- **Test:** `diff-calculator.spec.ts` — two `FileInfo` with equal size+mtime but different `hash` ⇒ expect a `toCopy` action, not `toSkip`. (No hash test exists today — grep for `hash` in that spec returns nothing.)

### [FUNC-H-02] PhotoOrganizer: distinct photos mapping to same destination silently overwrite (data loss)

- **Severity:** high
- **Confidence:** high
- **Location:** `packages/core/src/photo-sync/photo-organizer.ts:114-127`
- **Product impact:** {stable} Two different photos that resolve to the same `{year}/{month}/{filename}` produce two move entries with an identical `to`; the executor copies them in order and the second silently clobbers the first — irreversible photo loss during an "organize" import.
- **Problem:** Duplicate detection is by _content hash_ only (`hashMap`, `:107-114`). There is no detection of **destination-path** collision between two _distinct_ files. Classic case: two cameras both emit `IMG_0001.jpg` on the same day; both map to `2024/03/IMG_0001.jpg`. Both land in `moves`; nothing de-dupes the target.
- **Fix:** Track a `Set<string>` of assigned destinations. On collision, disambiguate (append `-1`, `-2`, … or a short hash before the extension) rather than emitting a duplicate `to`. A backup tool must never plan two writes to one path.
- **Test:** `photo-organizer.spec.ts` — two source files, different bytes, EXIF dates that resolve to the same folder+filename ⇒ assert the two `moves[].to` values are distinct.

### [FUNC-H-03] SFTP `mkdirRecursive` swallows ALL errors — dead conditional, masks permission/path failures

- **Severity:** high
- **Confidence:** high
- **Location:** `packages/core/src/adapters/sftp-adapter.ts:344-353` (called from `write`, `:275-289`)
- **Product impact:** {stable} A directory that cannot be created (EACCES, parent missing, quota) is silently ignored; the subsequent `createWriteStream` then either errors loudly OR — if a stale dir of the right name exists — writes to the wrong place. Backup integrity depends on the dir actually being created.
- **Problem:** The error branch `if (err && (err as ErrnoException).code !== '4') { /* empty */ }` has an **empty body** — every error, code 4 or not, is discarded and `resolve()` is always called. The "swallow only SSH_FX_FAILURE/exists" intent is not implemented. ssh2's SFTP status codes are also numeric (`4`), not the string `'4'`, so the comparison never even matches.
- **Fix:** Reject on any error that is not a genuine "already exists": probe with `sftp.stat(current)` first, or inspect `err.code === 4 /* SSH_FX_FAILURE */` AND confirm the path now exists; otherwise `reject(err)`. Propagate real mkdir failures so the run is marked errored, not silently incomplete.
- **Test:** adapter spec with a mocked `sftp.mkdir` that yields EACCES on a leaf segment ⇒ expect `write()` to reject.

### [FUNC-M-04] Adapter uploads do not preserve source mtime → every remote run re-copies everything

- **Severity:** medium
- **Confidence:** high
- **Location:** `sftp-adapter.ts:275-289` (`write`); `ftp-adapter.ts:73-84` (`write`); `s3-adapter.ts:137-145` (`write`); `local-fs-adapter.ts:75-80`
- **Product impact:** {perf, stable} After an FTP/SFTP/S3 backup, every destination file's mtime is "upload time". On the next run `DiffCalculator.isSameFile` (size + mtime-within-1 s, FUNC-H-01) sees a multi-minute mtime gap and re-copies the whole tree. Throughput collapses to a full re-upload every run — the exact failure the M3 comment in `diff-calculator.ts:70-93` warns about, but for remote targets it is unconditional, not a corner case.
- **Problem:** None of the write paths call `utimes`/`setstat` to stamp the source mtime onto the destination, and DiffCalculator has no content fallback (FUNC-H-01). For remote adapters there is no atomic temp+rename either (compare the local executor's `:145-156`), so a killed upload also leaves a half-file with a fresh mtime.
- **Fix:** After upload, set the destination mtime to the source's (`sftp.setstat`/`utimes`, S3 has no mtime so rely on size+ETag/hash). Pairing this with FUNC-H-01's hash fallback removes the dependency on mtime fidelity entirely for remote targets.
- **Test:** integration: scan → upload → re-scan dest ⇒ assert dest mtime within 1 s of source; second diff ⇒ `toCopy` empty.

### [FUNC-M-05] SyncExecutor never removes emptied directories (STABILITY-M2 still open)

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/core/src/sync-engine/sync-executor.ts:186-225` (delete loop)
- **Product impact:** {stable, easy} In `sync-one`/mirror mode, deleting the last file in a destination subtree leaves an orphan empty directory forever. The mirror is not a faithful mirror; over time the destination diverges structurally from the source and users see "ghost" folders that no longer exist at source.
- **Problem:** The delete loop only `rm`s files (`:204`). The scanner records files, not directories, so emptied dirs are never represented in `toDelete` and never cleaned. No `rmdir` exists anywhere in `sync-engine/` (grep confirmed).
- **Fix:** After the delete loop, for each deleted file's parent chain up to (but excluding) `destRoot`, attempt `rmdir` bottom-up, ignoring ENOTEMPTY. Gate behind job type (`sync-one`/mirror) so backup mode never prunes. Mirror the `removeEmptyDirs` helper that already exists in `workflow/operations/move.ts:36-47`.
- **Test:** real-sync e2e (`07-sync-modes`): source dir `a/b/x.txt`, mirror once, delete `a/b/x.txt` at source, re-run ⇒ assert `<dest>/a/b` no longer exists.

### [FUNC-M-06] `replacePathsWithVariables` matches path prefixes without a boundary → corrupts sibling paths

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/core/src/multi-sync/sync-config.ts:218-237`
- **Product impact:** {stable} Exporting a job whose path is a _sibling_ of a known folder produces a corrupted portable path; on import it resolves to the wrong location, so a shared config silently backs up / writes to an unintended directory.
- **Problem:** `if (normalizedResult.startsWith(normalizedResolved))` has no trailing-separator check. With `{HOME}` = `/home/bob`, a job path `/home/bobby/Docs` matches and becomes `{HOME}by/Docs`, which re-expands to `/home/bobby/Docs` only if HOME is unchanged — on another machine with HOME `/home/alice` it becomes `/home/aliceby/Docs`. Same class affects `{PICTURES}` vs a `Pictures2` sibling.
- **Fix:** Require an exact match or a separator boundary: match only when `normalizedResult === normalizedResolved` OR `normalizedResult.startsWith(normalizedResolved + '/')`. Apply the same boundary check in `resolveVariablesToPaths`.
- **Test:** `sync-config.spec.ts` — path `<HOME>by/x` round-trips unchanged (no variable substitution).

### [FUNC-M-07] `pack`: `.tar.bz2` is actually Brotli; TAR size field overflows ≥8 GiB; no Zip64

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/core/src/workflow/operations/pack.ts:43-44` (bz2→brotli); `:102,116-118` (octal size); `:167-169,192-201` (32-bit ZIP fields)
- **Product impact:** {stable} A "pack" archive that cannot be opened by the tool implied by its extension is a backup that can't be restored. (a) `format==='tar.bz2'` runs `zlib.createBrotliCompress()` and names the file `.tar.bz2` — no bzip2 decompressor will read it. (b) `padOctal(size, 11)` for a file ≥ 8 GiB yields 12 octal digits, overflowing the 12-byte size field at offset 124 into the mtime field ⇒ corrupt tar header. (c) ZIP local/central headers use `writeUInt32LE` for sizes and offsets ⇒ silent corruption past 4 GiB (no Zip64).
- **Problem:** Format label decoupled from actual codec; classic TAR/ZIP 32-bit limits unhandled for the large media files this product targets.
- **Fix:** Rename the brotli output `.tar.br` (or use a real bzip2), and reject/large-file-guard tar entries ≥ 8 GiB and ZIP archives/entries ≥ 4 GiB with a loud error, OR implement the POSIX base-256 size encoding + Zip64 records. Minimum viable: validate size limits up front and fail loudly rather than emit a corrupt archive.
- **Test:** `pack.spec.ts` — packing a synthetic 8 GiB sparse file as tar.gz ⇒ header `size` field round-trips (or the op rejects). Format `tar.bz2` produces a file decodable as the codec it claims.

### [FUNC-M-08] `pack` / scanner / adapters read whole files (and whole archive) into RAM (L4)

- **Severity:** medium
- **Confidence:** high
- **Location:** `pack.ts:78,138,145,219` (entire archive in one Buffer); `file-scanner.ts:233` (`readFile` to hash); `photo-organizer.ts:135`; `sftp-adapter.ts:264-273,287`; `ftp-adapter.ts:59-71`; `s3-adapter.ts:113-135`
- **Product impact:** {perf, stable} Hashing or packing a directory of multi-GB videos/RAW files allocates the whole file (and, for ZIP, the whole archive via `Buffer.concat([...localHeaders, ...])`) in memory ⇒ OOM crash mid-run on a typical prosumer machine; a crash mid-backup is a stability failure.
- **Problem:** Streaming primitives are available (`backup-verifier.ts:213-230` already hashes via `createReadStream` correctly) but the scanner, photo hasher, pack writer, and remote read/write paths all buffer.
- **Fix:** Stream hashing in `file-scanner.computeFileHash` and `photo-organizer.hashFile` via `createReadStream` + `createHash` (copy the verifier's pattern). Stream pack output to the write stream per entry instead of accumulating `localHeaders`. Stream remote read/write where the SDK supports it (S3 `Body` is already a stream; SFTP/FTP support stream piping).
- **Test:** scanner spec hashing a file larger than `--max-old-space-size` budget completes without OOM (or assert no `readFile` of the whole file via a spy).

### [FUNC-M-09] PhotoOrganizer accepts malformed EXIF dates → invalid destination folders

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/core/src/photo-sync/photo-organizer.ts:139-151`
- **Product impact:** {stable, easy} A truncated/garbage `DateTimeOriginal` (e.g. `"2024:03"` or a vendor string) yields `year='2024', month='03', day=undefined→'00'` or worse `year='<garbage>'`, producing paths like `<garbage>/2024/00/IMG.jpg`. Photos scatter into nonsense folders instead of being routed to `noExif`.
- **Problem:** `parseExifDate` blindly splits on `/[:\s]/` and indexes `[0],[1],[2]` with `'0000'/'00'/'00'` fallbacks — no format validation. Anything non-empty in `dateTimeOriginal` is treated as a valid date (`organize` only checks `!exif.dateTimeOriginal`, `:100`).
- **Fix:** Validate with `^(\d{4}):(\d{2}):(\d{2})` before accepting; on mismatch push the file to `noExif` instead of `moves`. Optionally bounds-check month 01-12 / day 01-31.
- **Test:** `photo-organizer.spec.ts` — EXIF `dateTimeOriginal: "garbage"` and `"2024:13:40"` ⇒ file lands in `noExif`, not `moves`.

### [FUNC-M-10] Workflow `copyFiles`/`moveFiles` overwrite silently and don't preserve mtime

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/core/src/workflow/operations/copy.ts:22-29`; `move.ts:14-34`
- **Product impact:** {stable} `fs.copyFile` with no flag overwrites an existing destination silently; `moveFiles` then `unlink`s the source with `.catch(() => {})`, swallowing any delete failure. A workflow that copies/moves into a populated dir can destroy an existing file with the same relative path and never report it.
- **Problem:** No collision policy and no mtime preservation (so a later sync-two sees the copy as "newer" — same trap as FUNC-H-01/M-04). The `unlink().catch(()=>{})` in `move.ts:23-25` hides the case where the original could not be removed (now duplicated, not moved) — silent wrong result.
- **Fix:** Pass `fs.constants.COPYFILE_EXCL` (or pre-check + explicit policy) so collisions fail loudly or are versioned; `utimes` the destination to the source mtime; surface `unlink` failures instead of swallowing them.
- **Test:** `copy.spec.ts` — copying onto an existing dest with EXCL ⇒ rejects; `move.spec.ts` — failed source unlink is reported, not swallowed.

### [FUNC-L-11] `delete-condition` broad `catch` hides failed deletions

- **Severity:** low
- **Confidence:** high
- **Location:** `packages/core/src/workflow/operations/delete-condition.ts:46-65`
- **Product impact:** {stable} The single `try` wraps both `stat` and `unlink`. A matched file whose `unlink` throws (EACCES, read-only) is silently dropped from the `deleted` list and no error surfaces — the user believes the cleanup ran when a file they targeted still exists.
- **Problem:** Over-broad catch conflates "couldn't evaluate condition" with "couldn't delete".
- **Fix:** Separate the `unlink` into its own try; on failure collect into a returned `errors[]` (or rethrow), distinct from "did not match".
- **Test:** spec with a matching file whose unlink rejects ⇒ surfaced as an error, not a silent skip.

### [FUNC-L-12] resolveSafePath canonicalises at validation time only — TOCTOU between check and use

- **Severity:** low
- **Confidence:** medium
- **Location:** `packages/core/src/models/file-path-policy.ts:148-211` (validate) vs. executor use `sync-executor.ts:119-120,127,147-148`
- **Product impact:** {stable} `resolveSafePath` realpaths and returns a canonical path, but the SyncExecutor does not validate paths itself — it `join(sourceRoot, relPath)` and operates. A symlink planted under the root _after_ the service-layer validation but _before_ the per-file op can still redirect a read/write (the SEC-M4 race the CLAUDE.md A-1 note describes for API routes, but the core executor is not covered by that note).
- **Problem:** Canonicalisation result is not re-asserted at the moment of each fs op inside core; the relPath join trusts that every descendant is non-symlink. The scanner ignores symlinks on read (`file-scanner.ts:131`) which helps, but the executor's write side (esp. reverse-copy into `sourceRoot`) has no such guard.
- **Fix:** Either open with `O_NOFOLLOW`-equivalent (`fs.open` + `lstat` check) for the final segment, or have the executor re-resolve and re-check each `writePath` against the allowed root before `rename`. Lower priority because the primary validation already runs at the service boundary; this is defence-in-depth for the core executor.
- **Test:** executor spec planting a symlink at a destination leaf between plan and execute ⇒ write does not escape the root.

### [FUNC-INFO-13] VSSProvider is fully implemented + unit-tested but has no production caller (M5)

- **Severity:** info
- **Confidence:** high
- **Location:** `packages/core/src/vss/vss-provider.ts` (exported `index.ts`); only caller is `vss-provider.spec.ts`
- **Product impact:** {none} Dead code. The implementation itself is sound: `execFile` (no shell interpolation), strict output parsing, `withShadowCopy` releases the snapshot in `finally`. But no sync path ever takes a shadow copy, so backups of locked/open files (Outlook PST, running DBs) silently skip or error instead of using VSS.
- **Fix:** Either wire `withShadowCopy` into the local scan path for Windows sources (the stated product value) or remove the module to avoid implying a capability that isn't active. Decide and document.
- **Test:** if wired — an e2e that backs up a file held open with a deny-share lock succeeds via VSS.

### [FUNC-INFO-14] BackupVerifier is source-directed: extra files at destination are never checked

- **Severity:** info
- **Confidence:** high
- **Location:** `packages/core/src/verification/backup-verifier.ts:63-120` (drives off `collectFiles(sourceRoot)`)
- **Product impact:** {stable} Verification confirms "every source file exists and hashes-equal at dest" — correct for backup semantics — but reports nothing about destination-only files. For _mirror_ mode, an extra file at the destination is a real divergence the verifier will call a clean pass. (The sub-agent's "empty source ⇒ false success" is a special case of this; not critical because for backup mode extra-dest is expected.)
- **Fix:** Add an optional `mode: 'backup' | 'mirror'` to `verifyRun`; in mirror mode also enumerate destRoot and flag dest-only files as `extra`/`mismatch`. Hash comparison itself is correct (streamed SHA-256, `:213-230`). The `===` hash compare is fine for a local tool (timing-safe is overkill; noted, not actioned).
- **Test:** verifier spec in mirror mode with a dest-only file ⇒ reported as extra, not silently ignored.

---

## Areas reviewed and found correct

- **`SyncExecutor` copy loop** — atomic temp+rename (`:145-156`), reverse-direction honoured (`:118-120`), AbortSignal in both loops (`:100-103,189-192`), undo-backup event emission (`:283-309`). Solid; matches the ENGINE-B1/STABILITY-H1 post-mortems.
- **`crypto-provider`** — AES-256-GCM, random 12-byte IV per encrypt, auth tag captured after `final()` and verified via `setAuthTag` on decrypt, PBKDF2 100k + random salt stored in header, no plaintext leak on failure. Correct.
- **`DiffCalculator` mode/conflict semantics** (apart from FUNC-H-01) — backup never deletes, sync-one mirrors+deletes orphans, sync-two reverse-merges dest-only and resolves newer/source/manual correctly; reverse actions carry `direction:'reverse'`.
- **DB repositories** — parameterised queries throughout, `createMany` transactional, `sweepOrphanRunningRuns` present, migrations column-explicit (V5) and version-gated. No injection, no FK gaps (V3 added CASCADE).
- **`local-fs-adapter`** — path policy enforced on every method; readdir/stat race counted and logged. (Inconsistency note: `write` is non-atomic `writeFile`, unlike the executor's temp+rename — acceptable since the adapter is not the primary sync write path, but worth aligning.)
- **`s3-adapter` read/write/delete/list** — proper await, errors thrown (not swallowed), pagination via continuation token. `stat` `isDirectory:false` on HeadObject hit is correct (prefix fallback in catch).
- **`job-scheduler`** — watcher/cron lifecycle clean, debounce timers cleared on stop/remove, cron validated before schedule.

---

## Severity-sorted summary

| ID           | Severity | Title                                                                               |
| ------------ | -------- | ----------------------------------------------------------------------------------- |
| FUNC-H-01    | high     | DiffCalculator ignores `hash` — silent content divergence on size+mtime collision   |
| FUNC-H-02    | high     | PhotoOrganizer: distinct photos → same destination silently overwrite (data loss)   |
| FUNC-H-03    | high     | SFTP `mkdirRecursive` swallows ALL errors (dead conditional) — masks mkdir failures |
| FUNC-M-04    | medium   | Adapter uploads don't preserve mtime → every remote run re-copies everything        |
| FUNC-M-05    | medium   | SyncExecutor never removes emptied directories (STABILITY-M2 still open)            |
| FUNC-M-06    | medium   | `replacePathsWithVariables` prefix match without boundary → corrupts sibling paths  |
| FUNC-M-07    | medium   | `pack`: `.tar.bz2` is really Brotli; TAR size overflow ≥8 GiB; no Zip64             |
| FUNC-M-08    | medium   | pack/scanner/adapters read whole files (and whole archive) into RAM (L4)            |
| FUNC-M-09    | medium   | PhotoOrganizer accepts malformed EXIF dates → invalid destination folders           |
| FUNC-M-10    | medium   | Workflow copy/move overwrite silently + don't preserve mtime                        |
| FUNC-L-11    | low      | `delete-condition` broad catch hides failed deletions                               |
| FUNC-L-12    | low      | resolveSafePath canonicalises at validate-time only — executor TOCTOU               |
| FUNC-INFO-13 | info     | VSSProvider implemented + tested but unwired (M5)                                   |
| FUNC-INFO-14 | info     | BackupVerifier source-directed; dest-only files never verified                      |
