# Transfer Speed Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Running jobs show the current speed, the run average and a speed curve.
The overview goes on the dashboard, the details go on the job card, and the
run average is stored per run and shown in the history.

**Architecture:**

- **Engine.** The engine already knows the bytes. It forwards them on the
  existing coalesced events:
  - `StepProgressEvent` for workflow steps;
  - `SyncProgress` for sync jobs.
- **Run average.** Its byte count is stored in a new nullable
  `runs.throughput_bytes` column.
- **One maths module.** All speed and average maths lives in ONE browser-safe
  core module. The engine (for phase log lines) and the renderer (live
  numbers, curve, history) both import it.

**Tech Stack:** TypeScript strict, Vitest, better-sqlite3, React 19, Playwright.

**Spec:** `docs/superpowers/specs/2026-10-31-transfer-speed-design.md`

## Global Constraints

- Speed is display-only. It never changes a run's status, its files or its
  ledger.
- No extra I/O on the copy path:
  - `fs.copyFile` stays;
  - no streamed copy, no stat timer;
  - the file size comes from the `stat` that `preserveTimes` already does.
- Rolling window = `SPEED_WINDOW_MS = 3000`. Existing coalescing stays: every
  new emitter uses one clock per step at `BACKUP_PROGRESS_INTERVAL_MS = 100`.
  There is no message per chunk.
- New `StepProgressEvent` / `SyncProgress` fields are optional. Old consumers
  keep working.
- Run average for a Sicherung = source bytes packed ÷ run wall time. For
  sync jobs and copy steps = bytes copied ÷ run wall time. Old rows have
  `NULL` and show `—`.
- During Packen (7-Zip), `Jetzt` is approximate and marked `≈`, with no stall
  warning there. Phases without moving bytes (`hash`, `confirm`, `scan`)
  show no speed and no stall warning.
- A retry resets the phase counter and bar. Bytes from a failed attempt do not
  count toward the phase Ø.
- Inline SVG via React only, with no inline `<style>` (CSP). The curve is
  `aria-hidden`; numbers carry the meaning. `aria-live` stays throttled by
  `ANNOUNCE_INTERVAL_MS`. Under reduced motion the curve does not animate.
- Every new string goes into all five locales (de, en, it, fr, es).
- After any core type change, run
  `npm run build --workspace=@syncvault/core` before service/app specs.
  Before a single e2e spec, also run `cd packages/app && npx vite build &&
node scripts/copy-workspace-deps.mjs`.
- Run `npm run ci:local:fast` before each commit and the full
  `npm run ci:local` before merge. Use Conventional Commits with the
  attribution line.

## Review Focus

1. **A 7-Zip pack of one huge file** sits at the same percent for > 3 s. The
   card must show `≈ <last value>` and must not show `0 B/s` or a stall
   warning. Test: Task 1 `CoarseSpeedMeter` and Task 6
   `WorkflowLiveStatus` "pack phase never warns".
2. **A copy that really hangs mid-`copyVerified`.** `Jetzt` must decay to
   `0 B/s` within 3 s, and the stall text must count up. Test: Task 1
   "decays to 0 when no sample arrives", and Task 7 dashboard "stalled row".
3. **A sync job copying one 20 GB file** gets no completion event for
   minutes. The card must show `kopiere <name> (20 GB)`, not a stall. Test:
   Task 4 "emits before a large file", Task 6 "big file in flight".
4. **The copy retry inside `transferVerified`** (attempt 2 starts at 0 bytes).
   The phase bar must restart and the phase Ø must exclude attempt 1. Test:
   Task 2 "retry resets the copy phase".
5. **A run cancelled or failed halfway.** The history must still store
   `throughput_bytes` for the work done, and a run with zero duration must
   never show `Infinity`/`NaN`. Test: Task 1 "zero elapsed is null", Task 5
   "cancelled run keeps throughput".

---

### Task 1: Speed maths module (core, browser-safe)

**Files:**

- Create: `packages/core/src/models/transfer-speed.ts`
- Create: `packages/core/src/models/transfer-speed.spec.ts`
- Modify: `packages/core/src/index.ts`, to export it next to the other
  browser-safe model exports
- Modify: `packages/core/src/sync-engine/sync-executor.ts:924-930`. Delete the
  local `SPEED_WINDOW_MS` and import it from the new module.

**Interfaces:**

- Produces:
  - `export const SPEED_WINDOW_MS = 3000;`
  - `export class SpeedMeter { constructor(windowMs?: number); sample(bytesDone: number, now: number): void; bytesPerSecond(now: number): number; reset(): void; }`
    — rolling window. `bytesPerSecond(now)` trims against `now`, NOT against
    the last sample, so it decays to 0 when no sample arrives.
  - `export class CoarseSpeedMeter { sample(bytesDone: number, now: number): void; bytesPerSecond(): number; reset(): void; }`
    — for 7-Zip. It measures between the last two DIFFERENT byte values, with
    a minimum span of `SPEED_WINDOW_MS`. It never decays and returns 0 until
    two different values exist.
  - `export function averageBytesPerSecond(bytes: number | null, startedAt: number, endAt: number): number | null`
    — `null` when bytes is `null` or elapsed ≤ 0.
  - `export function formatPhaseSummary(bytes: number, durationMs: number): { bytes: number; durationMs: number; bytesPerSecond: number | null }`
  - `export type TransferPhaseLabel = 'pack' | 'hash' | 'copy' | 'verify' | 'confirm' | 'files' | 'scan';`
  - `export const BYTE_MOVING_PHASES: ReadonlySet<TransferPhaseLabel>`
    = `{'pack','copy','verify','files'}`.

- [ ] **Step 1: Write the failing tests** in `transfer-speed.spec.ts`:
  - `SpeedMeter` "measures bytes over the window": samples (0 at t=0),
    (3 000 000 at t=1000) give `bytesPerSecond(1000) === 3_000_000`.
  - "decays to 0 when no sample arrives": same samples, then
    `bytesPerSecond(1000 + 3001) === 0`.
  - "reset starts a fresh window": after `reset()`, a sample of 0 at t=5000
    gives `bytesPerSecond(5000) === 0` (retry case).
  - `CoarseSpeedMeter` "holds its value while the percent stands still":
    samples (0, t=0) and (60e6, t=1000), then repeated (60e6) at t=10 000. The
    result is `60e6 / 3` (the span is clamped to 3000 ms) and does not decay.
  - `averageBytesPerSecond(30e9, 0, 1_200_000) === 25e6`.
    `averageBytesPerSecond(5, 10, 10) === null`.
    `averageBytesPerSecond(null, 0, 1000) === null`.
  - `BYTE_MOVING_PHASES.has('hash') === false`.
- [ ] **Step 2:** Run `npx vitest run packages/core/src/models/transfer-speed.spec.ts`.
      Expected: FAIL, module not found.
- [ ] **Step 3:** Implement the module. It has zero `node:*` imports
      (renderer bundle). Switch `sync-executor.ts` to import `SPEED_WINDOW_MS`.
- [ ] **Step 4:** Run the spec plus `sync-executor.spec.ts`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): shared speed and average maths for transfers`.

### Task 2: Backup step reports bytes, phase and speed

**Files:**

- Modify: `packages/core/src/workflow/workflow-types.ts:131-145`
  (`StepProgressEvent`)
- Modify: `packages/core/src/workflow/operations/backup.ts`, in these places:
  - `TransferPhase` at :145 adds `'hash'`;
  - the hash at :1240 passes an `onChunk` that calls
    `ctx.onTransfer?.('hash', done, total)`;
  - `onFile` at :103 gains a 4th parameter `sizeBytes?: number` from the
    `sizes` map at :753, for the zip/tar.gz/unpacked writers;
  - `onPercent` callers already weight by bytes;
  - `BackupArtifactResult` at :151 gains `sourceBytes: number`, the sum of
    `sizes` of the files that went in.
- Modify: `packages/core/src/workflow/workflow-executor.ts`, in these places:
  - :1450-1560: one `SpeedMeter` per byte phase, plus a `CoarseSpeedMeter` for
    `pack` with 7z;
  - :1739: `ctx.written` gains `sourceBytes`;
  - :251: the `RunContext.written` type.
- Test: `packages/core/src/workflow/workflow-executor.spec.ts`, new describe
  `transfer speed (backup)`. Use the existing backup-step harness and fake
  7-Zip from the 0.10.4 §B.3 percent tests.

**Interfaces:**

- Consumes (from Task 1): `SpeedMeter`, `CoarseSpeedMeter`,
  `TransferPhaseLabel`, `formatPhaseSummary`.
- Produces: `StepProgressEvent` optional fields:
  ```ts
  phase?: TransferPhaseLabel;
  bytesDone?: number;      // within the current phase attempt
  bytesTotal?: number;     // phase total when known
  bytesPerSecond?: number; // Jetzt for this phase
  approximate?: boolean;   // true while phase === 'pack' via 7-Zip
  runBytes?: number;       // this step's contribution to the run average so far (source bytes packed / bytes copied); monotonic within the step
  ```
  `RunContext.written` value becomes `{ files: number; bytes: number; sourceBytes: number }`.

**Rules:**

- `runBytes`:
  - for 7z = `floor(percent / 100 × totalWeight)`;
  - for zip/tar.gz/unpacked = the running sum of `sizeBytes` from `onFile`;
  - unchanged during hash/copy/verify/confirm.
- A new attempt of a phase is detected when `onTransfer(phase, 0, …)` arrives
  for a phase whose meter already saw bytes. It resets that phase's meter and
  `bytesDone`.
- When the phase changes, and once more at step end, emit one `step:log` at
  level `info`. The text is built from `formatPhaseSummary`, e.g.
  `Phase pack: 31.2 GB in 8:12, avg 61.0 MB/s`. Write the log text in English,
  like the other run-log lines. Skip phases outside `BYTE_MOVING_PHASES`.

- [ ] **Step 1: Write the failing tests:**
  - "7z pack reports approximate bytes from the percent": fake 7-Zip emits
    50 %. The last `step:progress` has `phase: 'pack'`, `approximate: true`,
    and `runBytes === floor(0.5 × totalWeight)`.
  - "copy phase reports bytes and a speed": with a staging root, the progress
    events in phase `copy` end with `bytesDone === bytesTotal ===` archive size
    and `bytesPerSecond >= 0`.
  - "hash phase carries no speed": the events with `phase: 'hash'` have
    `bytesPerSecond` undefined.
  - "retry resets the copy phase": force one `BACKUP_VERIFY_MISMATCH` on
    attempt 1 (existing I-6 test hook). The first copy event after the retry
    has `bytesDone` ≤ the chunk size.
  - "phase summary lines land in the run log": `step:log` messages match
    `/^Phase pack: .* avg .*\/s$/` and `/^Phase copy: /`.
  - "unpacked backup counts source bytes": unpacked backup of two files of
    1000 and 2000 bytes. The last event has `runBytes === 3000`, and
    `ctx.written` `sourceBytes === 3000`.
  - "progress stays coalesced": a 2000-file backup emits fewer
    `step:progress` events than files plus phases × 20.
- [ ] **Step 2:** Run `npx vitest run packages/core/src/workflow/workflow-executor.spec.ts -t "transfer speed"`. Expected: FAIL.
- [ ] **Step 3:** Implement per the Interfaces and Rules above. The
      `progressSample` stays the single object re-sent whole (existing B.3
      pattern).
- [ ] **Step 4:** Run the spec, then the full `npm run test:core`. Expected: PASS
      (existing §B.3/§C tests unchanged).
- [ ] **Step 5:** Commit `feat(core): Sicherung reports bytes, phase and speed while it runs`.

### Task 3: copy / move / destination steps report bytes

**Files:**

- Modify: `packages/core/src/workflow/operations/copy.ts`, in these places:
  - `CopyOptions` gets `onFileStart?: (src: string) => void` and
    `onFileCopied?: (src: string, sizeBytes: number) => void`;
  - `preserveTimes` at :339 returns the `srcStat.size` it already reads
    (`Promise<number | null>`);
  - `copyFileTo` calls the hooks; `moveFiles` passes them through.
- Modify: `packages/core/src/workflow/workflow-executor.ts`. `copyOptions(signal)`
  takes a `progress` argument. The `copy` (:1206), `move` (:1219) and
  `destination` (:2084) cases emit coalesced `step:progress` with
  `phase: 'files'`, `filesCopied`, `filesTotal = inputs.length`,
  `currentFile`, `bytesDone`, `bytesPerSecond`, `runBytes = bytesDone`. The
  events have no `bytesTotal`, because there is no pre-stat.
- Test: `packages/core/src/workflow/operations/copy.spec.ts`,
  `workflow-executor.spec.ts`, describe `transfer speed (copy steps)`.

**Interfaces:**

- Consumes: `SpeedMeter` (Task 1), the `StepProgressEvent` fields (Task 2).
- Produces: `CopyOptions.onFileStart`, `CopyOptions.onFileCopied`.

- [ ] **Step 1: Write the failing tests:**
  - `copy.spec.ts` "copyFileTo reports the copied size without an extra
    stat": spy on `fs.stat`. Copying a 1234-byte file calls `onFileCopied`
    with 1234, and `fs.stat` is called exactly as often as before the change
    (once, in `preserveTimes`).
  - "skipIdentical reports no bytes": an identical destination is skipped and
    `onFileCopied` is not called.
  - The executor copy step over 3 files of 100 bytes each: the last event has
    `phase: 'files'`, `filesCopied: 3`, `bytesDone: 300`, `runBytes: 300`.
  - The same for a `move` step and a `destination` step.
- [ ] **Step 2:** Run `npx vitest run packages/core/src/workflow -t "transfer speed|reports the copied size"`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm run test:core`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): copy, move and destination steps report bytes and speed`.

### Task 4: Sync jobs — run start, big file in flight

**Files:**

- Modify: `packages/core/src/models/types.ts:367-388` (`SyncProgress`)
- Modify: `packages/core/src/sync-engine/sync-executor.ts`. In the copy loop
  around :290-315, emit a progress sample BEFORE `copyOne` when
  `action.fileInfo.size >= BIG_FILE_BYTES`. In `emitProgress` at :880, set the
  new fields.
- Test: `packages/core/src/sync-engine/sync-executor.spec.ts`, describe
  `transfer speed (sync)`.

**Interfaces:**

- Produces:
  - `SyncProgress` optional fields:
    - `runStartedAt?: number`, the executor's start of this pass;
    - `currentFileBytes?: number`, the size of the file being copied right
      now, set only on the pre-copy sample.
  - `export const BIG_FILE_BYTES = 64 * 1024 * 1024;` in `sync-executor.ts`.

- [ ] **Step 1: Write the failing tests:**
  - "emits before a large file": a plan with one action of size
    `BIG_FILE_BYTES` (fake fs or a sparse file). One `progress` event before
    the copy completes has `currentFileBytes === BIG_FILE_BYTES` and
    `currentFile` = that path.
  - "small files emit no pre-copy sample": 3 files of 10 bytes give exactly 3
    progress events (as today).
  - "every sample carries runStartedAt": the value is identical across the
    run.
- [ ] **Step 2:** Run `npx vitest run packages/core/src/sync-engine/sync-executor.spec.ts -t "transfer speed"`. Expected: FAIL.
- [ ] **Step 3:** Implement. The `AbortSignal` checks in the copy and delete
      loops must stay untouched (STABILITY-H1).
- [ ] **Step 4:** Run `npm run test:core`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): sync progress says when a large file is in flight`.

### Task 5: Store the run average (`runs.throughput_bytes`)

**Files:**

- Modify: `packages/core/src/db/database.ts`:
  - `LATEST_SCHEMA_VERSION = 12`;
  - the V12 block after :419: `ALTER TABLE runs ADD COLUMN throughput_bytes INTEGER`.
    It is idempotent: skip when `PRAGMA table_info(runs)` already lists the
    column.
- Modify: `packages/core/src/db/repositories/run-repository.ts`, in these
  places:
  - `RunRow` gets `throughput_bytes: number | null`;
  - `rowToRun` maps it to `throughputBytes`;
  - `updateStats` accepts `throughputBytes`.
- Modify: `packages/core/src/models/types.ts`. `Run` gets
  `throughputBytes: number | null`.
- Modify: `packages/core/src/workflow/workflow-types.ts`. `RunSummaryEvent`
  gets `throughputBytes: number`.
- Modify: `packages/core/src/workflow/workflow-executor.ts:436-497`.
  `throughputBytes` = the sum of `written.sourceBytes` over backup steps plus
  the final `runBytes` of the copy/move/destination steps. The executor keeps
  a `Map<stepId, number>` updated wherever it emits `runBytes`.
- Modify: `packages/service/src/services/sync-engine-service.ts`, in these
  places:
  - :1037: workflow `updateStats` adds `throughputBytes: summary.throughputBytes`;
  - :1679: sync `totals` adds `throughputBytes: totals.bytesTotal`. That is
    bytes copied; it is written also when cancelled (REL-05 path).
- Check the route schema/serializer for `GET /api/runs`. If it whitelists
  fields, add `throughputBytes`.
- Tests: `database.spec.ts` (V11→V12 migration keeps rows, the new column is
  NULL), `run-repository.spec.ts`, the service spec next to the existing
  `workflow runs in the run history (0.10.4)` describe.

**Interfaces:**

- Consumes: the `runBytes` emitted in Tasks 2 and 3, `written.sourceBytes`.
- Produces: `Run.throughputBytes: number | null`,
  `RunSummaryEvent.throughputBytes: number`.

- [ ] **Step 1: Write the failing tests:**
  - "V12 adds throughput_bytes and keeps existing runs": open a V11 fixture
    DB with one run, migrate, `throughputBytes === null`, and the other fields
    are unchanged.
  - "migration is idempotent": run `initDatabase` twice and get no error.
  - `run-repository.spec.ts`: `updateStats(id, { throughputBytes: 42 })`
    then `findById(id).throughputBytes === 42`.
  - Service: a finished workflow backup run over 3000 source bytes gives a
    `runs` row with `throughputBytes === 3000`. A finished sync run copying
    500 bytes gives 500.
  - Service: "cancelled run keeps throughput": cancel a sync after the first
    file. The row has status `cancelled` and `throughputBytes` equals the
    bytes copied.
- [ ] **Step 2:** Rebuild core. Run
      `npx vitest run packages/core/src/db packages/service/src/services`.
      Expected: FAIL.
- [ ] **Step 3:** Implement. Do not touch `sweepOrphanRunningRuns`: the new
      column needs nothing there.
- [ ] **Step 4:** Rebuild core. Run `npm run test:core && npm run test:service`.
      Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): runs store the bytes behind the run average`.

### Task 6: Job card variant B (curve, Jetzt, Ø, phases, last run)

**Files:**

- Create: `packages/app/src/renderer/hooks/useSpeedHistory.ts` with spec
- Create: `packages/app/src/renderer/components/SpeedCurve.tsx` with spec
- Create: `packages/app/src/renderer/components/TransferStats.tsx` with spec
- Modify: `packages/app/src/renderer/hooks/useWorkflowProgress.ts:22, 284-300`.
  Each step stores `phase`, `bytesDone`, `bytesTotal`, `bytesPerSecond`,
  `approximate` and `runBytes`, plus `lastBytesAt` (when `bytesDone` last
  changed). It keeps `finishedPhases: { phase; bytes; durationMs }[]`, filled
  when `phase` changes.
- Modify: `packages/app/src/renderer/components/WorkflowLiveStatus.tsx`, to
  render `TransferStats` and `SpeedCurve` under the bar, and the finished
  phases list.
- Modify: `packages/app/src/renderer/components/JobCard.tsx:172-180, 360-395`.
  The sync live strip uses `TransferStats` and `SpeedCurve`. The meta row
  adds `Ø <x>/s` to "Letzter Lauf" when
  `averageBytesPerSecond(lastRun.throughputBytes, …)` is not null.
- Modify: locale files (5), new keys under `liveCard.*`, listed below.
- Test: component specs next to each file, plus
  `WorkflowLiveStatus.spec.tsx` and `JobCard.spec.tsx`.

**Interfaces:**

- Consumes: Task 1 (`SpeedMeter`, `averageBytesPerSecond`,
  `BYTE_MOVING_PHASES`); the fields from Tasks 2-5.
- Produces:
  - `useSpeedHistory(key: string, bytesPerSecond: number | null): number[]`.
    It keeps one ring buffer per key at module level. It takes one sample per
    1000 ms on its own timer (`null` is stored as 0) and holds at most
    `SPEED_HISTORY_SAMPLES = 180` (3 min). The buffer is dropped when the key
    changes.
  - `<SpeedCurve samples={number[]} averageBytesPerSecond={number | null} />`.
    It is an SVG with `aria-hidden="true"` and `viewBox="0 0 200 44"`, scaled
    to the max of the samples and the average. The average is drawn as a
    `<line strokeDasharray="3 3">`. There is no CSS animation.
  - `<TransferStats current={number | null} average={number | null} approximate={boolean} stalledForMs={number | null} bigFile={{ name: string; bytes: number } | null} />`.
    It renders the text described in the rules below.

**Live run-average source:**

- Workflows: `sum(step.runBytes) / (now - run.startedAt)`, through
  `averageBytesPerSecond`.
- Sync jobs: `bytesCopied / (now - runStartedAt)`.
- The card recomputes `Jetzt` from the latest event value. When
  `now - lastBytesAt > SPEED_WINDOW_MS` and the phase is in
  `BYTE_MOVING_PHASES` and not approximate, `Jetzt` is 0 and `stalledForMs`
  is set.

**New i18n keys (de shown; translate for en/it/fr/es):**

- `liveCard.speedNow` "Jetzt {{speed}}"
- `liveCard.speedNowApprox` "Jetzt ≈ {{speed}}"
- `liveCard.speedAvg` "Ø {{speed}}"
- `liveCard.stalled` "0 B/s · seit {{duration}}"
- `liveCard.bigFile` "kopiere {{name}} ({{size}})"
- `liveCard.phase.pack` "Packen", `.hash` "Archiv prüfen", `.copy`
  "Kopieren aufs Ziel", `.verify` "Prüfen", `.confirm` "Abschluss prüfen",
  `.files` "Kopieren", `.scan` "Suchen"
- `liveCard.phaseDone` "{{phase}}: fertig in {{duration}}, Ø {{speed}}"
- `jobs.cardLastRunAvg` "Ø {{speed}}"
- `liveCard.bytesOf` "{{done}} von {{total}}"

**Rendering rules for `TransferStats`:**

- `bigFile` set: `liveCard.bigFile`.
- `stalledForMs` set: `liveCard.stalled`, with class `sv-transfer--stalled`,
  warning colour plus text.
- Otherwise: `speedNow` (or `speedNowApprox`) · `speedAvg`.
- A `null` value renders `—`.

- [ ] **Step 1: Write the failing tests:**
  - `useSpeedHistory`: with fake timers, 5 ticks at 1000 → buffer length 5.
    After 200 ticks the length is 180. A changed key gives length 0.
  - `SpeedCurve`: `aria-hidden="true"`, one `polyline`, and one dashed `line`
    at the y matching the average. Empty samples render no polyline.
  - `TransferStats`: "Jetzt 48.2 MB/s · Ø 41.7 MB/s"-style text (use
    `formatBytes`); `approximate` shows `≈`; `stalledForMs = 120000` shows
    `seit 2 min` and has class `sv-transfer--stalled`; `bigFile` text wins
    over stall.
  - `WorkflowLiveStatus` "pack phase never warns": a step in `pack`,
    `approximate: true`, `lastBytesAt` 30 s old. No `sv-transfer--stalled`,
    and the text shows `≈`.
  - `WorkflowLiveStatus` "copy stall shows": a step in `copy`, `lastBytesAt`
    5 s old. The stall text is present.
  - `WorkflowLiveStatus` "hash phase shows no speed": no `Jetzt` text.
  - `WorkflowLiveStatus` "finished phases stay listed": after the phase
    changes from pack to copy, the text matches
    `/Packen: fertig in .*, Ø /`.
  - `JobCard` "big file in flight": `liveProgress.currentFileBytes` set,
    `currentFile` "a.iso". The text is `kopiere a.iso (…)`.
  - `JobCard` "last run average": `lastRun.throughputBytes = 30e9`, duration
    20 min. The meta row contains `Ø 25` (formatBytes of 25e6). With
    `throughputBytes: null` there is no Ø text.
  - Locale parity: the existing locale key-parity spec passes with the new
    keys in all 5.
- [ ] **Step 2:** Run `npm run test:app -- WorkflowLiveStatus JobCard SpeedCurve TransferStats useSpeedHistory`. Expected: FAIL.
- [ ] **Step 3:** Implement. Render the layout from the mockup card B: title,
      `Schritt n/m`, bar plus percent, curve, the Jetzt/Ø line, `bytesOf` (phase
      bytes when `bytesTotal` is known), the finished phases list. Styles go in
      the existing CSS file next to `.sv-wf-live` and use tokens.
- [ ] **Step 4:** Run `npm run test:app`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(app): job card shows current speed, run average and a speed curve`.

### Task 7: Dashboard overview rows

**Files:**

- Create: `packages/app/src/renderer/components/RunningJobRow.tsx` with spec
- Modify: `packages/app/src/renderer/pages/DashboardPage.tsx:366-460`. Sync
  jobs (`jobProgress`) and running workflows (`runningWorkflows`) both render
  `RunningJobRow`, in one list. This replaces the embedded
  `WorkflowLiveStatus` at :444.
- Modify: locale files (5), new keys `dashboard.colPhase`, `dashboard.colNow`,
  `dashboard.colAvg`, `dashboard.colProgress`, `dashboard.stepsParallel`
  "{{count}} Schritte".
- Test: `RunningJobRow.spec.tsx`, `DashboardPage.spec.tsx`.

**Interfaces:**

- Consumes: `TransferStats` (Task 6) for the Jetzt cell and
  `averageBytesPerSecond` (Task 1).
- Produces:
  `<RunningJobRow name={string} phaseLabel={string} current={number | null} average={number | null} approximate={boolean} stalledForMs={number | null} bigFile={…} percent={number | null} />`.
  The props reuse Task 6's live-value derivation. Extract that derivation into
  `packages/app/src/renderer/utils/live-transfer.ts`, as
  `deriveWorkflowLive(run, now)` and `deriveSyncLive(progress, now)`, both
  returning these props. Task 6 and Task 7 call it; there is one derivation.

**Parallel steps:**

- `current` = the sum over running steps.
- `phaseLabel` = `dashboard.stepsParallel` when more than one step runs.

- [ ] **Step 1: Write the failing tests:**
  - `RunningJobRow` renders 5 cells: name, phase, Jetzt, Ø, progress bar with
    `role="progressbar"` and `aria-valuenow`.
  - "stalled row": `stalledForMs = 120000` gives the text `0 B/s · seit 2 min`
    with the stalled class.
  - `deriveWorkflowLive` "parallel steps sum": two running steps at 10 and
    20 MB/s give `current === 30e6` and the label `2 Schritte`.
  - `DashboardPage`: one running sync and one running workflow give two
    `RunningJobRow`s, and no `workflow-live-*` test id on the dashboard. The
    existing "Läuft gerade" count is unchanged.
- [ ] **Step 2:** Run `npm run test:app -- RunningJobRow DashboardPage live-transfer`. Expected: FAIL.
- [ ] **Step 3:** Implement. Then move Task 6's inline derivation into
      `live-transfer.ts` so both use it.
- [ ] **Step 4:** Run `npm run test:app`. Expected: PASS. Run `npm run check:bundle-size`.
      Expected: within budget.
- [ ] **Step 5:** Commit `feat(app): dashboard lists running jobs with speed and run average`.

### Task 8: Run history shows the average

**Files:**

- Modify: `packages/app/src/renderer/pages/LogsPage.tsx`: the run list gets a
  `Ø` column with
  `averageBytesPerSecond(run.throughputBytes, run.startedAt, run.finishedAt ?? run.startedAt)`;
  `null` shows `—`.
- Modify: locale files (5), new key `logs.colAvgSpeed` "Ø Geschwindigkeit".
- Test: `LogsPage.spec.tsx`

- [ ] **Step 1: Write the failing tests:** a run with `throughputBytes 30e9`
      over 20 min shows `25` in its Ø cell. A run with `null` shows `—`. A running
      run (`finishedAt null`) shows `—`, not `Infinity`.
- [ ] **Step 2:** Run `npm run test:app -- LogsPage`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm run test:app`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(app): run history shows the average speed per run`.

### Task 9: Real e2e, docs, full gate

**Files:**

- Create: `packages/app/e2e/tests/23-transfer-speed.spec.ts`. Follow
  `21-live-card.spec.ts`: its 7z Sicherung setup and the slow fake source it
  uses to keep a run alive.
- Modify: `CHANGELOG.md` (Unreleased › Added), `planung/status-and-backlog.md`.
- Modify: `CLAUDE.md`, one line under the stability rules: "Speed is
  display-only; `throughput_bytes` is the only stored value; maths lives in
  `core/models/transfer-speed.ts`".

- [ ] **Step 1: Write the e2e tests:**
  - "a running Sicherung shows Jetzt and Ø on the card and the dashboard":
    a 7z Sicherung over ~20 MB to a tmp dest. While it runs:
    - the card shows text matching `/Jetzt/` and `/Ø/`, and an
      `svg[aria-hidden="true"]` curve;
    - the dashboard row shows `/Ø/`.

    After it finishes, the destination contains exactly one `.7z` whose
    SHA-256 matches the ledger row (existing helper).

  - "the run history keeps the average": after the run, Logs shows a `Ø`
    value other than `—` for that run.
  - "a sync job shows the run average": a two-folder sync of ~10 MB. The
    card shows `/Ø/` while running, or after it, in "Letzter Lauf". The files
    exist in the destination with identical bytes.

- [ ] **Step 2:** Run `cd packages/app && npx vite build && node scripts/copy-workspace-deps.mjs && npx playwright test e2e/tests/23-transfer-speed.spec.ts`. Expected: PASS
      (the implementation already exists; if it fails, fix the cause in the
      owning task's code).
- [ ] **Step 3:** Update the docs per Files.
- [ ] **Step 4:** Run `npm run ci:local`. Expected: every job green, with an
      e2e count of 84 + 3.
- [ ] **Step 5:** Commit `test(app): real e2e for transfer speed; docs`.
