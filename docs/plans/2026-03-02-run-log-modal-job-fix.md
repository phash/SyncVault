# Run-Log Modal + Job-Scheduling Fix Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Add a per-run log modal accessible from job cards and activity lists (#54), and fix silent job-scheduling failures (#55).

**Architecture:** Backend already persists per-file error logs and returns them via `GET /runs/:id`. We enhance the service to also log successful file operations, add a `fetchRunDetails` API hook, create a `RunLogModal` component, wire log-icon buttons into Dashboard and LogsPage, change the scheduler duplicate-run check from throw to silent skip with a new `job:skipped` event, and enhance job cards with last-run info.

**Tech Stack:** React 18, TypeScript, Vitest, @testing-library/react, Fastify, CSS custom properties, react-i18next

---

### Task 1: Add per-file success logging to sync-engine-service

**Files:**

- Modify: `packages/service/src/services/sync-engine-service.ts`

**Step 1: Find the `executeSync` method and locate where `executor` events are handled**

The executor emits `file-copied` (`{ source, dest, size }`), `file-deleted` (`{ path }`), and `file-error` (`{ path, error }`). Currently only `file-error` is persisted as a log entry (around line 351). We need to also persist `file-copied` and `file-deleted`.

**Step 2: Add file-copied and file-deleted log entries**

In `executeSync`, find the section where the executor is created and used. After the executor runs, `result.errors` are logged. We need to subscribe to executor events _before_ `executor.execute()` is called to capture per-file logs in real time.

Add this code right after the executor is created (before `await executor.execute(plan, signal)`):

```typescript
// Buffer per-file logs for batch insert
const fileLogBuffer: Array<{
  runId: string;
  level: LogLevel;
  message: string;
  filePath: string | null;
  timestamp: number;
}> = [];

executor.on('file-copied', (event: { source: string; dest: string; size: number }) => {
  fileLogBuffer.push({
    runId: run.id,
    level: LogLevel.Info,
    message: `${event.source} → ${event.dest}`,
    filePath: event.source,
    timestamp: Date.now(),
  });
  // Flush buffer every 100 entries
  if (fileLogBuffer.length >= 100) {
    this.repos.logs.createMany(fileLogBuffer.splice(0));
  }
});

executor.on('file-deleted', (event: { path: string }) => {
  fileLogBuffer.push({
    runId: run.id,
    level: LogLevel.Info,
    message: `${event.path} [gelöscht]`,
    filePath: event.path,
    timestamp: Date.now(),
  });
  if (fileLogBuffer.length >= 100) {
    this.repos.logs.createMany(fileLogBuffer.splice(0));
  }
});
```

Then, right before the existing `for (const err of result.errors)` block, flush remaining buffered logs:

```typescript
// Flush remaining buffered file logs
if (fileLogBuffer.length > 0) {
  this.repos.logs.createMany(fileLogBuffer.splice(0));
}
```

**Step 3: Run service tests**

Run: `npm run test:service`
Expected: All tests pass (no new tests needed — this is additive logging)

**Step 4: Commit**

```bash
git add packages/service/src/services/sync-engine-service.ts
git commit -m "feat(service): log per-file copy/delete events to run log (#54)"
```

---

### Task 2: Change scheduler duplicate-run to silent skip + job:skipped event

**Files:**

- Modify: `packages/service/src/services/sync-engine-service.ts`
- Modify: `packages/service/src/routes/ws-routes.ts`
- Modify: `packages/app/src/renderer/hooks/useWebSocket.ts`

**Step 1: Change runJob duplicate check**

In `sync-engine-service.ts`, find the `runJob` method (around line 56). Replace:

```typescript
if (this.runningJobs.has(jobId)) {
  throw new Error(`Job "${jobId}" is already running`);
}
```

With:

```typescript
if (this.runningJobs.has(jobId)) {
  this.emit('job:skipped', { jobId, reason: 'already-running' });
  return ''; // Return empty string to indicate skip
}
```

Also update the `runWorkflow` concurrent guard similarly — find `Workflow "${workflowId}" is already running` and change:

```typescript
if (this.runningJobs.has(workflowId)) {
  this.emit('job:skipped', { jobId: workflowId, reason: 'already-running' });
  return '';
}
```

**Step 2: Broadcast job:skipped via WebSocket**

In `packages/service/src/routes/ws-routes.ts`, add after the existing `syncEngine.on('job:error', ...)` block:

```typescript
syncEngine.on('job:skipped', (event: { jobId: string; reason: string }) => {
  broadcast({ type: 'job:skipped', payload: event });
});
```

**Step 3: Add job:skipped to WebSocket event type**

In `packages/app/src/renderer/hooks/useWebSocket.ts`, add to the `ServiceEvent` union type:

```typescript
| { type: 'job:skipped'; payload: { jobId: string; reason: string } }
```

**Step 4: Run tests**

Run: `npm run test:service && npm run test:app`
Expected: All pass. Existing tests that expected the throw might need updating — check `sync-engine-service.spec.ts` for "already running" test.

**Step 5: Commit**

```bash
git add packages/service/src/services/sync-engine-service.ts packages/service/src/routes/ws-routes.ts packages/app/src/renderer/hooks/useWebSocket.ts
git commit -m "fix(service): silent skip instead of throw for duplicate job runs (#55)"
```

---

### Task 3: Add fetchRunDetails to useServiceApi

**Files:**

- Modify: `packages/app/src/renderer/hooks/useServiceApi.ts`
- Modify: `packages/app/src/renderer/hooks/useServiceApi.spec.ts`

**Step 1: Write the failing test**

In `useServiceApi.spec.ts`, add a test in the appropriate describe block:

```typescript
describe('runs', () => {
  it('should fetch run details with logs', async () => {
    const mockRun = {
      data: {
        id: 'run-1',
        jobId: 'job-1',
        status: 'success',
        startedAt: Date.now(),
        finishedAt: Date.now() + 1000,
        filesCopied: 5,
        filesScanned: 10,
        filesDeleted: 0,
        filesSkipped: 5,
        bytesTotal: 1024,
        errorMessage: null,
        logs: [
          {
            id: 1,
            runId: 'run-1',
            level: 'info',
            message: 'Sync started',
            filePath: null,
            timestamp: Date.now(),
          },
        ],
      },
    };
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => mockRun,
    } as Response);

    const { result } = renderHook(() => useServiceApi());
    const run = await result.current.fetchRunDetails('run-1');

    expect(fetchMock).toHaveBeenCalledWith('http://localhost:7432/api/runs/run-1', undefined);
    expect(run.logs).toHaveLength(1);
    expect(run.logs[0].message).toBe('Sync started');
  });
});
```

**Step 2: Run test to verify it fails**

Run: `npx vitest run packages/app/src/renderer/hooks/useServiceApi.spec.ts`
Expected: FAIL — `fetchRunDetails` is not defined

**Step 3: Implement fetchRunDetails**

In `useServiceApi.ts`, add after the `fetchRuns` function:

```typescript
const fetchRunDetails = useCallback(
  (runId: string): Promise<Run & { logs: LogEntry[] }> =>
    request<Run & { logs: LogEntry[] }>(`/api/runs/${runId}`),
  [],
);
```

Add `LogEntry` to the imports from `@syncvault/core`:

```typescript
import type { Job, Run, LogEntry /* ... */ } from '@syncvault/core';
```

If `LogEntry` is not exported from core, define it locally:

```typescript
interface LogEntry {
  id: number;
  runId: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  filePath: string | null;
  timestamp: number;
}
```

Add `fetchRunDetails` to the `useMemo` return object and its dependency array.

**Step 4: Run test to verify it passes**

Run: `npx vitest run packages/app/src/renderer/hooks/useServiceApi.spec.ts`
Expected: PASS

**Step 5: Commit**

```bash
git add packages/app/src/renderer/hooks/useServiceApi.ts packages/app/src/renderer/hooks/useServiceApi.spec.ts
git commit -m "feat(app): add fetchRunDetails API hook for run log modal (#54)"
```

---

### Task 4: Add i18n keys

**Files:**

- Modify: `packages/app/src/renderer/i18n/locales/de.json`
- Modify: `packages/app/src/renderer/i18n/locales/en.json`

**Step 1: Add keys to de.json**

Add a new top-level `"runLog"` section:

```json
"runLog": {
  "title": "Ausführungslog",
  "noLogs": "Keine Log-Einträge vorhanden",
  "close": "Schließen",
  "loading": "Log wird geladen…",
  "error": "Log konnte nicht geladen werden"
}
```

Add to the existing `"dashboard"` section:

```json
"lastRun": "Letzter Lauf",
"noRuns": "Noch nicht ausgeführt",
"skipped": "Übersprungen: läuft noch"
```

**Step 2: Add keys to en.json**

Add the same `"runLog"` section:

```json
"runLog": {
  "title": "Run Log",
  "noLogs": "No log entries available",
  "close": "Close",
  "loading": "Loading log…",
  "error": "Failed to load log"
}
```

Add to `"dashboard"`:

```json
"lastRun": "Last run",
"noRuns": "Not yet executed",
"skipped": "Skipped: still running"
```

**Step 3: Commit**

```bash
git add packages/app/src/renderer/i18n/locales/de.json packages/app/src/renderer/i18n/locales/en.json
git commit -m "feat(app): add i18n keys for run-log modal and job status (#54, #55)"
```

---

### Task 5: Create RunLogModal component + CSS

**Files:**

- Create: `packages/app/src/renderer/components/RunLogModal.tsx`
- Create: `packages/app/src/renderer/components/RunLogModal.spec.tsx`
- Modify: `packages/app/src/renderer/styles/components.css`

**Step 1: Write the failing test**

Create `packages/app/src/renderer/components/RunLogModal.spec.tsx`:

```typescript
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RunLogModal } from './RunLogModal.js';

// Mock useServiceApi
const mockFetchRunDetails = vi.fn();
vi.mock('../hooks/useServiceApi.js', () => ({
  useServiceApi: () => ({
    fetchRunDetails: mockFetchRunDetails,
  }),
}));

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const map: Record<string, string> = {
        'runLog.title': 'Ausführungslog',
        'runLog.noLogs': 'Keine Log-Einträge vorhanden',
        'runLog.close': 'Schließen',
        'runLog.loading': 'Log wird geladen…',
        'runLog.error': 'Log konnte nicht geladen werden',
      };
      return map[key] ?? key;
    },
  }),
}));

describe('RunLogModal', () => {
  const onClose = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows loading state initially', () => {
    mockFetchRunDetails.mockReturnValue(new Promise(() => {})); // never resolves
    render(<RunLogModal runId="run-1" jobName="Copy A to B" onClose={onClose} />);
    expect(screen.getByText('Log wird geladen…')).toBeInTheDocument();
  });

  it('renders log entries after loading', async () => {
    mockFetchRunDetails.mockResolvedValue({
      id: 'run-1',
      jobId: 'job-1',
      status: 'success',
      startedAt: 1709380392000,
      finishedAt: 1709380394000,
      logs: [
        { id: 1, runId: 'run-1', level: 'info', message: 'Run gestartet', filePath: null, timestamp: 1709380392000 },
        { id: 2, runId: 'run-1', level: 'info', message: 'FileA → FileB', filePath: 'FileA', timestamp: 1709380393000 },
        { id: 3, runId: 'run-1', level: 'error', message: 'Zugriff verweigert', filePath: 'FileC', timestamp: 1709380393500 },
      ],
    });

    render(<RunLogModal runId="run-1" jobName="Copy A to B" onClose={onClose} />);

    await waitFor(() => {
      expect(screen.getByText('Run gestartet')).toBeInTheDocument();
    });
    expect(screen.getByText('FileA → FileB')).toBeInTheDocument();
    expect(screen.getByText('Zugriff verweigert')).toBeInTheDocument();
  });

  it('shows empty state when no logs', async () => {
    mockFetchRunDetails.mockResolvedValue({
      id: 'run-1', logs: [],
    });

    render(<RunLogModal runId="run-1" jobName="Copy A to B" onClose={onClose} />);

    await waitFor(() => {
      expect(screen.getByText('Keine Log-Einträge vorhanden')).toBeInTheDocument();
    });
  });

  it('closes on Escape key', async () => {
    mockFetchRunDetails.mockResolvedValue({ id: 'run-1', logs: [] });
    render(<RunLogModal runId="run-1" jobName="Copy A to B" onClose={onClose} />);

    await waitFor(() => {
      expect(screen.getByText('Keine Log-Einträge vorhanden')).toBeInTheDocument();
    });

    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on close button click', async () => {
    mockFetchRunDetails.mockResolvedValue({ id: 'run-1', logs: [] });
    render(<RunLogModal runId="run-1" jobName="Copy A to B" onClose={onClose} />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Schließen' })).toBeInTheDocument();
    });

    await userEvent.click(screen.getByRole('button', { name: 'Schließen' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on backdrop click', async () => {
    mockFetchRunDetails.mockResolvedValue({ id: 'run-1', logs: [] });
    render(<RunLogModal runId="run-1" jobName="Copy A to B" onClose={onClose} />);

    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });

    // Click the backdrop (the outer overlay div)
    const backdrop = screen.getByRole('dialog').parentElement!;
    await userEvent.click(backdrop);
    expect(onClose).toHaveBeenCalled();
  });

  it('applies error styling to error-level log entries', async () => {
    mockFetchRunDetails.mockResolvedValue({
      id: 'run-1',
      logs: [
        { id: 1, runId: 'run-1', level: 'error', message: 'Failed', filePath: 'f.txt', timestamp: Date.now() },
      ],
    });

    render(<RunLogModal runId="run-1" jobName="Test" onClose={onClose} />);

    await waitFor(() => {
      const entry = screen.getByText('Failed').closest('.sv-run-log__entry');
      expect(entry).toHaveClass('sv-run-log__entry--error');
    });
  });
});
```

**Step 2: Run test to verify it fails**

Run: `npx vitest run packages/app/src/renderer/components/RunLogModal.spec.tsx`
Expected: FAIL — `RunLogModal` module not found

**Step 3: Add CSS styles**

In `packages/app/src/renderer/styles/components.css`, add at the end:

```css
/* ---------------------------------------------------------------------------
   Run-Log Modal
   --------------------------------------------------------------------------- */

.sv-modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 100;
  animation: sv-fade-in 0.15s ease;
}

@keyframes sv-fade-in {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

.sv-modal {
  background: var(--sv-bg-primary);
  border: 1px solid var(--sv-border);
  border-radius: var(--sv-radius-lg);
  box-shadow: var(--sv-shadow-lg);
  width: min(720px, 90vw);
  max-height: 80vh;
  display: flex;
  flex-direction: column;
  animation: sv-slide-up 0.15s ease;
}

@keyframes sv-slide-up {
  from {
    transform: translateY(12px);
    opacity: 0;
  }
  to {
    transform: translateY(0);
    opacity: 1;
  }
}

.sv-modal__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--sv-space-md) var(--sv-space-lg);
  border-bottom: 1px solid var(--sv-border);
  flex-shrink: 0;
}

.sv-modal__title {
  font-size: var(--sv-font-lg);
  font-weight: 600;
  margin: 0;
}

.sv-modal__subtitle {
  font-size: var(--sv-font-sm);
  color: var(--sv-text-secondary);
  margin: 0;
  margin-top: 2px;
}

.sv-modal__close {
  background: none;
  border: none;
  cursor: pointer;
  color: var(--sv-text-secondary);
  padding: var(--sv-space-xs);
  border-radius: var(--sv-radius-sm);
  display: flex;
  align-items: center;
  justify-content: center;
}

.sv-modal__close:hover {
  background: var(--sv-bg-secondary);
  color: var(--sv-text-primary);
}

.sv-modal__body {
  padding: var(--sv-space-md) var(--sv-space-lg);
  overflow-y: auto;
  flex: 1;
}

/* Run log entries */

.sv-run-log {
  list-style: none;
  margin: 0;
  padding: 0;
}

.sv-run-log__entry {
  display: flex;
  align-items: flex-start;
  gap: var(--sv-space-sm);
  padding: var(--sv-space-xs) 0;
  border-bottom: 1px solid var(--sv-border-light, rgba(255, 255, 255, 0.06));
  font-size: var(--sv-font-sm);
  font-family: var(--sv-font-mono, 'Cascadia Code', 'Fira Code', monospace);
}

.sv-run-log__entry:last-child {
  border-bottom: none;
}

.sv-run-log__entry--warn {
  color: var(--sv-warning);
}

.sv-run-log__entry--error {
  color: var(--sv-error);
}

.sv-run-log__time {
  color: var(--sv-text-secondary);
  flex-shrink: 0;
  min-width: 70px;
  font-variant-numeric: tabular-nums;
}

.sv-run-log__message {
  flex: 1;
  word-break: break-word;
}

.sv-run-log__empty {
  text-align: center;
  color: var(--sv-text-secondary);
  padding: var(--sv-space-xl) 0;
}

/* Log icon button (used on job cards + activity list) */

.sv-log-icon-btn {
  background: none;
  border: none;
  cursor: pointer;
  color: var(--sv-text-secondary);
  padding: 2px 4px;
  border-radius: var(--sv-radius-sm);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.sv-log-icon-btn:hover {
  color: var(--sv-accent);
  background: var(--sv-bg-secondary);
}

.sv-log-icon-btn:focus-visible {
  outline: 2px solid var(--sv-accent);
  outline-offset: 1px;
}
```

**Step 4: Implement RunLogModal**

Create `packages/app/src/renderer/components/RunLogModal.tsx`:

```tsx
import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useServiceApi } from '../hooks/useServiceApi.js';

interface LogEntry {
  id: number;
  runId: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  filePath: string | null;
  timestamp: number;
}

interface RunWithLogs {
  id: string;
  startedAt?: number;
  logs: LogEntry[];
}

export interface RunLogModalProps {
  runId: string;
  jobName: string;
  onClose: () => void;
}

export function RunLogModal({ runId, jobName, onClose }: RunLogModalProps): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();
  const [run, setRun] = useState<RunWithLogs | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(false);

    api
      .fetchRunDetails(runId)
      .then((data) => {
        if (!cancelled) {
          setRun(data as RunWithLogs);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError(true);
          setLoading(false);
        }
      });

    return (): void => {
      cancelled = true;
    };
  }, [runId, api]);

  // Close on Escape
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return (): void => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const handleBackdropClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.target === e.currentTarget) onClose();
    },
    [onClose],
  );

  const formatTime = (ts: number): string => {
    const d = new Date(ts);
    return d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  };

  const runDate = run?.startedAt
    ? new Date(run.startedAt).toLocaleDateString('de-DE', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      })
    : '';

  return (
    <div className="sv-modal-backdrop" onClick={handleBackdropClick}>
      <div className="sv-modal" role="dialog" aria-label={t('runLog.title')}>
        <div className="sv-modal__header">
          <div>
            <h3 className="sv-modal__title">
              {t('runLog.title')}: {jobName}
            </h3>
            {runDate && <p className="sv-modal__subtitle">{runDate}</p>}
          </div>
          <button
            type="button"
            className="sv-modal__close"
            onClick={onClose}
            aria-label={t('runLog.close')}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M4 4l8 8M12 4l-8 8"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>

        <div className="sv-modal__body">
          {loading && <p className="sv-run-log__empty">{t('runLog.loading')}</p>}
          {error && <p className="sv-run-log__empty">{t('runLog.error')}</p>}
          {!loading && !error && run && run.logs.length === 0 && (
            <p className="sv-run-log__empty">{t('runLog.noLogs')}</p>
          )}
          {!loading && !error && run && run.logs.length > 0 && (
            <ul className="sv-run-log" aria-label={t('runLog.title')}>
              {run.logs.map((entry) => (
                <li
                  key={entry.id}
                  className={`sv-run-log__entry${entry.level === 'warn' ? ' sv-run-log__entry--warn' : ''}${entry.level === 'error' ? ' sv-run-log__entry--error' : ''}`}
                >
                  <span className="sv-run-log__time">{formatTime(entry.timestamp)}</span>
                  <span className="sv-run-log__message">{entry.message}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
```

**Step 5: Run test to verify it passes**

Run: `npx vitest run packages/app/src/renderer/components/RunLogModal.spec.tsx`
Expected: PASS (all 7 tests)

**Step 6: Commit**

```bash
git add packages/app/src/renderer/components/RunLogModal.tsx packages/app/src/renderer/components/RunLogModal.spec.tsx packages/app/src/renderer/styles/components.css
git commit -m "feat(app): add RunLogModal component with tests (#54)"
```

---

### Task 6: Add log icon to Dashboard job cards + activity list

**Files:**

- Modify: `packages/app/src/renderer/pages/DashboardPage.tsx`
- Modify: `packages/app/src/renderer/pages/DashboardPage.spec.tsx`

**Step 1: Add state and imports to DashboardPage**

At the top, add:

```typescript
import { RunLogModal } from '../components/RunLogModal.js';
```

In the component body, add state:

```typescript
const [logModalRunId, setLogModalRunId] = useState<string | null>(null);
const [logModalJobName, setLogModalJobName] = useState('');
```

Helper to open modal for a job's last run:

```typescript
const openLogForJob = useCallback(
  (jobId: string): void => {
    const lastRun = runs.find((r) => r.jobId === jobId);
    const job = jobs.find((j) => j.id === jobId);
    if (lastRun) {
      setLogModalRunId(lastRun.id);
      setLogModalJobName(job?.name ?? '');
    }
  },
  [runs, jobs],
);

const openLogForRun = useCallback(
  (runId: string): void => {
    const run = runs.find((r) => r.id === runId);
    const job = run ? jobs.find((j) => j.id === run.jobId) : undefined;
    setLogModalRunId(runId);
    setLogModalJobName(job?.name ?? '');
  },
  [runs, jobs],
);
```

**Step 2: Add log icon to job cards**

In the jobs.map section, after the "Run Now" button, add:

```tsx
{
  lastJobRun && (
    <button
      type="button"
      className="sv-log-icon-btn"
      onClick={(e) => {
        e.stopPropagation();
        openLogForJob(job.id);
      }}
      aria-label={t('runLog.title')}
      title={t('runLog.title')}
    >
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M3 2h7l3 3v9a1 1 0 01-1 1H3a1 1 0 01-1-1V3a1 1 0 011-1z"
          stroke="currentColor"
          strokeWidth="1.2"
        />
        <path
          d="M5 7h6M5 9.5h6M5 12h4"
          stroke="currentColor"
          strokeWidth="1"
          strokeLinecap="round"
        />
      </svg>
    </button>
  );
}
```

Also add **last run info** to job cards. After the `sv-dashboard-job__last-run` span, add a status indicator:

```tsx
{
  lastJobRun && (
    <span
      className={`sv-status-dot__indicator ${statusDotClass(lastJobRun.status)}`}
      style={{ width: 6, height: 6, borderRadius: '50%', display: 'inline-block', marginLeft: 4 }}
      aria-label={t(`jobs.${statusI18nKey(lastJobRun.status)}`)}
    />
  );
}
```

**Step 3: Add log icon to activity feed**

In the runs.map section (activity feed), after the `sv-activity-feed__files` span, add:

```tsx
<button
  type="button"
  className="sv-log-icon-btn"
  onClick={(e) => {
    e.stopPropagation();
    openLogForRun(run.id);
  }}
  aria-label={t('runLog.title')}
  title={t('runLog.title')}
>
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M3 2h7l3 3v9a1 1 0 01-1 1H3a1 1 0 01-1-1V3a1 1 0 011-1z"
      stroke="currentColor"
      strokeWidth="1.2"
    />
    <path d="M5 7h6M5 9.5h6M5 12h4" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
  </svg>
</button>
```

**Step 4: Render the modal**

At the end of the component's return JSX (before the closing fragment or div), add:

```tsx
{
  logModalRunId && (
    <RunLogModal
      runId={logModalRunId}
      jobName={logModalJobName}
      onClose={() => setLogModalRunId(null)}
    />
  );
}
```

**Step 5: Update tests**

In `DashboardPage.spec.tsx`, add a test:

```typescript
it('opens run log modal when log icon is clicked in activity feed', async () => {
  // Mock API to return jobs and runs
  // Find log icon button, click it
  // Assert RunLogModal appears (role="dialog")
});
```

**Step 6: Run tests**

Run: `npx vitest run packages/app/src/renderer/pages/DashboardPage.spec.tsx`
Expected: PASS

**Step 7: Commit**

```bash
git add packages/app/src/renderer/pages/DashboardPage.tsx packages/app/src/renderer/pages/DashboardPage.spec.tsx
git commit -m "feat(app): add log icon to dashboard job cards and activity feed (#54)"
```

---

### Task 7: Add log icon to LogsPage run table

**Files:**

- Modify: `packages/app/src/renderer/pages/LogsPage.tsx`

**Step 1: Add state and imports**

```typescript
import { RunLogModal } from '../components/RunLogModal.js';

// In the component:
const [logModalRunId, setLogModalRunId] = useState<string | null>(null);
const [logModalJobName, setLogModalJobName] = useState('');
```

**Step 2: Add log icon column to table**

In the table header row, add a new `<th>` after the bytes column:

```tsx
<th className="sv-table__th" style={{ width: 48 }}>
  {/* Log */}
</th>
```

In each table row, add a new `<td>` after the bytes `<td>`:

```tsx
<td className="sv-table__td">
  <button
    type="button"
    className="sv-log-icon-btn"
    onClick={(e) => {
      e.stopPropagation();
      const job = jobs.find((j) => j.id === run.jobId);
      setLogModalRunId(run.id);
      setLogModalJobName(job?.name ?? run.jobId);
    }}
    aria-label={t('runLog.title')}
    title={t('runLog.title')}
  >
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3 2h7l3 3v9a1 1 0 01-1 1H3a1 1 0 01-1-1V3a1 1 0 011-1z"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <path d="M5 7h6M5 9.5h6M5 12h4" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
    </svg>
  </button>
</td>
```

**Step 3: Render the modal**

At the end of the component JSX:

```tsx
{
  logModalRunId && (
    <RunLogModal
      runId={logModalRunId}
      jobName={logModalJobName}
      onClose={() => setLogModalRunId(null)}
    />
  );
}
```

**Step 4: Run tests**

Run: `npx vitest run packages/app/src/renderer/pages/LogsPage.tsx`
Expected: PASS (existing tests should still pass)

**Step 5: Commit**

```bash
git add packages/app/src/renderer/pages/LogsPage.tsx
git commit -m "feat(app): add log icon to LogsPage run table (#54)"
```

---

### Task 8: Export LogEntry from core + verify full integration

**Files:**

- Modify: `packages/core/src/models/types.ts` (verify LogEntry is exported)
- Modify: `packages/core/src/models/index.ts` (verify re-export)

**Step 1: Verify LogEntry is exported from core**

Check if `LogEntry` and `LogLevel` are exported from `packages/core/src/models/index.ts`. If not, add them.

**Step 2: Run full test suite**

Run: `npm test`
Expected: All tests pass

**Step 3: Run typecheck**

Run: `npm run typecheck`
Expected: No errors

**Step 4: Run lint**

Run: `npm run lint`
Expected: No new errors (only pre-existing warnings)

**Step 5: Commit if any changes were needed**

```bash
git add packages/core/src/models/types.ts packages/core/src/models/index.ts
git commit -m "chore(core): ensure LogEntry type is exported (#54)"
```

---

## Summary of All Changes

| #   | Task                      | Files                                                       | Commit Message                                   |
| --- | ------------------------- | ----------------------------------------------------------- | ------------------------------------------------ |
| 1   | Per-file logging          | `sync-engine-service.ts`                                    | `feat(service): log per-file copy/delete events` |
| 2   | Silent skip + job:skipped | `sync-engine-service.ts`, `ws-routes.ts`, `useWebSocket.ts` | `fix(service): silent skip for duplicate runs`   |
| 3   | fetchRunDetails hook      | `useServiceApi.ts`, `useServiceApi.spec.ts`                 | `feat(app): add fetchRunDetails API hook`        |
| 4   | i18n keys                 | `de.json`, `en.json`                                        | `feat(app): add i18n keys for run-log modal`     |
| 5   | RunLogModal component     | `RunLogModal.tsx`, `RunLogModal.spec.tsx`, `components.css` | `feat(app): add RunLogModal component`           |
| 6   | Dashboard log icons       | `DashboardPage.tsx`, `DashboardPage.spec.tsx`               | `feat(app): add log icon to dashboard`           |
| 7   | LogsPage log icon         | `LogsPage.tsx`                                              | `feat(app): add log icon to LogsPage`            |
| 8   | Core export + integration | `types.ts`, `index.ts`                                      | `chore(core): ensure LogEntry exported`          |
