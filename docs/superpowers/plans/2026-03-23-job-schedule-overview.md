# Job Schedule Overview + Next-Jobs Widget — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a grouped "Nach Zeit" view on the Jobs page and a "Nächste geplante Jobs" widget on the Dashboard showing the next 3 upcoming jobs with estimated duration.

**Architecture:** New utility functions in `cron-utils.ts` (`getNextCronDate`, `getMedianDuration`, `formatEstimatedDuration`) using the `cron-parser` library. The Jobs page gets a new sort mode that groups jobs by schedule frequency. The Dashboard gets a new widget section between Stats Cards and Recent Activity.

**Tech Stack:** cron-parser (new dependency), React 18, react-i18next, Vitest, @testing-library/react

**Spec:** `docs/superpowers/specs/2026-03-23-job-schedule-overview-design.md`

---

### Task 1: Install cron-parser dependency

**Files:**

- Modify: `packages/app/package.json`

- [ ] **Step 1: Install cron-parser**

```bash
cd packages/app && npm install cron-parser
```

- [ ] **Step 2: Verify installation**

```bash
node -e "const { parseExpression } = require('cron-parser'); console.log(parseExpression('*/5 * * * *').next().toString())"
```

Expected: prints the next date for a 5-minute cron

- [ ] **Step 3: Commit**

```bash
git add packages/app/package.json package-lock.json
git commit -m "chore(app): add cron-parser dependency for next-run calculation"
```

---

### Task 2: Add getNextCronDate utility + tests (TDD)

**Files:**

- Test: `packages/app/src/renderer/utils/cron-utils.spec.ts`
- Modify: `packages/app/src/renderer/utils/cron-utils.ts`

- [ ] **Step 1: Write failing tests for getNextCronDate**

Add a new `describe('getNextCronDate', ...)` block to `cron-utils.spec.ts`:

```typescript
import { getNextCronDate } from './cron-utils.js';

describe('getNextCronDate', () => {
  const baseDate = new Date('2026-03-23T10:00:00');

  it('returns next occurrence for minutely cron', () => {
    const next = getNextCronDate('*/5 * * * *', baseDate);
    expect(next).not.toBeNull();
    expect(next!.getTime()).toBeGreaterThan(baseDate.getTime());
    expect(next!.getMinutes() % 5).toBe(0);
  });

  it('returns next occurrence for hourly cron', () => {
    const next = getNextCronDate('0 */2 * * *', baseDate);
    expect(next).not.toBeNull();
    expect(next!.getTime()).toBeGreaterThan(baseDate.getTime());
  });

  it('returns next occurrence for daily cron', () => {
    // Daily at 14:00 — from 10:00, next should be today 14:00
    const next = getNextCronDate('0 14 * * *', baseDate);
    expect(next).not.toBeNull();
    expect(next!.getHours()).toBe(14);
    expect(next!.getMinutes()).toBe(0);
  });

  it('returns next day for daily cron when time has passed', () => {
    // Daily at 08:00 — from 10:00, next should be tomorrow 08:00
    const next = getNextCronDate('0 8 * * *', baseDate);
    expect(next).not.toBeNull();
    expect(next!.getDate()).toBe(24);
    expect(next!.getHours()).toBe(8);
  });

  it('returns next occurrence for weekly cron', () => {
    // Every Monday at 09:00, baseDate is Monday March 23
    const next = getNextCronDate('0 9 * * 1', baseDate);
    expect(next).not.toBeNull();
    // baseDate is 10:00 Monday, so 09:00 has passed -> next Monday
    expect(next!.getDay()).toBe(1);
  });

  it('returns next occurrence for monthly cron', () => {
    const next = getNextCronDate('0 0 1 * *', baseDate);
    expect(next).not.toBeNull();
    expect(next!.getDate()).toBe(1);
    // March 23 -> April 1
    expect(next!.getMonth()).toBe(3); // April = 3
  });

  it('returns null for invalid cron expression', () => {
    expect(getNextCronDate('invalid', baseDate)).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(getNextCronDate('', baseDate)).toBeNull();
  });

  it('uses current date when no base date provided', () => {
    const next = getNextCronDate('*/1 * * * *');
    expect(next).not.toBeNull();
    expect(next!.getTime()).toBeGreaterThan(Date.now());
  });

  it('handles 6-field secondly cron by stripping first field', () => {
    // node-cron 6-field: */30 * * * * * (every 30 seconds)
    // cron-parser only does 5-field, so we convert: treat as */1 * * * * (every minute)
    const next = getNextCronDate('*/30 * * * * *', baseDate);
    // Should either work or return null gracefully — not throw
    expect(() => getNextCronDate('*/30 * * * * *', baseDate)).not.toThrow();
  });

  it('handles midnight rollover correctly', () => {
    // At 23:58, daily cron at 23:59 → should be today 23:59
    const lateNight = new Date('2026-03-23T23:58:00');
    const next = getNextCronDate('59 23 * * *', lateNight);
    expect(next).not.toBeNull();
    expect(next!.getDate()).toBe(23);
    expect(next!.getHours()).toBe(23);
    expect(next!.getMinutes()).toBe(59);
  });

  it('rolls to next day after midnight cron has passed', () => {
    // At 00:05, daily cron at 00:00 → should be tomorrow 00:00
    const afterMidnight = new Date('2026-03-23T00:05:00');
    const next = getNextCronDate('0 0 * * *', afterMidnight);
    expect(next).not.toBeNull();
    expect(next!.getDate()).toBe(24);
  });
});
```

- [ ] **Step 2: Run tests — verify they fail**

```bash
npx vitest run packages/app/src/renderer/utils/cron-utils.spec.ts
```

Expected: FAIL — `getNextCronDate` is not exported from cron-utils

- [ ] **Step 3: Implement getNextCronDate**

Add to `packages/app/src/renderer/utils/cron-utils.ts`:

```typescript
import { parseExpression } from 'cron-parser';

/**
 * Calculate the next occurrence of a cron expression from a given base date.
 * Supports standard 5-field cron expressions.
 * For 6-field node-cron expressions (with seconds), strips the seconds field.
 * Returns null for invalid expressions.
 */
export function getNextCronDate(cron: string, from?: Date): Date | null {
  const trimmed = cron.trim();
  if (!trimmed) return null;

  // 6-field node-cron (seconds field) → strip to 5-field
  const fields = trimmed.split(/\s+/);
  const expr = fields.length === 6 ? fields.slice(1).join(' ') : trimmed;

  try {
    const interval = parseExpression(expr, {
      currentDate: from ?? new Date(),
    });
    return interval.next().toDate();
  } catch {
    return null;
  }
}
```

- [ ] **Step 4: Run tests — verify they pass**

```bash
npx vitest run packages/app/src/renderer/utils/cron-utils.spec.ts
```

Expected: ALL PASS

- [ ] **Step 5: Commit**

```bash
git add packages/app/src/renderer/utils/cron-utils.ts packages/app/src/renderer/utils/cron-utils.spec.ts
git commit -m "feat(app): add getNextCronDate utility using cron-parser"
```

---

### Task 3: Add getMedianDuration + formatEstimatedDuration utilities + tests (TDD)

**Files:**

- Test: `packages/app/src/renderer/utils/cron-utils.spec.ts`
- Modify: `packages/app/src/renderer/utils/cron-utils.ts`

- [ ] **Step 1: Write failing tests**

Add to `cron-utils.spec.ts`:

```typescript
import { getMedianDuration, formatEstimatedDuration } from './cron-utils.js';
import type { Run } from '@syncvault/core';

describe('getMedianDuration', () => {
  function makeRun(startedAt: number, finishedAt: number | null): Run {
    return {
      id: `run-${startedAt}`,
      jobId: 'j1',
      status: 'success' as const,
      startedAt,
      finishedAt,
      filesScanned: 0,
      filesCopied: 0,
      filesDeleted: 0,
      filesSkipped: 0,
      bytesTotal: 0,
      errorMessage: null,
      remainingPlan: null,
    };
  }

  it('returns null for empty array', () => {
    expect(getMedianDuration([])).toBeNull();
  });

  it('returns null when no runs have finishedAt', () => {
    const runs = [makeRun(1000, null), makeRun(2000, null)];
    expect(getMedianDuration(runs)).toBeNull();
  });

  it('returns duration for single completed run', () => {
    const runs = [makeRun(1000, 6000)]; // 5000ms
    expect(getMedianDuration(runs)).toBe(5000);
  });

  it('returns median for odd number of runs', () => {
    const runs = [
      makeRun(0, 3000), // 3000ms
      makeRun(0, 1000), // 1000ms
      makeRun(0, 5000), // 5000ms
    ];
    expect(getMedianDuration(runs)).toBe(3000);
  });

  it('returns median for even number of runs', () => {
    const runs = [
      makeRun(0, 2000), // 2000ms
      makeRun(0, 4000), // 4000ms
      makeRun(0, 6000), // 6000ms
      makeRun(0, 8000), // 8000ms
    ];
    // Median of [2000, 4000, 6000, 8000] = (4000 + 6000) / 2 = 5000
    expect(getMedianDuration(runs)).toBe(5000);
  });

  it('filters out runs without finishedAt', () => {
    const runs = [
      makeRun(0, 2000), // 2000ms
      makeRun(0, null), // running — skip
      makeRun(0, 6000), // 6000ms
    ];
    // Median of [2000, 6000] = 4000
    expect(getMedianDuration(runs)).toBe(4000);
  });

  it('only considers last 10 runs', () => {
    const runs: Run[] = [];
    // 12 runs: durations 1000..12000
    for (let i = 1; i <= 12; i++) {
      runs.push(makeRun(i * 100, i * 100 + i * 1000));
    }
    // Last 10 by startedAt: durations 3000..12000
    const result = getMedianDuration(runs);
    expect(result).not.toBeNull();
    // Median of [3000,4000,5000,6000,7000,8000,9000,10000,11000,12000] = (7000+8000)/2 = 7500
    expect(result).toBe(7500);
  });
});

describe('formatEstimatedDuration', () => {
  const t = ((key: string, opts?: Record<string, unknown>) => {
    if (key === 'nextJobs.durationSeconds') return `${String(opts?.seconds)} Sek`;
    if (key === 'nextJobs.durationMinutes') return `${String(opts?.minutes)} Min`;
    if (key === 'nextJobs.durationMinutesSeconds')
      return `${String(opts?.minutes)} Min ${String(opts?.seconds)} Sek`;
    if (key === 'nextJobs.durationHours') return `${String(opts?.hours)} Std`;
    if (key === 'nextJobs.durationHoursMinutes')
      return `${String(opts?.hours)} Std ${String(opts?.minutes)} Min`;
    return key;
  }) as unknown as import('i18next').TFunction;

  it('formats seconds only', () => {
    expect(formatEstimatedDuration(45000, t)).toBe('45 Sek');
  });

  it('formats minutes only', () => {
    expect(formatEstimatedDuration(180000, t)).toBe('3 Min');
  });

  it('formats minutes and seconds', () => {
    expect(formatEstimatedDuration(135000, t)).toBe('2 Min 15 Sek');
  });

  it('formats hours only', () => {
    expect(formatEstimatedDuration(7200000, t)).toBe('2 Std');
  });

  it('formats hours and minutes', () => {
    expect(formatEstimatedDuration(5400000, t)).toBe('1 Std 30 Min');
  });
});
```

- [ ] **Step 2: Run tests — verify they fail**

```bash
npx vitest run packages/app/src/renderer/utils/cron-utils.spec.ts
```

Expected: FAIL — functions not exported

- [ ] **Step 3: Implement getMedianDuration and formatEstimatedDuration**

Add to `packages/app/src/renderer/utils/cron-utils.ts`:

```typescript
import type { Run } from '@syncvault/core';

/**
 * Calculate the median duration of the last 10 completed runs.
 * Only considers runs with a non-null `finishedAt`.
 * Returns duration in milliseconds, or null if no completed runs.
 */
export function getMedianDuration(runs: Run[]): number | null {
  // Sort by startedAt descending, take last 10
  const sorted = [...runs].sort((a, b) => b.startedAt - a.startedAt).slice(0, 10);

  const durations = sorted
    .filter((r): r is Run & { finishedAt: number } => r.finishedAt !== null)
    .map((r) => r.finishedAt - r.startedAt)
    .sort((a, b) => a - b);

  if (durations.length === 0) return null;

  const mid = Math.floor(durations.length / 2);
  if (durations.length % 2 === 0) {
    return (durations[mid - 1]! + durations[mid]!) / 2;
  }
  return durations[mid]!;
}

/**
 * Format a duration in milliseconds to a human-readable string.
 * Uses i18n keys for localization.
 */
export function formatEstimatedDuration(ms: number, t: TFunction): string {
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0 && minutes > 0) {
    return t('nextJobs.durationHoursMinutes', { hours, minutes });
  }
  if (hours > 0) {
    return t('nextJobs.durationHours', { hours });
  }
  if (minutes > 0 && seconds > 0) {
    return t('nextJobs.durationMinutesSeconds', { minutes, seconds });
  }
  if (minutes > 0) {
    return t('nextJobs.durationMinutes', { minutes });
  }
  return t('nextJobs.durationSeconds', { seconds });
}
```

Note: `TFunction` is already imported at the top of cron-utils.ts (`import type { TFunction } from 'i18next'`). The `Run` type import needs to be added.

- [ ] **Step 4: Run tests — verify they pass**

```bash
npx vitest run packages/app/src/renderer/utils/cron-utils.spec.ts
```

Expected: ALL PASS

- [ ] **Step 5: Commit**

```bash
git add packages/app/src/renderer/utils/cron-utils.ts packages/app/src/renderer/utils/cron-utils.spec.ts
git commit -m "feat(app): add getMedianDuration and formatEstimatedDuration utilities"
```

---

### Task 4: Add i18n keys for schedule groups + next-jobs widget

**Files:**

- Modify: `packages/app/src/renderer/i18n/locales/de.json`
- Modify: `packages/app/src/renderer/i18n/locales/en.json`

- [ ] **Step 1: Add German i18n keys**

Add to `de.json` inside the `"schedule"` object (after existing keys):

```json
"groupMinutely": "Minütlich",
"groupHourly": "Stündlich",
"groupDaily": "Täglich",
"groupWeekly": "Wöchentlich",
"groupMonthly": "Monatlich",
"groupManual": "Manuell / Kein Zeitplan",
"groupSecondly": "Sekündlich",
"jobCount": "{{count}} Jobs",
"sortBySchedule": "Nach Zeit"
```

Add new top-level `"nextJobs"` object to `de.json`:

```json
"nextJobs": {
  "title": "Nächste geplante Jobs",
  "in": "in {{time}}",
  "estimatedDuration": "~{{duration}}",
  "noEstimate": "Keine Schätzung",
  "durationSeconds": "{{seconds}} Sek",
  "durationMinutes": "{{minutes}} Min",
  "durationMinutesSeconds": "{{minutes}} Min {{seconds}} Sek",
  "durationHours": "{{hours}} Std",
  "durationHoursMinutes": "{{hours}} Std {{minutes}} Min"
}
```

- [ ] **Step 2: Add English i18n keys**

Add to `en.json` inside the `"schedule"` object:

```json
"groupMinutely": "Minutely",
"groupHourly": "Hourly",
"groupDaily": "Daily",
"groupWeekly": "Weekly",
"groupMonthly": "Monthly",
"groupManual": "Manual / No Schedule",
"groupSecondly": "Every Second",
"jobCount": "{{count}} jobs",
"sortBySchedule": "By Schedule"
```

Add new top-level `"nextJobs"` object to `en.json`:

```json
"nextJobs": {
  "title": "Next Scheduled Jobs",
  "in": "in {{time}}",
  "estimatedDuration": "~{{duration}}",
  "noEstimate": "No estimate",
  "durationSeconds": "{{seconds}} sec",
  "durationMinutes": "{{minutes}} min",
  "durationMinutesSeconds": "{{minutes}} min {{seconds}} sec",
  "durationHours": "{{hours}} h",
  "durationHoursMinutes": "{{hours}} h {{minutes}} min"
}
```

- [ ] **Step 3: Commit**

```bash
git add packages/app/src/renderer/i18n/locales/de.json packages/app/src/renderer/i18n/locales/en.json
git commit -m "feat(app): add i18n keys for schedule groups and next-jobs widget (DE/EN)"
```

---

### Task 5: Add CSS styles for schedule groups + next-jobs widget

**Files:**

- Modify: `packages/app/src/renderer/styles/components.css`

- [ ] **Step 1: Add styles**

Append to `components.css`:

```css
/* ==========================================================================
   SCHEDULE GROUP VIEW (Jobs Page)
   ========================================================================== */

.sv-schedule-groups {
  display: flex;
  flex-direction: column;
  gap: var(--sv-space-6);
}

.sv-schedule-group__header {
  display: flex;
  align-items: center;
  gap: var(--sv-space-3);
  padding-bottom: var(--sv-space-2);
  border-bottom: 1px solid var(--sv-border);
}

.sv-schedule-group__title {
  font-size: var(--sv-text-base);
  font-weight: 600;
  color: var(--sv-text-primary);
  margin: 0;
}

.sv-schedule-group__count {
  font-size: var(--sv-text-sm);
  color: var(--sv-text-secondary);
  font-weight: 400;
}

.sv-schedule-group__jobs {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: var(--sv-space-4);
  padding-top: var(--sv-space-3);
}

/* ==========================================================================
   NEXT SCHEDULED JOBS WIDGET (Dashboard)
   ========================================================================== */

.sv-next-jobs {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: var(--sv-space-4);
}

.sv-next-job-card {
  display: flex;
  flex-direction: column;
  gap: var(--sv-space-2);
  padding: var(--sv-space-4);
  background: var(--sv-surface-card);
  border: 1px solid var(--sv-border);
  border-radius: var(--sv-radius-lg);
  transition: border-color 0.15s ease;
}

.sv-next-job-card:hover {
  border-color: var(--sv-primary);
}

.sv-next-job-card__name {
  font-weight: 600;
  font-size: var(--sv-text-base);
  color: var(--sv-text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sv-next-job-card__desc {
  font-size: var(--sv-text-sm);
  color: var(--sv-text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  line-height: 1.4;
}

.sv-next-job-card__meta {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--sv-space-3);
  margin-top: var(--sv-space-1);
}

.sv-next-job-card__time {
  font-size: var(--sv-text-sm);
  font-weight: 500;
  color: var(--sv-primary);
}

.sv-next-job-card__duration {
  font-size: var(--sv-text-xs);
  color: var(--sv-text-secondary);
  font-style: italic;
}

@media (forced-colors: active) {
  .sv-next-job-card {
    border: 1px solid ButtonText;
  }
  .sv-schedule-group__header {
    border-bottom-color: ButtonText;
  }
}
```

- [ ] **Step 2: Commit**

```bash
git add packages/app/src/renderer/styles/components.css
git commit -m "style(app): add CSS for schedule group view and next-jobs widget"
```

---

### Task 6: Jobs page — grouped "Nach Zeit" view + tests (TDD)

**Files:**

- Test: `packages/app/src/renderer/pages/JobsPage.spec.tsx`
- Modify: `packages/app/src/renderer/pages/JobsPage.tsx`

- [ ] **Step 1: Write failing tests for grouped view**

Add to `JobsPage.spec.tsx`, inside the existing `describe('JobsPage', ...)`:

```typescript
import { parseCron } from '../utils/cron-utils.js';

// Additional sample data for schedule grouping
const scheduledJobs = [
  {
    ...sampleJobs[0],
    id: 'job-daily',
    name: 'Daily Backup',
    triggers: [{ type: 'schedule', cron: '0 2 * * *' }],
    enabled: true,
  },
  {
    ...sampleJobs[0],
    id: 'job-hourly',
    name: 'Hourly Sync',
    triggers: [{ type: 'schedule', cron: '0 */1 * * *' }],
    enabled: true,
  },
  {
    ...sampleJobs[0],
    id: 'job-manual',
    name: 'Manual Job',
    triggers: [{ type: 'manual' }],
    enabled: true,
  },
];

function stubFetchScheduledJobs(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/jobs'))
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(scheduledJobs) });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
    }),
  );
}

it('should show "Nach Zeit" sort button', async () => {
  stubFetchScheduledJobs();
  render(<JobsPage />, { wrapper: Wrapper });
  await screen.findByText('Daily Backup');

  const sortGroup = screen.getByRole('group', { name: /Sortieren/i });
  expect(within(sortGroup).getByText('Nach Zeit')).toBeInTheDocument();
});

it('should render schedule group headings when "Nach Zeit" is selected', async () => {
  stubFetchScheduledJobs();
  render(<JobsPage />, { wrapper: Wrapper });
  await screen.findByText('Daily Backup');

  const sortBtn = screen.getByRole('button', { name: /Nach Zeit/i });
  fireEvent.click(sortBtn);

  // Should show group headings for non-empty groups
  expect(await screen.findByText(/Täglich/)).toBeInTheDocument();
  expect(screen.getByText(/Stündlich/)).toBeInTheDocument();
  expect(screen.getByText(/Manuell/)).toBeInTheDocument();
});

it('should not show empty schedule groups', async () => {
  stubFetchScheduledJobs();
  render(<JobsPage />, { wrapper: Wrapper });
  await screen.findByText('Daily Backup');

  const sortBtn = screen.getByRole('button', { name: /Nach Zeit/i });
  fireEvent.click(sortBtn);

  await screen.findByText(/Täglich/);
  // No minutely or weekly jobs in sample data
  expect(screen.queryByText(/Minütlich/)).not.toBeInTheDocument();
  expect(screen.queryByText(/Wöchentlich/)).not.toBeInTheDocument();
});
```

- [ ] **Step 2: Run tests — verify they fail**

```bash
npx vitest run packages/app/src/renderer/pages/JobsPage.spec.tsx
```

Expected: FAIL — no "Nach Zeit" button exists

- [ ] **Step 3: Implement grouped view in JobsPage.tsx**

Changes to `packages/app/src/renderer/pages/JobsPage.tsx`:

1. Add imports:

   ```typescript
   import { parseCron, getNextCronDate } from '../utils/cron-utils.js';
   import type { Frequency } from '../utils/cron-utils.js';
   import type { TFunction } from 'i18next';
   ```

   Also add `Job` to the existing `@syncvault/core` import (it's already there as a type import).

2. Extend `SortKey` type:

   ```typescript
   type SortKey = 'name' | 'type' | 'status' | 'lastRun' | 'schedule';
   ```

3. Add the "Nach Zeit" sort button to `sortButtons` array:

   ```typescript
   { key: 'schedule', label: t('schedule.sortBySchedule') },
   ```

4. Add helper functions to classify a job's schedule frequency:

   ```typescript
   type ScheduleGroup = Frequency | 'manual';

   const SCHEDULE_GROUP_ORDER: ScheduleGroup[] = [
     'secondly',
     'minutely',
     'hourly',
     'daily',
     'weekly',
     'monthly',
     'manual',
   ];

   /** Frequency rank for finding shortest interval (lowest = most frequent) */
   const FREQUENCY_RANK: Record<Frequency, number> = {
     secondly: 0,
     minutely: 1,
     hourly: 2,
     daily: 3,
     weekly: 4,
     monthly: 5,
   };

   /**
    * Get the schedule group for a set of triggers.
    * For jobs with multiple schedule triggers, returns the most frequent (shortest interval).
    */
   function getScheduleGroup(triggers: Job['triggers'] | Workflow['triggers']): ScheduleGroup {
     let bestGroup: ScheduleGroup = 'manual';
     let bestRank = Infinity;

     for (const tr of triggers) {
       if (tr.type !== 'schedule' || !(tr as { cron?: string }).cron) continue;
       const cron = (tr as { cron?: string }).cron!;
       const parsed = parseCron(cron);
       if (!parsed) continue;
       const rank = FREQUENCY_RANK[parsed.frequency];
       if (rank < bestRank) {
         bestRank = rank;
         bestGroup = parsed.frequency;
       }
     }
     return bestGroup;
   }

   function getScheduleGroupLabel(group: ScheduleGroup, t: TFunction): string {
     const key = `schedule.group${group.charAt(0).toUpperCase() + group.slice(1)}`;
     return t(key);
   }

   /** Extract triggers from a DisplayJob, handling the `unknown` _job type. */
   function getTriggersFromDisplay(dj: DisplayJob): Job['triggers'] {
     if (dj._workflow) return dj._workflow.triggers;
     if (dj._job) return (dj._job as Job).triggers;
     return [];
   }
   ```

5. Add a `useMemo` for grouped jobs (only computed when `sortKey === 'schedule'`):

   ```typescript
   const groupedJobs = useMemo(() => {
     if (sortKey !== 'schedule') return null;

     const groups = new Map<ScheduleGroup, DisplayJob[]>();
     for (const job of filteredJobs) {
       const triggers = getTriggersFromDisplay(job);
       const group = getScheduleGroup(triggers);
       const arr = groups.get(group) ?? [];
       arr.push(job);
       groups.set(group, arr);
     }

     // Sort within each group by next run time
     for (const [, jobsInGroup] of groups) {
       jobsInGroup.sort((a, b) => {
         const triggersA = getTriggersFromDisplay(a);
         const triggersB = getTriggersFromDisplay(b);
         const cronA = triggersA.find(
           (tr) => tr.type === 'schedule' && (tr as { cron?: string }).cron,
         );
         const cronB = triggersB.find(
           (tr) => tr.type === 'schedule' && (tr as { cron?: string }).cron,
         );
         const nextA = cronA
           ? (getNextCronDate((cronA as { cron: string }).cron)?.getTime() ?? Infinity)
           : Infinity;
         const nextB = cronB
           ? (getNextCronDate((cronB as { cron: string }).cron)?.getTime() ?? Infinity)
           : Infinity;
         return nextA - nextB;
       });
     }

     // Return ordered groups (only non-empty)
     return SCHEDULE_GROUP_ORDER.filter((g) => groups.has(g)).map((g) => ({
       group: g,
       jobs: groups.get(g)!,
     }));
   }, [sortKey, filteredJobs]);
   ```

6. In the render section, replace the `sv-job-grid` div with a conditional:
   ```tsx
   {
     sortKey === 'schedule' && groupedJobs ? (
       <div className="sv-schedule-groups" role="list" aria-label={t('jobs.title')}>
         {groupedJobs.map(({ group, jobs: groupJobs }) => (
           <div key={group} className="sv-schedule-group" role="listitem">
             <div className="sv-schedule-group__header">
               <h3 className="sv-schedule-group__title">{getScheduleGroupLabel(group, t)}</h3>
               <span className="sv-schedule-group__count">
                 ({t('schedule.jobCount', { count: groupJobs.length })})
               </span>
             </div>
             <div className="sv-schedule-group__jobs">
               {groupJobs.map((job) => {
                 const lastRun = lastRunByJob.get(job.id);
                 const runProgress = getRunProgress(job.id);
                 return (
                   <JobCard
                     key={job.id}
                     job={job}
                     lastRun={lastRun}
                     workflow={job._workflow}
                     runProgress={runProgress}
                     onStart={handleStart}
                     onEdit={handleEdit}
                     onDelete={handleCardDelete}
                   />
                 );
               })}
             </div>
           </div>
         ))}
       </div>
     ) : (
       <div className="sv-job-grid" role="list" aria-label={t('jobs.title')}>
         {/* ... existing card grid code ... */}
       </div>
     );
   }
   ```

- [ ] **Step 4: Run tests — verify they pass**

```bash
npx vitest run packages/app/src/renderer/pages/JobsPage.spec.tsx
```

Expected: ALL PASS

- [ ] **Step 5: Run full app test suite to check for regressions**

```bash
npm run test:app
```

Expected: ALL PASS

- [ ] **Step 6: Commit**

```bash
git add packages/app/src/renderer/pages/JobsPage.tsx packages/app/src/renderer/pages/JobsPage.spec.tsx
git commit -m "feat(app): add grouped 'Nach Zeit' schedule view on Jobs page"
```

---

### Task 7: Dashboard — "Nächste geplante Jobs" widget + tests (TDD)

**Files:**

- Test: `packages/app/src/renderer/pages/DashboardPage.spec.tsx`
- Modify: `packages/app/src/renderer/pages/DashboardPage.tsx`

- [ ] **Step 1: Write failing tests for next-jobs widget**

Add to `DashboardPage.spec.tsx`, inside the existing `describe`:

```typescript
it('should render next scheduled jobs widget when scheduled jobs exist', async () => {
  const scheduledJobs = [
    {
      id: 'j1',
      name: 'Scheduled Backup',
      description: 'Backs up docs daily',
      type: 'backup',
      source: { type: 'local', path: '/src' },
      destination: { type: 'local', path: '/dst' },
      triggers: [{ type: 'schedule', cron: '0 14 * * *' }],
      filters: {},
      options: { conflictStrategy: 'newer-wins', retryCount: 3, retryDelayMs: 5000, versionBackup: false, deleteOrphans: false },
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
  ];
  const completedRuns = [
    {
      id: 'r1',
      jobId: 'j1',
      status: 'success',
      startedAt: Date.now() - 120000,
      finishedAt: Date.now() - 60000,
      filesScanned: 50,
      filesCopied: 10,
      filesDeleted: 0,
      filesSkipped: 40,
      bytesTotal: 500000,
      errorMessage: null,
      remainingPlan: null,
    },
  ];

  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/workflows'))
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      if (url.includes('/api/jobs'))
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(scheduledJobs) });
      if (url.includes('/api/runs'))
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(completedRuns) });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
    }),
  );

  render(<DashboardPage />, { wrapper: Wrapper });

  // Widget title should be present
  expect(await screen.findByText('Nächste geplante Jobs')).toBeInTheDocument();
  // Job name should appear in widget
  expect(screen.getByText('Scheduled Backup')).toBeTruthy();
});

it('should not render next-jobs widget when no scheduled jobs exist', async () => {
  const manualJobs = [
    {
      id: 'j1',
      name: 'Manual Job',
      description: '',
      type: 'backup',
      source: { type: 'local', path: '/src' },
      destination: { type: 'local', path: '/dst' },
      triggers: [{ type: 'manual' }],
      filters: {},
      options: { conflictStrategy: 'newer-wins', retryCount: 3, retryDelayMs: 5000, versionBackup: false, deleteOrphans: false },
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
  ];

  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/workflows'))
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      if (url.includes('/api/jobs'))
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(manualJobs) });
      if (url.includes('/api/runs'))
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
    }),
  );

  render(<DashboardPage />, { wrapper: Wrapper });

  await screen.findByText('Dashboard');
  expect(screen.queryByText('Nächste geplante Jobs')).not.toBeInTheDocument();
});

it('should show "Keine Schätzung" when job has no completed runs', async () => {
  const scheduledJobs = [
    {
      id: 'j1',
      name: 'New Job',
      description: 'Never ran before',
      type: 'backup',
      source: { type: 'local', path: '/src' },
      destination: { type: 'local', path: '/dst' },
      triggers: [{ type: 'schedule', cron: '0 14 * * *' }],
      filters: {},
      options: { conflictStrategy: 'newer-wins', retryCount: 3, retryDelayMs: 5000, versionBackup: false, deleteOrphans: false },
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
  ];

  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/workflows'))
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      if (url.includes('/api/jobs'))
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(scheduledJobs) });
      if (url.includes('/api/runs'))
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
    }),
  );

  render(<DashboardPage />, { wrapper: Wrapper });

  expect(await screen.findByText('Nächste geplante Jobs')).toBeInTheDocument();
  expect(screen.getByText('Keine Schätzung')).toBeInTheDocument();
});

it('should exclude disabled jobs from next-jobs widget', async () => {
  const scheduledJobs = [
    {
      id: 'j1',
      name: 'Disabled Job',
      description: '',
      type: 'backup',
      source: { type: 'local', path: '/src' },
      destination: { type: 'local', path: '/dst' },
      triggers: [{ type: 'schedule', cron: '0 14 * * *' }],
      filters: {},
      options: { conflictStrategy: 'newer-wins', retryCount: 3, retryDelayMs: 5000, versionBackup: false, deleteOrphans: false },
      enabled: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
  ];

  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/workflows'))
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      if (url.includes('/api/jobs'))
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(scheduledJobs) });
      if (url.includes('/api/runs'))
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
    }),
  );

  render(<DashboardPage />, { wrapper: Wrapper });

  await screen.findByText('Dashboard');
  expect(screen.queryByText('Nächste geplante Jobs')).not.toBeInTheDocument();
});

it('should show at most 3 jobs in the next-jobs widget', async () => {
  const makeJob = (id: string, name: string, cron: string) => ({
    id,
    name,
    description: '',
    type: 'backup',
    source: { type: 'local', path: '/src' },
    destination: { type: 'local', path: '/dst' },
    triggers: [{ type: 'schedule', cron }],
    filters: {},
    options: { conflictStrategy: 'newer-wins', retryCount: 3, retryDelayMs: 5000, versionBackup: false, deleteOrphans: false },
    enabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  const manyJobs = [
    makeJob('j1', 'Job A', '0 10 * * *'),
    makeJob('j2', 'Job B', '0 11 * * *'),
    makeJob('j3', 'Job C', '0 12 * * *'),
    makeJob('j4', 'Job D', '0 13 * * *'),
  ];

  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/workflows'))
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      if (url.includes('/api/jobs'))
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(manyJobs) });
      if (url.includes('/api/runs'))
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
    }),
  );

  render(<DashboardPage />, { wrapper: Wrapper });

  await screen.findByText('Nächste geplante Jobs');
  // Only 3 cards should render, not 4
  const cards = document.querySelectorAll('.sv-next-job-card');
  expect(cards.length).toBe(3);
});
```

- [ ] **Step 2: Run tests — verify they fail**

```bash
npx vitest run packages/app/src/renderer/pages/DashboardPage.spec.tsx
```

Expected: FAIL — widget doesn't exist

- [ ] **Step 3: Implement next-jobs widget in DashboardPage.tsx**

Changes to `packages/app/src/renderer/pages/DashboardPage.tsx`:

1. Add imports:

   ```typescript
   import {
     parseCron,
     describeSchedule,
     getNextCronDate,
     getMedianDuration,
     formatEstimatedDuration,
   } from '../utils/cron-utils.js';
   ```

2. Add a `useMemo` to compute the next 3 scheduled jobs (after the derived stats block):

   ```typescript
   const nextScheduledJobs = useMemo(() => {
     const now = new Date();
     type NextJobEntry = {
       id: string;
       name: string;
       description: string;
       nextRun: Date;
       medianDuration: number | null;
     };

     const entries: NextJobEntry[] = [];

     // Process jobs
     for (const job of jobs) {
       if (!job.enabled) continue;
       const scheduleTrigger = job.triggers.find(
         (tr) => tr.type === TriggerType.Schedule && (tr as { cron?: string }).cron,
       );
       if (!scheduleTrigger) continue;
       const cronStr = (scheduleTrigger as { cron: string }).cron;
       const nextRun = getNextCronDate(cronStr, now);
       if (!nextRun) continue;

       const jobRuns = runs.filter((r) => r.jobId === job.id);
       entries.push({
         id: job.id,
         name: job.name,
         description: job.description,
         nextRun,
         medianDuration: getMedianDuration(jobRuns),
       });
     }

     // Process workflows
     for (const wf of workflows) {
       if (!wf.enabled) continue;
       const scheduleTrigger = wf.triggers.find(
         (tr) => tr.type === TriggerType.Schedule && (tr as { cron?: string }).cron,
       );
       if (!scheduleTrigger) continue;
       const cronStr = (scheduleTrigger as { cron: string }).cron;
       const nextRun = getNextCronDate(cronStr, now);
       if (!nextRun) continue;

       const wfRuns = runs.filter((r) => r.jobId === wf.id);
       entries.push({
         id: wf.id,
         name: wf.name,
         description: wf.description,
         nextRun,
         medianDuration: getMedianDuration(wfRuns),
       });
     }

     // Sort by nextRun ascending, take top 3
     entries.sort((a, b) => a.nextRun.getTime() - b.nextRun.getTime());
     return entries.slice(0, 3);
   }, [jobs, workflows, runs]);
   ```

   **Important:** Also increase the runs fetch limit from 10 to 200 in the `loadData` callback:

   ```typescript
   // Change this line:
   api.fetchRuns({ limit: 10 }),
   // To:
   api.fetchRuns({ limit: 200 }),
   ```

   This ensures enough runs per job are available for accurate median duration calculation (the spec says "last 10 completed runs" per individual job, not globally).

3. Add the widget JSX between Stats Cards and Recent Activity:

   ```tsx
   {
     /* ── Next Scheduled Jobs ──────────────────────────────── */
   }
   {
     nextScheduledJobs.length > 0 && (
       <div className="sv-section-card">
         <div className="sv-section-card__header">
           <h3 className="sv-section-card__title">{t('nextJobs.title')}</h3>
         </div>
         <div className="sv-next-jobs">
           {nextScheduledJobs.map((entry) => {
             const timeStr = new Intl.DateTimeFormat(undefined, {
               hour: '2-digit',
               minute: '2-digit',
             }).format(entry.nextRun);
             const diffMs = entry.nextRun.getTime() - Date.now();
             const diffMin = Math.max(1, Math.round(diffMs / 60000));
             const relativeStr =
               diffMin < 60
                 ? t('nextJobs.in', { time: `${diffMin} Min` })
                 : diffMin < 1440
                   ? t('nextJobs.in', { time: `${Math.round(diffMin / 60)} Std` })
                   : t('nextJobs.in', { time: `${Math.round(diffMin / 1440)} Tage` });

             const durationStr =
               entry.medianDuration !== null
                 ? t('nextJobs.estimatedDuration', {
                     duration: formatEstimatedDuration(entry.medianDuration, t),
                   })
                 : t('nextJobs.noEstimate');

             return (
               <div key={entry.id} className="sv-next-job-card">
                 <span className="sv-next-job-card__name">{entry.name}</span>
                 {entry.description && (
                   <span className="sv-next-job-card__desc">{entry.description}</span>
                 )}
                 <div className="sv-next-job-card__meta">
                   <span className="sv-next-job-card__time">
                     {timeStr} ({relativeStr})
                   </span>
                   <span className="sv-next-job-card__duration">{durationStr}</span>
                 </div>
               </div>
             );
           })}
         </div>
       </div>
     );
   }
   ```

- [ ] **Step 4: Run tests — verify they pass**

```bash
npx vitest run packages/app/src/renderer/pages/DashboardPage.spec.tsx
```

Expected: ALL PASS

- [ ] **Step 5: Run full app test suite**

```bash
npm run test:app
```

Expected: ALL PASS

- [ ] **Step 6: Commit**

```bash
git add packages/app/src/renderer/pages/DashboardPage.tsx packages/app/src/renderer/pages/DashboardPage.spec.tsx
git commit -m "feat(app): add 'Nächste geplante Jobs' widget on Dashboard"
```

---

### Task 8: Final verification

- [ ] **Step 1: Run full test suite**

```bash
npm test
```

Expected: ALL PASS (including existing 1489+ tests)

- [ ] **Step 2: Run typecheck**

```bash
npm run typecheck
```

Expected: No errors

- [ ] **Step 3: Run lint**

```bash
npm run lint
```

Expected: No new errors (existing warnings acceptable)

- [ ] **Step 4: Run format check**

```bash
npm run format:check
```

Expected: No formatting issues (or run `npm run format` to fix)
