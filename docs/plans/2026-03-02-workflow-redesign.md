# Workflow-Prozess Redesign — Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Overhaul the workflow experience — card-based job overview with live pipeline visualization, a wizard for creating workflows from templates, and an improved pipeline editor with drag & drop.

**Architecture:** Bottom-up: Backend step-level events first, then shared hooks, then UI components. Each task builds on the previous. The WorkflowExecutor emits granular step events via EventEmitter, the service forwards them over WebSocket, a new React hook aggregates them, and three new UI layers consume the data (JobCard, Wizard, Editor improvements).

**Tech Stack:** TypeScript, React 19, @xyflow/react, Fastify WebSocket, EventEmitter, CSS custom properties, Vitest + @testing-library/react, react-i18next

---

## Task 1: Step-Level Events in WorkflowExecutor

**Files:**

- Modify: `packages/core/src/workflow/workflow-executor.ts`
- Modify: `packages/core/src/workflow/workflow-types.ts`
- Test: `packages/core/src/workflow/workflow-executor.spec.ts`

This task adds granular step-level events to the executor so the frontend can track which step is running, see per-file log messages, and receive a run summary.

**Step 1: Add new event types to workflow-types.ts**

Add after the existing `StepResult` interface (around line 45):

```typescript
/** Granular event emitted when a workflow step begins execution. */
export interface StepStartedEvent {
  runId: string;
  workflowId: string;
  stepId: string;
  stepType: WorkflowStepType;
  stepIndex: number;
  totalSteps: number;
}

/** Per-file progress within a single step. */
export interface StepProgressEvent {
  runId: string;
  stepId: string;
  filesCopied: number;
  filesTotal: number;
  currentFile: string;
}

/** Emitted when a step finishes (success or error). */
export interface StepCompletedEvent {
  runId: string;
  stepId: string;
  status: 'success' | 'error';
  durationMs: number;
  error?: string;
}

/** Log line emitted during step execution. */
export interface StepLogEvent {
  runId: string;
  stepId: string;
  timestamp: number;
  message: string;
  level: 'info' | 'warn' | 'error';
}

/** Summary emitted once the entire workflow run completes. */
export interface RunSummaryEvent {
  runId: string;
  workflowId: string;
  success: boolean;
  durationMs: number;
  filesScanned: number;
  filesCopied: number;
  bytesTransferred: number;
  errors: number;
  skipped: number;
  stepResults: Array<{
    stepId: string;
    stepType: string;
    status: 'success' | 'error';
    durationMs: number;
  }>;
}
```

Export all new types from `packages/core/src/workflow/workflow-types.ts` and from `packages/core/src/index.ts`.

**Step 2: Extend WorkflowExecutor event interfaces**

In `workflow-executor.ts`, update `WorkflowExecutorEvents` to include:

```typescript
export interface WorkflowExecutorEvents {
  progress: (event: WorkflowProgressEvent) => void;
  finished: (event: WorkflowFinishedEvent) => void;
  'step:started': (event: StepStartedEvent) => void;
  'step:progress': (event: StepProgressEvent) => void;
  'step:completed': (event: StepCompletedEvent) => void;
  'step:log': (event: StepLogEvent) => void;
  'run:summary': (event: RunSummaryEvent) => void;
}
```

**Step 3: Update `execute()` to accept a `runId` and emit `run:summary`**

Change the signature of `execute` to:

```typescript
async execute(workflow: Workflow, runId: string): Promise<WorkflowRunResult>
```

At the end of `execute()`, after `emitFinished`, emit `run:summary`:

```typescript
this.emit('run:summary', {
  runId,
  workflowId: workflow.id,
  success,
  durationMs: finishedAt - startedAt,
  filesScanned: 0, // populated by step-level tracking
  filesCopied: 0,
  bytesTransferred: 0,
  errors: results.filter((r) => !r.success).length,
  skipped: 0,
  stepResults: results.map((r, i) => ({
    stepId: r.stepId,
    stepType: workflow.steps.find((s) => s.id === r.stepId)?.type ?? 'unknown',
    status: r.success ? ('success' as const) : ('error' as const),
    durationMs: 0, // to be tracked per step
  })),
} satisfies RunSummaryEvent);
```

**Step 4: Update `executeStep()` to emit step:started, step:completed, step:log**

In `executeStep`, the `runId` needs to be threaded through. Add `runId: string` parameter to `executeStep`, `executeSteps`, `followEdges`, and `runStep`.

Before the while-loop in `executeStep`:

```typescript
const stepIndex = workflow.steps.findIndex((s) => s.id === step.id);
const stepStartTime = Date.now();
this.emit('step:started', {
  runId,
  workflowId: workflow.id,
  stepId: step.id,
  stepType: step.type,
  stepIndex,
  totalSteps: workflow.steps.length,
} satisfies StepStartedEvent);
```

After success in the try block:

```typescript
this.emit('step:completed', {
  runId,
  stepId: step.id,
  status: 'success',
  durationMs: Date.now() - stepStartTime,
} satisfies StepCompletedEvent);
```

After failure (when `attempt >= maxAttempts`):

```typescript
this.emit('step:completed', {
  runId,
  stepId: step.id,
  status: 'error',
  durationMs: Date.now() - stepStartTime,
  error,
} satisfies StepCompletedEvent);
```

In `runStep`, emit `step:log` for key operations. For example, in the `source` case:

```typescript
this.emit('step:log', {
  runId,
  stepId: step.id,
  timestamp: Date.now(),
  message: `Scanning source: ${sourcePath}`,
  level: 'info',
} satisfies StepLogEvent);
```

In the `copy` case (after `copyFiles`):

```typescript
this.emit('step:log', {
  runId,
  stepId: step.id,
  timestamp: Date.now(),
  message: `Copied ${inputPaths.length} files to ${destPath}`,
  level: 'info',
} satisfies StepLogEvent);
```

**Step 5: Write tests**

Create/extend `packages/core/src/workflow/workflow-executor.spec.ts`:

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WorkflowExecutor } from './workflow-executor.js';
import type {
  Workflow,
  StepStartedEvent,
  StepCompletedEvent,
  RunSummaryEvent,
} from './workflow-types.js';

describe('WorkflowExecutor step events', () => {
  let executor: WorkflowExecutor;

  beforeEach(() => {
    executor = new WorkflowExecutor();
  });

  it('emits step:started and step:completed for each step', async () => {
    const started: StepStartedEvent[] = [];
    const completed: StepCompletedEvent[] = [];
    executor.on('step:started', (e) => started.push(e));
    executor.on('step:completed', (e) => completed.push(e));

    const workflow: Workflow = {
      id: 'wf-1',
      name: 'Test',
      description: '',
      enabled: true,
      steps: [
        { id: 's1', type: 'source', config: { path: __dirname }, retryCount: 0, retryDelayMs: 0 },
      ],
      edges: [],
      triggers: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    await executor.execute(workflow, 'run-1');

    expect(started).toHaveLength(1);
    expect(started[0].stepId).toBe('s1');
    expect(started[0].runId).toBe('run-1');
    expect(completed).toHaveLength(1);
    expect(completed[0].status).toBe('success');
  });

  it('emits run:summary at end', async () => {
    const summaries: RunSummaryEvent[] = [];
    executor.on('run:summary', (e) => summaries.push(e));

    const workflow: Workflow = {
      id: 'wf-1',
      name: 'Test',
      description: '',
      enabled: true,
      steps: [
        { id: 's1', type: 'source', config: { path: __dirname }, retryCount: 0, retryDelayMs: 0 },
      ],
      edges: [],
      triggers: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    await executor.execute(workflow, 'run-1');

    expect(summaries).toHaveLength(1);
    expect(summaries[0].runId).toBe('run-1');
    expect(summaries[0].success).toBe(true);
  });
});
```

**Step 6: Run tests**

```bash
npm run test:core -- --run workflow-executor
```

Expected: all tests pass.

**Step 7: Update callers of `execute()`**

The `sync-engine-service.ts` calls `executor.execute(workflow)`. Update to pass `runId`:

In `packages/service/src/services/sync-engine-service.ts`, find where `execute()` is called and add the `runId` argument. The run is typically created before execution — pass that ID through.

**Step 8: Commit**

```bash
git add packages/core/src/workflow/workflow-types.ts packages/core/src/workflow/workflow-executor.ts packages/core/src/workflow/workflow-executor.spec.ts packages/core/src/index.ts
git commit -m "feat(core): add step-level events to WorkflowExecutor"
```

---

## Task 2: Forward Step Events via WebSocket

**Files:**

- Modify: `packages/service/src/services/sync-engine-service.ts`
- Modify: `packages/app/src/renderer/hooks/useWebSocket.ts`

This task wires the new executor events through the Fastify WebSocket so the React frontend receives them.

**Step 1: Forward step events in sync-engine-service.ts**

Find where the `WorkflowExecutor` is instantiated and its events are listened to. Add listeners for the new events. Each event should be broadcast to all WebSocket clients:

```typescript
executor.on('step:started', (event) => {
  this.broadcast({ type: 'step:started', payload: event });
});
executor.on('step:progress', (event) => {
  this.broadcast({ type: 'step:progress', payload: event });
});
executor.on('step:completed', (event) => {
  this.broadcast({ type: 'step:completed', payload: event });
});
executor.on('step:log', (event) => {
  this.broadcast({ type: 'step:log', payload: event });
});
executor.on('run:summary', (event) => {
  this.broadcast({ type: 'run:summary', payload: event });
});
```

If there is no `broadcast` method yet, add one that iterates over connected WS clients and sends JSON.

**Step 2: Extend ServiceEvent type in useWebSocket.ts**

Add the new event types to the discriminated union:

```typescript
import type {
  SyncProgress,
  StepStartedEvent,
  StepProgressEvent,
  StepCompletedEvent,
  StepLogEvent,
  RunSummaryEvent,
} from '@syncvault/core';

export type ServiceEvent =
  | { type: 'job:progress'; payload: SyncProgress }
  | { type: 'job:finished'; payload: { runId: string; jobId: string; status: string } }
  | { type: 'job:started'; payload: { runId: string; jobId: string } }
  | { type: 'job:error'; payload: { runId: string; jobId: string; message: string } }
  | { type: 'service:status'; payload: { status: string } }
  | { type: 'step:started'; payload: StepStartedEvent }
  | { type: 'step:progress'; payload: StepProgressEvent }
  | { type: 'step:completed'; payload: StepCompletedEvent }
  | { type: 'step:log'; payload: StepLogEvent }
  | { type: 'run:summary'; payload: RunSummaryEvent };
```

**Step 3: Commit**

```bash
git add packages/service/src/services/sync-engine-service.ts packages/app/src/renderer/hooks/useWebSocket.ts
git commit -m "feat(service): forward step-level events via WebSocket"
```

---

## Task 3: useWorkflowProgress React Hook

**Files:**

- Create: `packages/app/src/renderer/hooks/useWorkflowProgress.ts`
- Test: `packages/app/src/renderer/hooks/useWorkflowProgress.spec.ts`

This hook consumes WebSocket step events and provides a per-run, per-step status map for UI consumption.

**Step 1: Write the hook**

```typescript
// packages/app/src/renderer/hooks/useWorkflowProgress.ts

import { useCallback, useState } from 'react';
import type {
  StepStartedEvent,
  StepCompletedEvent,
  StepLogEvent,
  RunSummaryEvent,
} from '@syncvault/core';
import type { ServiceEvent } from './useWebSocket.js';

export type StepStatus = 'pending' | 'running' | 'success' | 'error';

export interface StepProgress {
  stepId: string;
  stepType: string;
  status: StepStatus;
  filesCopied: number;
  filesTotal: number;
  currentFile: string;
  logs: Array<{ timestamp: number; message: string; level: 'info' | 'warn' | 'error' }>;
  durationMs: number;
}

export interface WorkflowRunProgress {
  runId: string;
  workflowId: string;
  steps: Map<string, StepProgress>;
  summary: RunSummaryEvent | null;
  isRunning: boolean;
}

export interface UseWorkflowProgressReturn {
  /** Map of runId → WorkflowRunProgress for all tracked runs. */
  runs: Map<string, WorkflowRunProgress>;
  /** Process an incoming WebSocket event. Call this from useWebSocket's handler. */
  handleEvent: (event: ServiceEvent) => void;
}

const MAX_LOGS_PER_STEP = 200;

export function useWorkflowProgress(): UseWorkflowProgressReturn {
  const [runs, setRuns] = useState<Map<string, WorkflowRunProgress>>(new Map());

  const handleEvent = useCallback((event: ServiceEvent) => {
    if (
      event.type !== 'step:started' &&
      event.type !== 'step:progress' &&
      event.type !== 'step:completed' &&
      event.type !== 'step:log' &&
      event.type !== 'run:summary'
    ) {
      return;
    }

    setRuns((prev) => {
      const next = new Map(prev);

      switch (event.type) {
        case 'step:started': {
          const e = event.payload as StepStartedEvent;
          const run = next.get(e.runId) ?? {
            runId: e.runId,
            workflowId: e.workflowId,
            steps: new Map<string, StepProgress>(),
            summary: null,
            isRunning: true,
          };
          run.steps.set(e.stepId, {
            stepId: e.stepId,
            stepType: e.stepType,
            status: 'running',
            filesCopied: 0,
            filesTotal: 0,
            currentFile: '',
            logs: [],
            durationMs: 0,
          });
          next.set(e.runId, { ...run, steps: new Map(run.steps) });
          break;
        }

        case 'step:completed': {
          const e = event.payload as StepCompletedEvent;
          const run = next.get(e.runId);
          if (!run) break;
          const step = run.steps.get(e.stepId);
          if (!step) break;
          step.status = e.status;
          step.durationMs = e.durationMs;
          run.steps = new Map(run.steps);
          next.set(e.runId, { ...run });
          break;
        }

        case 'step:log': {
          const e = event.payload as StepLogEvent;
          const run = next.get(e.runId);
          if (!run) break;
          const step = run.steps.get(e.stepId);
          if (!step) break;
          if (step.logs.length < MAX_LOGS_PER_STEP) {
            step.logs = [
              ...step.logs,
              { timestamp: e.timestamp, message: e.message, level: e.level },
            ];
          }
          run.steps = new Map(run.steps);
          next.set(e.runId, { ...run });
          break;
        }

        case 'run:summary': {
          const e = event.payload as RunSummaryEvent;
          const run = next.get(e.runId);
          if (!run) break;
          next.set(e.runId, { ...run, summary: e, isRunning: false });
          break;
        }
      }

      return next;
    });
  }, []);

  return { runs, handleEvent };
}
```

**Step 2: Write tests**

```typescript
// packages/app/src/renderer/hooks/useWorkflowProgress.spec.ts

import { describe, it, expect } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useWorkflowProgress } from './useWorkflowProgress.js';
import type { ServiceEvent } from './useWebSocket.js';

describe('useWorkflowProgress', () => {
  it('tracks step:started events', () => {
    const { result } = renderHook(() => useWorkflowProgress());

    act(() => {
      result.current.handleEvent({
        type: 'step:started',
        payload: {
          runId: 'run-1',
          workflowId: 'wf-1',
          stepId: 's1',
          stepType: 'source',
          stepIndex: 0,
          totalSteps: 3,
        },
      } as ServiceEvent);
    });

    const run = result.current.runs.get('run-1');
    expect(run).toBeDefined();
    expect(run!.steps.get('s1')?.status).toBe('running');
  });

  it('tracks step:completed events', () => {
    const { result } = renderHook(() => useWorkflowProgress());

    act(() => {
      result.current.handleEvent({
        type: 'step:started',
        payload: {
          runId: 'run-1',
          workflowId: 'wf-1',
          stepId: 's1',
          stepType: 'source',
          stepIndex: 0,
          totalSteps: 1,
        },
      } as ServiceEvent);
      result.current.handleEvent({
        type: 'step:completed',
        payload: { runId: 'run-1', stepId: 's1', status: 'success', durationMs: 500 },
      } as ServiceEvent);
    });

    expect(result.current.runs.get('run-1')!.steps.get('s1')?.status).toBe('success');
  });

  it('tracks run:summary and sets isRunning=false', () => {
    const { result } = renderHook(() => useWorkflowProgress());

    act(() => {
      result.current.handleEvent({
        type: 'step:started',
        payload: {
          runId: 'run-1',
          workflowId: 'wf-1',
          stepId: 's1',
          stepType: 'source',
          stepIndex: 0,
          totalSteps: 1,
        },
      } as ServiceEvent);
      result.current.handleEvent({
        type: 'run:summary',
        payload: {
          runId: 'run-1',
          workflowId: 'wf-1',
          success: true,
          durationMs: 1000,
          filesScanned: 10,
          filesCopied: 5,
          bytesTransferred: 1024,
          errors: 0,
          skipped: 5,
          stepResults: [{ stepId: 's1', stepType: 'source', status: 'success', durationMs: 1000 }],
        },
      } as ServiceEvent);
    });

    const run = result.current.runs.get('run-1')!;
    expect(run.isRunning).toBe(false);
    expect(run.summary?.success).toBe(true);
  });

  it('appends step:log entries up to MAX_LOGS', () => {
    const { result } = renderHook(() => useWorkflowProgress());

    act(() => {
      result.current.handleEvent({
        type: 'step:started',
        payload: {
          runId: 'run-1',
          workflowId: 'wf-1',
          stepId: 's1',
          stepType: 'copy',
          stepIndex: 0,
          totalSteps: 1,
        },
      } as ServiceEvent);
      result.current.handleEvent({
        type: 'step:log',
        payload: {
          runId: 'run-1',
          stepId: 's1',
          timestamp: Date.now(),
          message: 'copying file.txt',
          level: 'info',
        },
      } as ServiceEvent);
    });

    expect(result.current.runs.get('run-1')!.steps.get('s1')?.logs).toHaveLength(1);
  });
});
```

**Step 3: Run tests**

```bash
npm run test:app -- --run useWorkflowProgress
```

**Step 4: Commit**

```bash
git add packages/app/src/renderer/hooks/useWorkflowProgress.ts packages/app/src/renderer/hooks/useWorkflowProgress.spec.ts
git commit -m "feat(app): add useWorkflowProgress hook for step-level tracking"
```

---

## Task 4: i18n Keys for New UI

**Files:**

- Modify: `packages/app/src/renderer/i18n/locales/de.json`
- Modify: `packages/app/src/renderer/i18n/locales/en.json`

Add all translation keys needed by the new components before building them.

**Step 1: Add keys to de.json**

Add under a new `"workflow"` section and extend `"jobs"`:

```json
{
  "jobs": {
    "... existing keys ...": "",
    "cardStart": "Starten",
    "cardStop": "Stoppen",
    "cardEdit": "Bearbeiten",
    "cardDelete": "Löschen",
    "cardIdle": "Bereit",
    "cardRunning": "Läuft",
    "cardSuccess": "Erfolgreich",
    "cardError": "Fehlgeschlagen",
    "cardDisabled": "Deaktiviert",
    "cardTrigger": "Trigger",
    "cardLastRun": "Letzter Lauf",
    "cardNextRun": "Nächster Lauf",
    "cardDuration": "Dauer",
    "cardFiles": "Dateien",
    "noJobs": "Keine Jobs vorhanden",
    "noJobsHint": "Erstelle deinen ersten Job mit dem Button oben."
  },
  "wizard": {
    "title": "Neuer Workflow",
    "chooseTemplate": "Vorlage auswählen",
    "templateBackup": "Einfaches Backup",
    "templateBackupDesc": "Sichert einen Ordner an ein Ziel",
    "templateSync": "Zwei-Wege-Sync",
    "templateSyncDesc": "Synchronisiert zwei Ordner bidirektional",
    "templatePhoto": "Foto-Archivierung",
    "templatePhotoDesc": "Sortiert Fotos nach EXIF-Datum",
    "templateEncrypted": "Verschlüsseltes Backup",
    "templateEncryptedDesc": "Backup mit AES-256-Verschlüsselung",
    "templateBlank": "Leer starten",
    "templateBlankDesc": "Leerer Pipeline-Editor",
    "stepConfigure": "Konfigurieren",
    "name": "Name",
    "namePlaceholder": "z.B. Tägliches Backup",
    "source": "Quellordner",
    "destination": "Zielordner",
    "browse": "Durchsuchen",
    "schedule": "Zeitplan",
    "scheduleManual": "Manuell",
    "scheduleDaily": "Täglich",
    "scheduleWeekly": "Wöchentlich",
    "scheduleTime": "Uhrzeit",
    "back": "Zurück",
    "openInEditor": "Im Editor öffnen",
    "save": "Speichern",
    "next": "Weiter"
  },
  "liveLog": {
    "title": "Live-Log",
    "noLogs": "Noch keine Einträge",
    "summary": "Zusammenfassung",
    "result": "Ergebnis",
    "duration": "Dauer",
    "filesScanned": "Dateien gescannt",
    "filesCopied": "Dateien kopiert",
    "bytesTransferred": "Übertragen",
    "errors": "Fehler",
    "skipped": "Übersprungen",
    "success": "Erfolgreich",
    "failed": "Fehlgeschlagen"
  },
  "pipelineSidebar": {
    "title": "Bausteine",
    "sources": "Quellen",
    "actions": "Aktionen",
    "destinations": "Ziele",
    "dragHint": "Ziehe einen Baustein auf den Canvas"
  }
}
```

**Step 2: Add matching keys to en.json**

Same structure with English translations.

**Step 3: Commit**

```bash
git add packages/app/src/renderer/i18n/locales/de.json packages/app/src/renderer/i18n/locales/en.json
git commit -m "feat(app): add i18n keys for workflow redesign"
```

---

## Task 5: LiveLog Component

**Files:**

- Create: `packages/app/src/renderer/components/LiveLog.tsx`
- Test: `packages/app/src/renderer/components/LiveLog.spec.tsx`
- Modify: `packages/app/src/renderer/styles/components.css`

A scrollable log viewer that auto-scrolls and shows formatted timestamps.

**Step 1: Write the test**

```tsx
// LiveLog.spec.tsx
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { LiveLog } from './LiveLog.js';

// Minimal i18n mock — the component uses useTranslation
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

describe('LiveLog', () => {
  it('renders log entries', () => {
    const logs = [
      { timestamp: 1709300000000, message: 'Copying file.txt', level: 'info' as const },
      { timestamp: 1709300001000, message: 'Error on image.jpg', level: 'error' as const },
    ];
    render(<LiveLog logs={logs} />);
    expect(screen.getByText(/Copying file.txt/)).toBeInTheDocument();
    expect(screen.getByText(/Error on image.jpg/)).toBeInTheDocument();
  });

  it('shows empty state when no logs', () => {
    render(<LiveLog logs={[]} />);
    expect(screen.getByText('liveLog.noLogs')).toBeInTheDocument();
  });
});
```

**Step 2: Implement the component**

```tsx
// LiveLog.tsx
import React, { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

export interface LogEntry {
  timestamp: number;
  message: string;
  level: 'info' | 'warn' | 'error';
}

interface LiveLogProps {
  logs: LogEntry[];
  maxHeight?: number;
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function LiveLog({ logs, maxHeight = 200 }: LiveLogProps): React.JSX.Element {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [logs.length]);

  if (logs.length === 0) {
    return (
      <div className="sv-live-log sv-live-log--empty">
        <p className="sv-live-log__empty">{t('liveLog.noLogs')}</p>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="sv-live-log"
      style={{ maxHeight }}
      role="log"
      aria-live="polite"
      aria-label={t('liveLog.title')}
    >
      {logs.map((entry, i) => (
        <div key={i} className={`sv-live-log__entry sv-live-log__entry--${entry.level}`}>
          <time className="sv-live-log__time">{formatTime(entry.timestamp)}</time>
          <span className="sv-live-log__msg">{entry.message}</span>
        </div>
      ))}
    </div>
  );
}
```

**Step 3: Add CSS to components.css**

```css
/* Live Log */
.sv-live-log {
  overflow-y: auto;
  border: 1px solid var(--sv-border);
  border-radius: var(--sv-radius);
  background: var(--sv-bg-inset, #0d1117);
  font-family: var(--sv-font-mono, monospace);
  font-size: 0.8125rem;
  line-height: 1.5;
  padding: var(--sv-space-2);
}

.sv-live-log--empty {
  padding: var(--sv-space-4);
  text-align: center;
}
.sv-live-log__empty {
  color: var(--sv-text-muted);
}

.sv-live-log__entry {
  display: flex;
  gap: var(--sv-space-2);
  padding: 1px 0;
}

.sv-live-log__time {
  color: var(--sv-text-muted);
  flex-shrink: 0;
}

.sv-live-log__msg {
  word-break: break-all;
}
.sv-live-log__entry--error .sv-live-log__msg {
  color: var(--sv-color-error, #ef4444);
}
.sv-live-log__entry--warn .sv-live-log__msg {
  color: var(--sv-color-warning, #f59e0b);
}
```

**Step 4: Run tests, commit**

```bash
npm run test:app -- --run LiveLog
git add packages/app/src/renderer/components/LiveLog.tsx packages/app/src/renderer/components/LiveLog.spec.tsx packages/app/src/renderer/styles/components.css
git commit -m "feat(app): add LiveLog component"
```

---

## Task 6: RunSummary Component

**Files:**

- Create: `packages/app/src/renderer/components/RunSummary.tsx`
- Test: `packages/app/src/renderer/components/RunSummary.spec.tsx`

Displays the summary table after a workflow run completes.

**Step 1: Write the test**

```tsx
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { RunSummary } from './RunSummary.js';
import type { RunSummaryEvent } from '@syncvault/core';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

describe('RunSummary', () => {
  it('renders summary data', () => {
    const summary: RunSummaryEvent = {
      runId: 'r1',
      workflowId: 'wf1',
      success: true,
      durationMs: 60000,
      filesScanned: 100,
      filesCopied: 80,
      bytesTransferred: 1024 * 1024 * 50,
      errors: 0,
      skipped: 20,
      stepResults: [],
    };
    render(<RunSummary summary={summary} />);
    expect(screen.getByText('liveLog.success')).toBeInTheDocument();
    expect(screen.getByText('100')).toBeInTheDocument();
    expect(screen.getByText('80')).toBeInTheDocument();
  });
});
```

**Step 2: Implement**

```tsx
import React from 'react';
import { useTranslation } from 'react-i18next';
import type { RunSummaryEvent } from '@syncvault/core';

interface RunSummaryProps {
  summary: RunSummaryEvent;
}

function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m > 0 ? `${m}m ${rem}s` : `${rem}s`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function RunSummary({ summary }: RunSummaryProps): React.JSX.Element {
  const { t } = useTranslation();

  return (
    <div className="sv-run-summary" role="table" aria-label={t('liveLog.summary')}>
      <h4 className="sv-run-summary__title">{t('liveLog.summary')}</h4>
      <dl className="sv-run-summary__grid">
        <dt>{t('liveLog.result')}</dt>
        <dd className={summary.success ? 'sv-run-summary--success' : 'sv-run-summary--error'}>
          {summary.success ? t('liveLog.success') : t('liveLog.failed')}
        </dd>
        <dt>{t('liveLog.duration')}</dt>
        <dd>{formatDuration(summary.durationMs)}</dd>
        <dt>{t('liveLog.filesScanned')}</dt>
        <dd>{summary.filesScanned}</dd>
        <dt>{t('liveLog.filesCopied')}</dt>
        <dd>{summary.filesCopied}</dd>
        <dt>{t('liveLog.bytesTransferred')}</dt>
        <dd>{formatBytes(summary.bytesTransferred)}</dd>
        <dt>{t('liveLog.errors')}</dt>
        <dd>{summary.errors}</dd>
        <dt>{t('liveLog.skipped')}</dt>
        <dd>{summary.skipped}</dd>
      </dl>
    </div>
  );
}
```

**Step 3: CSS, test, commit**

Add `.sv-run-summary` styles to `components.css`. Run tests. Commit.

```bash
git commit -m "feat(app): add RunSummary component"
```

---

## Task 7: LivePipelineGraph Component

**Files:**

- Create: `packages/app/src/renderer/components/LivePipelineGraph.tsx`
- Test: `packages/app/src/renderer/components/LivePipelineGraph.spec.tsx`
- Modify: `packages/app/src/renderer/styles/components.css`

A compact, read-only pipeline visualization showing nodes with status indicators and pulsing animation.

**Step 1: Write test**

Test that nodes render with correct status classes, pulsing class is applied to running nodes.

**Step 2: Implement**

The component takes `steps: WorkflowStep[]`, `edges: WorkflowEdge[]`, and `stepStatuses: Map<string, StepStatus>`. It renders a horizontal flow of colored boxes connected by arrows. No React Flow dependency — pure HTML/CSS for performance in cards.

Each node:

- `pending`: grey, faded
- `running`: accent color with CSS pulse animation
- `success`: green with checkmark
- `error`: red with X

```css
@keyframes sv-pulse {
  0%,
  100% {
    opacity: 1;
    box-shadow: 0 0 0 0 var(--sv-color-accent-alpha);
  }
  50% {
    opacity: 0.85;
    box-shadow: 0 0 0 6px transparent;
  }
}

@media (prefers-reduced-motion: reduce) {
  .sv-pipeline-node--running {
    animation: none;
  }
}

.sv-pipeline-node--running {
  animation: sv-pulse 1.5s ease-in-out infinite;
}
```

**Step 3: Test, commit**

```bash
git commit -m "feat(app): add LivePipelineGraph component with pulsing animation"
```

---

## Task 8: JobCard Component

**Files:**

- Create: `packages/app/src/renderer/components/JobCard.tsx`
- Test: `packages/app/src/renderer/components/JobCard.spec.tsx`

The main card component that combines LivePipelineGraph, LiveLog, and RunSummary.

**Step 1: Write test**

Test compact rendering (idle), expanded rendering (running), summary display (completed). Test quick-action buttons emit correct callbacks.

**Step 2: Implement**

Props:

```typescript
interface JobCardProps {
  job: DisplayJob;
  lastRun?: Run;
  workflow?: Workflow;
  runProgress?: WorkflowRunProgress;
  onStart: (id: string, isWorkflow: boolean) => void;
  onEdit: (id: string, isWorkflow: boolean) => void;
  onDelete: (id: string, isWorkflow: boolean) => void;
}
```

The card has two states:

- **Compact**: One-liner with status dot, name, type badge, trigger info, action buttons
- **Expanded**: Shows `LivePipelineGraph` + `LiveLog` + `RunSummary` (if completed)

A card auto-expands when `runProgress?.isRunning` is true. Users can click to toggle expand.

**Step 3: CSS for card layout**

```css
.sv-job-card { ... }
.sv-job-card--expanded { ... }
.sv-job-card__header { display: flex; align-items: center; gap: ...; }
.sv-job-card__actions { display: flex; gap: ...; }
.sv-job-card__body { ... } /* collapsed by default */
.sv-job-card--expanded .sv-job-card__body { display: block; }
```

**Step 4: Test, commit**

```bash
git commit -m "feat(app): add JobCard component with live monitoring"
```

---

## Task 9: Rewrite JobsPage with Card Grid

**Files:**

- Modify: `packages/app/src/renderer/pages/JobsPage.tsx`
- Modify: `packages/app/src/renderer/pages/JobsPage.spec.tsx` (if exists)

Replace the table rendering with a grid of `<JobCard>` components.

**Step 1: Integrate useWorkflowProgress into JobsPage**

Import `useWorkflowProgress` and `useWebSocket`. Wire `handleEvent` into the WebSocket message handler. Pass `workflowProgress.runs` data to each JobCard.

**Step 2: Replace table with card grid**

Remove the `<table>` rendering. Replace with:

```tsx
<div className="sv-job-grid" role="list" aria-label={t('jobs.title')}>
  {filteredJobs.map((job) => {
    const lastRun = lastRunByJob.get(job.id);
    const runProgress = /* find matching run from workflowProgress */;
    return (
      <JobCard
        key={job.id}
        job={job}
        lastRun={lastRun}
        workflow={job._workflow}
        runProgress={runProgress}
        onStart={(id, isWf) => isWf ? api.runWorkflow(id) : api.runJob(id)}
        onEdit={(id, isWf) => navigate('job-editor', isWf ? { workflowId: id } : { jobId: id })}
        onDelete={(id, isWf) => isWf ? handleDeleteWorkflow(job._workflow!) : handleDelete(job._job!)}
      />
    );
  })}
</div>
```

**Step 3: CSS for grid**

```css
.sv-job-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(400px, 1fr));
  gap: var(--sv-space-4);
}
```

**Step 4: Update/write tests, run, commit**

```bash
git commit -m "feat(app): rewrite JobsPage with card grid layout"
```

---

## Task 10: Workflow Templates

**Files:**

- Create: `packages/app/src/renderer/pipeline/templates.ts`
- Test: `packages/app/src/renderer/pipeline/templates.spec.ts`

Define the 5 workflow templates as static TypeScript objects.

**Step 1: Define template interface and data**

```typescript
import type { NodeCategory } from './types.js';

export interface WorkflowTemplate {
  id: string;
  nameKey: string; // i18n key
  descriptionKey: string; // i18n key
  icon: string;
  steps: Array<{
    type: string;
    category: NodeCategory;
    nodeType: string;
    defaultConfig: Record<string, unknown>;
  }>;
  edges: Array<{ fromIndex: number; toIndex: number }>;
}

export const WORKFLOW_TEMPLATES: WorkflowTemplate[] = [
  {
    id: 'simple-backup',
    nameKey: 'wizard.templateBackup',
    descriptionKey: 'wizard.templateBackupDesc',
    icon: 'archive',
    steps: [
      { type: 'source', category: 'source', nodeType: 'local', defaultConfig: {} },
      { type: 'copy', category: 'action', nodeType: 'copy-action', defaultConfig: {} },
      { type: 'destination', category: 'destination', nodeType: 'local', defaultConfig: {} },
    ],
    edges: [
      { fromIndex: 0, toIndex: 1 },
      { fromIndex: 1, toIndex: 2 },
    ],
  },
  // ... 4 more templates (sync, photo, encrypted, blank)
];
```

**Step 2: Test that templates are valid**

```typescript
describe('WORKFLOW_TEMPLATES', () => {
  it('all templates have valid step types', () => { ... });
  it('all edges reference valid step indices', () => { ... });
  it('all templates have i18n keys', () => { ... });
});
```

**Step 3: Commit**

```bash
git commit -m "feat(app): add workflow template definitions"
```

---

## Task 11: WorkflowWizard Component

**Files:**

- Create: `packages/app/src/renderer/components/WorkflowWizard.tsx`
- Test: `packages/app/src/renderer/components/WorkflowWizard.spec.tsx`

Modal wizard with two phases: template selection → configuration.

**Step 1: Write tests**

Test: renders template cards, clicking a template shows config form, filling form and clicking "Save" calls API, "Im Editor öffnen" navigates to editor with template params.

**Step 2: Implement**

- Phase 1: Grid of template cards from `WORKFLOW_TEMPLATES`
- Phase 2: Form with name, source path, dest path (with IPC folder picker), schedule selector
- "Speichern" calls `api.createWorkflow()` or `api.createJob()` depending on template
- "Im Editor öffnen" navigates to `job-editor` with template data as nav params
- "Leer starten" skips to `job-editor` immediately

**Step 3: Wire into JobsPage**

Replace the "Neuer Job" button's `navigate('job-editor')` with state toggle for showing the wizard modal.

**Step 4: Test, commit**

```bash
git commit -m "feat(app): add WorkflowWizard with template selection"
```

---

## Task 12: Pipeline Editor — Drag & Drop Sidebar

**Files:**

- Create: `packages/app/src/renderer/pipeline/components/NodeSidebar.tsx`
- Modify: `packages/app/src/renderer/pages/PipelineEditorPage.tsx`

**Step 1: Build NodeSidebar**

Lists all node types from `NODE_REGISTRY` grouped by category. Each item is draggable (`draggable="true"`, sets `dataTransfer` with node type).

**Step 2: Handle drop on canvas**

In `PipelineEditorPage`, add `onDrop` and `onDragOver` handlers to the `<ReactFlow>` component. On drop, read the node type from `dataTransfer`, create a new node at the drop position, and add it to the canvas.

**Step 3: Layout**

The sidebar sits to the left of the React Flow canvas. CSS grid: `grid-template-columns: 220px 1fr`.

**Step 4: Test, commit**

```bash
git commit -m "feat(app): add drag & drop node sidebar to pipeline editor"
```

---

## Task 13: Pipeline Editor — Config Panel Slide-In

**Files:**

- Modify: `packages/app/src/renderer/pipeline/components/NodeConfigPanel.tsx`
- Modify: `packages/app/src/renderer/pages/PipelineEditorPage.tsx`

**Step 1: Convert overlay to slide-in panel**

Change `NodeConfigPanel` from a centered overlay to a right-side slide-in panel (CSS `transform: translateX(100%)` → `translateX(0)` on open). Width: `min(400px, 40vw)`.

**Step 2: Add inline validation**

Required fields show error messages inline when empty and user attempts to save.

**Step 3: Test, commit**

```bash
git commit -m "feat(app): convert config panel to slide-in with inline validation"
```

---

## Task 14: Pipeline Editor — Live Run Status

**Files:**

- Modify: `packages/app/src/renderer/pages/PipelineEditorPage.tsx`
- Modify: `packages/app/src/renderer/pipeline/components/PipelineNode.tsx`

**Step 1: Integrate useWorkflowProgress**

When a run is triggered from the editor (`handleRun`), subscribe to step events. Pass step statuses to PipelineNode components via React Flow node data.

**Step 2: Add pulsing CSS to PipelineNode**

When `data.runStatus === 'running'`, add the `sv-pipeline-node--running` class. Reuse the `@keyframes sv-pulse` from Task 7.

**Step 3: Test, commit**

```bash
git commit -m "feat(app): add live run status to pipeline editor nodes"
```

---

## Task 15: Integration Test & Final Polish

**Files:**

- All modified files
- Modify: `packages/app/src/renderer/styles/components.css` (final CSS adjustments)

**Step 1: Run full test suite**

```bash
npm run typecheck
npm test
```

Fix any type errors or failing tests.

**Step 2: Visual review**

Start dev mode (`npm run dev`), navigate through:

1. Jobs page → verify card grid renders
2. "Neuer Job" → verify wizard opens, templates show
3. Select "Einfaches Backup" → configure → save
4. Edit the job → verify pipeline editor with sidebar
5. Run the job → verify live status, pulsing nodes, live log

**Step 3: Accessibility check**

- Keyboard navigation through cards (Arrow keys, Enter, Space)
- Screen reader announces status changes (`aria-live`)
- Focus management in wizard modal
- `prefers-reduced-motion` disables pulse animation

**Step 4: Final commit**

```bash
git commit -m "feat(app): workflow redesign integration polish"
```

---

## Summary

| Task | Description                           | Dependencies  |
| ---- | ------------------------------------- | ------------- |
| 1    | Step-level events in WorkflowExecutor | None          |
| 2    | Forward events via WebSocket          | Task 1        |
| 3    | useWorkflowProgress hook              | Task 2        |
| 4    | i18n keys                             | None          |
| 5    | LiveLog component                     | Task 4        |
| 6    | RunSummary component                  | Task 4        |
| 7    | LivePipelineGraph component           | Task 4        |
| 8    | JobCard component                     | Tasks 5, 6, 7 |
| 9    | JobsPage rewrite                      | Tasks 3, 8    |
| 10   | Workflow templates                    | Task 4        |
| 11   | WorkflowWizard                        | Tasks 9, 10   |
| 12   | Editor drag & drop sidebar            | None          |
| 13   | Editor config panel slide-in          | None          |
| 14   | Editor live run status                | Tasks 3, 12   |
| 15   | Integration & polish                  | All           |

Parallelizable groups:

- **Group A** (Backend): Tasks 1 → 2
- **Group B** (UI primitives): Tasks 4, 5, 6, 7 (can run parallel to Group A)
- **Group C** (Composition): Tasks 8 → 9 → 11 (after A + B)
- **Group D** (Editor): Tasks 12, 13 (independent, parallel to C)
- **Group E** (Integration): Tasks 3, 14, 15 (after all)
