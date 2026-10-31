# Transfer speed for running jobs — design

Date: 2026-10-31 · Status: draft for owner approval

## Intent

The owner runs a Sicherung (packed backup to the NAS) and "never knows how
it is going". While a job copies data, they want two answers at a glance:

1. **Is it still moving?**
2. **Is it fast enough?** For example, is the NAS or the network the bottleneck?

The owner asked for the numbers explicitly: **the current speed AND the
average over the whole run**.

Measured against the three product words:

- **Easy:** the answer is on screens the owner already looks at.
- **Stable:** it shows a stall honestly instead of hiding it.
- **Performant:** zero cost on the copy path. No extra I/O, and the WebSocket
  traffic stays coalesced.

## Where it shows (owner decision)

Both decisions below come from the owner, who reviewed mockups and picked
variant B.

- **Dashboard › Laufende Jobs: overview.** One row per running job with these
  columns: name, phase, current speed, Ø whole run, progress bar with percent.
  - The rows cover both classic sync jobs and workflows. Today the section
    lists `jobProgress`, which holds sync jobs only, and running workflows
    elsewhere. Both go into the same row format.
  - A stall shows as `0 B/s · seit 2 min` in a warning colour, with text and
    never colour alone.
- **Job card: details.** Variant B, with these parts:
  - title, start time, `Schritt n/m: <step label>`;
  - progress bar plus percent;
  - **a small speed curve of the recent minutes, with the run average drawn as
    a dashed line**;
  - `Jetzt <x>/s · Ø <y>/s`;
  - `<done> von <total>` in bytes;
  - each finished phase stays listed with its duration and average, e.g.
    `Phase 1 Packen: fertig in 8:12, Ø 61 MB/s`.

Mockup: `.superpowers/brainstorm/*/content/speed-layout.html`, card B and the
dashboard table. The mockup is not committed (git-ignored). Its layout is the
reference, not its pixels.

## Goals

- G1. A running **Sicherung (backup step)** reports bytes and speed in both
  phases:
  - **Packen:** 7-Zip builds the archive in staging.
  - **Kopieren aufs Ziel:** `copyVerified`, including its read-back verify.

  The unpacked/mirror-style backup format copies file by file and reports
  speed the same way.

- G2. The workflow **copy / move / destination** steps report bytes and speed.
  Today they emit no progress at all.
- G3. **Classic sync jobs** gain the whole-run average. They already have the
  current speed.
- G4. Current speed = rolling window. Average = bytes moved ÷ elapsed time of
  the run, as explained under "Definitions".
- G5. The speed curve on the job card.
- G6. Stall honesty:
  - when no bytes move, the current speed decays to **0 B/s** within the
    window;
  - the card or row shows how long the stall has lasted;
  - a frozen last value is never shown.

## Non-goals

- No remaining-time estimate (ETA). The owner did not ask for it. My call:
  keep it out, because estimates over 7-Zip compression are unreliable. It can
  be added later.
- No speed limits or throttling.
- No new upload or remote adapters. "Upload" here means copying to a NAS or
  network drive.
- No change to how much data is copied, verified or recorded.

## Anti-goals (failure even if it "works")

- A number that looks precise but lies. For example, a speed that stays at
  50 MB/s while the copy hangs, or a 7-Zip "speed" that counts compressed
  output as if it were source data without saying so.
- Any slowdown of the copy path, such as extra `stat`/reads per file, or a
  WebSocket message per chunk.
- A run reported differently because of this feature. Speed is display-only
  and never affects success or failure.

## Definitions (my calls, the builder may refine)

- **Bytes moved.** What the user perceives as the data volume of the phase:
  - **Packen:** source bytes consumed, as 7-Zip's percent × the source size
    already known to `createBackup`, which uses it as the byte weight.
  - **Kopieren:** archive bytes written (`onCopy`).
  - **Verify (read-back):** bytes read back (`onVerify`), shown as part of the
    copy phase, labelled `Prüfen`.
  - **Copy/move/destination steps and the unpacked backup:** file bytes
    written.
  - **Sync jobs:** existing `bytesCopied`.
- **Current speed.** Bytes over a rolling window of 3 s, the same constant the
  sync executor uses (`SPEED_WINDOW_MS`).
  - It must also fall when no event arrives. The UI recomputes it against the
    clock, or the engine keeps emitting while idle. Today sync progress is only
    emitted per completed file, so a single 20 GB file shows a stale value.
  - Fix this too: emit during large files at the same coalesced cadence.
- **Average:**
  - **phase average** = phase bytes ÷ phase wall time;
  - **run average** (the dashboard `Ø` and the dashed line) = all bytes moved
    in the run ÷ run wall time so far, including time spent in phases that
    move no bytes. My call: honest "how long does my backup really take per
    GB". The builder may instead use time-in-byte-moving-phases if they find
    that clearly more useful. If so, label it accordingly.
- **Units.** Formatted with the existing `formatBytes` plus `/s`. Decimal vs
  binary follows the existing helper.

## Constraints

- **Event shape.** Extend `StepProgressEvent` (`core/workflow/workflow-types.ts`)
  with optional fields only:
  - `bytesDone`, `bytesTotal`, `bytesPerSecond`, and a `phase` label
    (`pack | copy | verify | files`);
  - existing consumers keep working.
  - `SyncProgress` gains an average field, or the UI derives the average from
    run start plus `bytesCopied`. Builder's choice, but compute it in one
    place.
- **Coalescing.** Keep the existing coalescing (`BACKUP_PROGRESS_INTERVAL_MS`
  = 100 ms). New emitters use the same pattern: one coalescing clock per step.
  No per-chunk messages.
- **Curve data.** Lives in the renderer as a small ring buffer per running
  run, a few minutes at roughly 1 sample/s. Nothing is persisted.
  - A card opened mid-run starts its curve from that moment. That is
    acceptable.
- **Engine boundaries.** `copyVerified` already exposes `onCopy` / `onVerify`.
  `createBackup` already has `onTransfer(phase, bytesDone, bytesTotal)` and the
  7-Zip percent. The executor currently drops the byte numbers; wire them
  through. For copy/move/destination, add a byte hook in the operation, not in
  the executor.
- **Dist boundary.** Rebuild core after changing types before running
  service/app specs (CLAUDE.md).
- **CSP.** The curve is inline SVG generated by React (no inline `<style>`).
  The width of a bar uses `style` attributes, as today.
- **A11y.** Speeds are text, and the curve is `aria-hidden`.
  - The numbers carry the meaning.
  - `aria-live` announcements stay throttled (`ANNOUNCE_INTERVAL_MS`). Do not
    announce every speed change.
  - Respect reduced motion: the curve updates without animation.
- **i18n.** All new strings go in all five locales.
- **Tests (SDD/TDD, CLAUDE.md):**
  - unit tests for the speed and average maths, including the idle decay to 0;
  - executor tests that each step type emits bytes;
  - component tests for card and dashboard;
  - a **real e2e test**: run a Sicherung over a few MB to a tmp dest and
    assert that speed and average text appear on card and dashboard while it
    runs, and that the destination archive is correct.

## Decisions after the builder check (my calls unless marked)

- **Dashboard replaces detail with the overview (from the conversation).**
  The owner wants an overview on the dashboard and details on the card. The
  compact row replaces the embedded `WorkflowLiveStatus` on the dashboard.
  The card keeps it, extended to variant B.
- **Classic sync jobs get the same card treatment:** curve, Jetzt and Ø. They
  have no phase list, since a sync job has a single phase.
- **`fs.copyFile` stays.** Sync, copy/move/destination and the unpacked backup
  keep their opaque `copyFile` (stability: ADS, attributes, server-side copy).
  - Bytes are counted when each file completes. No streamed copy, no stat
    timer.
  - While one file runs longer than the window, the card shows
    `kopiere <name> (<size>)` instead of a stall.
  - The main case (archive to NAS) already streams through `copyVerified`, so
    it gets live bytes.
- **Coarse 7-Zip percent.** During Packen, `Jetzt` is computed between the
  last two percent changes (minimum window 3 s) and marked `≈`.
  - No stall warning in this phase.
  - The existing quiet heartbeat (`liveCard.quietSevenZip`, 60 s) stays the
    hang signal.
- **zip / tar.gz packing:** source bytes are counted per file from sizes
  `createBackup` already holds (`backup.ts:753`). With no size, the card shows
  files only and no speed.
- **Phases without moving bytes** show their label, no speed and no stall
  warning; the heartbeat covers hangs there. These phases are: local hash
  (`Prüfe Archiv`), confirm re-hash, scanning, retention.
  - The hash and confirm phases use `hashFile`'s existing progress hook, so
    they get a bar but are excluded from Ø.
  - The phase enum grows accordingly: `pack | hash | copy | verify | confirm |
files | scan`.
- **Parallel steps:** `Jetzt` is the sum of the running steps. The phase
  column reads `n Schritte`. The card lists each running step.
- **Retries:** a new attempt resets the phase counter and bar. Bytes from a
  failed attempt do not count toward the phase Ø. Their time stays in the run
  time.
- **Card total:** `<done> von <total>` is per phase, e.g. archive bytes while
  copying. Each finished phase line shows its own bytes, time and Ø.

## Already decided by the owner

- Current speed and run average, on job card and dashboard.
- Dashboard: compact overview row per running job, as in the mockup.
- Job card: detail with speed curve, variant B.
- Main case: the Sicherung (backup script).
- No ETA requested.
- The run average is stored per run and shown in the history.

## Left to the builder

- The exact names of the event fields, and whether the average is computed in
  the engine or in the renderer. It must be one place.
- Curve length, sampling rate and the scale of the y-axis (auto-scale to the
  max of the window is fine).
- How copy/move/destination expose byte progress internally.
- The layout details within the mockup's structure.

## Run history (owner decision 2026-10-31: "das soll gespeichert werden")

- **Store the run average.** Every finished run stores its average in the
  `runs` row so the owner can compare runs over days ("Montag 25 MB/s,
  Dienstag 9 MB/s").
  - This applies to sync jobs and workflows, and to every terminal status.
  - It needs a schema migration: bump `LATEST_SCHEMA_VERSION` and add nullable
    columns.
  - Old rows stay `NULL` and display `—`.
  - Update `sweepOrphanRunningRuns` only if the columns need it.
- **What is stored:** the bytes that count for the run average (see
  Definitions) and the average itself, or enough to derive it, given that
  `started_at`/`finished_at` exist. The column names are left to the builder.
- **Where it shows:**
  - the run history list or detail;
  - on the job card as `Letzter Lauf: … · Ø 25 MB/s`.
- **Phase averages** (e.g. `Kopieren aufs NAS: 30 GB in 10:12, Ø 48 MB/s`) go
  into the run log as one line per finished phase. That way they survive with
  the run. My call: a log line rather than new tables; the builder may choose
  a structured column if the log does not persist `info` lines.
- **Run average definition (my proposal; the owner did not object):**
  - for a Sicherung, **source data size ÷ total run time**;
  - for sync jobs and copy steps, bytes copied ÷ total run time.

  It is display-only and never affects the run status.
