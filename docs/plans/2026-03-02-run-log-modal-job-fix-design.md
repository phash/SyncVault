# Run-Log Modal + Job-Scheduling Fix — Design Document

**Goal:** Resolve issues #54 (per-job run logs) and #55 (job not running / not showing)
by adding a run-log modal, enhancing per-file logging, and improving scheduler resilience
plus dashboard visibility.

---

## 1. Run-Log Modal (#54)

### Concept

A modal overlay displays the per-file log for a specific run. Accessible from:

- **Job card** on Dashboard (opens last run's log)
- **Activity list** on Dashboard (opens that run's log)
- **LogsPage** run table (opens that run's log)

### Modal Layout

```
┌─── Log: Copy A to B ─── Run 10:13:12 02.03.2026 ───── [×] ──┐
│                                                                │
│  ✅ Run gestartet                                    10:13:12  │
│  📁 OrdnerA/FileA → OrdnerB/FileA                     [OK]    │
│  📁 OrdnerA/FileB → OrdnerB/FileB  [Übersprungen: existiert]  │
│  📁 OrdnerA/FileC → OrdnerB/FileC                     [OK]    │
│  ⚠️ OrdnerA/FileD → Fehler: Zugriff verweigert                │
│  ✅ Sync abgeschlossen: 2 kopiert, 1 übersprungen    10:13:14  │
│                                                                │
└────────────────────────────────────────────────────────────────┘
```

### Color Coding

- `info` level → default text color
- `warn` level → `var(--sv-warning)` (amber)
- `error` level → `var(--sv-error)` (red)
- File paths → monospace font
- Timestamps → `var(--sv-text-secondary)`, right-aligned

### Data Flow

1. User clicks log icon → component calls `fetchRunDetails(runId)`
2. `useServiceApi.fetchRunDetails(runId)` → `GET /api/runs/:runId`
3. API already returns `{ data: { ...run, logs: [...] } }`
4. Modal renders `logs[]` as styled list items

### Component

New: `packages/app/src/renderer/components/RunLogModal.tsx`

Props:

```typescript
interface RunLogModalProps {
  runId: string;
  jobName: string;
  onClose: () => void;
}
```

### useServiceApi Addition

```typescript
fetchRunDetails: (runId: string) => Promise<Run & { logs: LogEntry[] }>;
```

---

## 2. Enhanced Per-File Logging

### Current State

The `sync-engine-service.ts` only logs:

- Run start (info)
- Per-file errors (error)
- Run summary (info)

### Enhancement

Also log **successful operations** and **skips**:

| Event          | Log Level | Message Format                    |
| -------------- | --------- | --------------------------------- |
| `file-copied`  | info      | `{source} → {dest} [OK]`          |
| `file-deleted` | info      | `{path} [gelöscht]`               |
| `file-skipped` | info      | `{path} [übersprungen: {reason}]` |
| `file-error`   | error     | `{path} → Fehler: {error}`        |

### Implementation

In `sync-engine-service.ts`, subscribe to executor events:

```typescript
executor.on('file-copied', ({ source, dest }) => {
  repos.logs.create({
    runId,
    level: 'info',
    message: `${source} → ${dest}`,
    filePath: source,
    timestamp: Date.now(),
  });
});
```

### Performance Consideration

For jobs with thousands of files, batch-insert logs using `repos.logs.createMany()`.
Collect file events in a buffer, flush every 100 entries or on completion.

---

## 3. Job-Scheduling Fix (#55)

### 3a. Silent Skip Instead of Exception

**Current behavior:** When a cron trigger fires while the job is already running:

```typescript
if (this.runningJobs.has(jobId)) {
  throw new Error(`Job "${jobId}" is already running`);
}
```

This throws, the error is caught in `scheduler.on('job:trigger')` handler, but no UI feedback.

**New behavior:**

```typescript
if (this.runningJobs.has(jobId)) {
  this.emit('job:skipped', { jobId, reason: 'already-running' });
  return; // Silent skip, no exception
}
```

New event `job:skipped` → broadcast via WebSocket → UI can show "Trigger übersprungen"

### 3b. Job Card Enhancement

Current job cards show: name, status icon, type.

Enhanced job cards show additionally:

- **Last run timestamp + status** — "Letzter Lauf: 10:13 ✅" or "Letzter Lauf: 10:13 ❌"
- **Next scheduled run** — "Nächster Lauf: 10:14" (computed from cron expression)
- **Log icon** — opens RunLogModal for last run

### Cron Next-Run Computation

Use `cron-parser` library (or compute from node-cron) to calculate next execution time.
Display relative time: "in 45 Sekunden" or absolute: "10:14".

---

## 4. Files Affected

| File                                   | Change                                    |
| -------------------------------------- | ----------------------------------------- |
| New: `components/RunLogModal.tsx`      | Modal component with log display          |
| New: `components/RunLogModal.spec.tsx` | Tests for modal                           |
| `hooks/useServiceApi.ts`               | Add `fetchRunDetails(runId)`              |
| `pages/DashboardPage.tsx`              | Add log icon to job cards + activity list |
| `pages/LogsPage.tsx`                   | Add log icon to run rows                  |
| `styles/components.css`                | Modal styles, log entry styles            |
| `i18n/locales/de.json` + `en.json`     | New keys for log modal, skip message      |
| `service/sync-engine-service.ts`       | Per-file logging + silent skip            |
| `service/routes/ws-routes.ts`          | Broadcast `job:skipped` event             |
| `hooks/useWebSocket.ts`                | Handle `job:skipped` event type           |

---

## 5. i18n Keys

```json
{
  "runLog.title": "Ausführungslog" / "Run Log",
  "runLog.noLogs": "Keine Log-Einträge" / "No log entries",
  "runLog.close": "Schließen" / "Close",
  "dashboard.lastRun": "Letzter Lauf" / "Last run",
  "dashboard.nextRun": "Nächster Lauf" / "Next run",
  "dashboard.jobSkipped": "Übersprungen: läuft noch" / "Skipped: still running",
  "log.fileCopied": "kopiert" / "copied",
  "log.fileDeleted": "gelöscht" / "deleted",
  "log.fileSkipped": "übersprungen" / "skipped"
}
```

---

## 6. Non-Goals

- No changes to the pipeline editor or workflow executor
- No new database tables (existing `logs` table is sufficient)
- No log file export (CSV export already exists on LogsPage)
- No log retention / auto-cleanup (future enhancement)
