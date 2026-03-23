# Job Schedule Overview + Next-Jobs Widget

**Date**: 2026-03-23
**Status**: Approved

## Overview

Two new UI features for SyncVault:

1. **Jobs page**: Grouped "Nach Zeit" view — jobs organized by schedule interval
2. **Dashboard**: "Nachste geplante Jobs" widget — next 3 upcoming jobs with estimated duration

## 1. Jobs Page: Grouped Schedule View

### Activation

New sort button "Nach Zeit" added to the existing sort options (Name / Typ / Status / Letzter Lauf).

### Groups

Jobs are grouped under interval headings based on their schedule trigger's cron expression:

| Group                   | Cron Pattern        | Example               |
| ----------------------- | ------------------- | --------------------- |
| Minutlich               | `*/N * * * *`       | Every 5 minutes       |
| Stundlich               | `0 */N * * *`       | Every 2 hours         |
| Taglich                 | `MM HH * * *`       | Daily at 09:00        |
| Wochentlich             | `MM HH * * DOW`     | Monday at 08:00       |
| Monatlich               | `MM HH DOM * *`     | 1st of month at 00:00 |
| Manuell / Kein Zeitplan | No schedule trigger | Manual-only jobs      |

- Each group shows heading with job count (e.g., "Taglich (3)")
- Empty groups are hidden
- Within each group, jobs are sorted by next scheduled run (earliest first)
- Existing job cards remain unchanged in appearance

### Classification Logic

Use existing `parseCron()` from `cron-utils.ts` to determine interval type. Jobs with multiple schedule triggers are classified by their most frequent (shortest interval) trigger.

## 2. Dashboard: Next Scheduled Jobs Widget

### Position

New section between Stats Cards and Recent Activity, with heading "Nachste geplante Jobs".

### Content

Shows the 3 jobs/workflows with the nearest upcoming execution time. Per entry:

- **Job name** (bold)
- **Description** (single line, truncated with ellipsis)
- **Next run**: Time + relative offset (e.g., "14:30 (in 45 Min)")
- **Estimated duration**: Median of last 10 completed runs, formatted (e.g., "~2 Min 15 Sek"). If no historical data: "Keine Schatzung"

### Edge Cases

- No jobs with schedule triggers: widget is not rendered
- Fewer than 3 scheduled jobs: show only available ones
- Job has no completed runs: show "Keine Schatzung" for duration
- Disabled jobs: excluded from widget

## 3. Technical Changes

### New Dependency

- `cron-parser` in `packages/app` — calculates next cron occurrence from expression string

### New Utilities (cron-utils.ts)

```typescript
// Calculate next occurrence from cron expression
getNextCronDate(cron: string, from?: Date): Date | null

// Calculate median duration from completed runs
getMedianDuration(runs: Run[]): number | null

// Format duration in human-readable form
formatEstimatedDuration(ms: number, t: TFunction): string
```

### API

Existing endpoint `GET /api/jobs/:id/runs` is sufficient. The app fetches runs per job to compute median duration client-side. If performance becomes an issue, a dedicated endpoint can be added later.

### i18n Keys (DE / EN)

```
schedule.minutely = "Minutlich" / "Minutely"
schedule.hourly = "Stundlich" / "Hourly"
schedule.daily = "Taglich" / "Daily"
schedule.weekly = "Wochentlich" / "Weekly"
schedule.monthly = "Monatlich" / "Monthly"
schedule.manual = "Manuell / Kein Zeitplan" / "Manual / No Schedule"
schedule.jobCount = "{{count}} Jobs"
nextJobs.title = "Nachste geplante Jobs" / "Next Scheduled Jobs"
nextJobs.in = "in {{time}}"
nextJobs.estimatedDuration = "~{{duration}}"
nextJobs.noEstimate = "Keine Schatzung" / "No estimate"
```

## 4. Test Plan

### cron-utils tests

- `getNextCronDate()`: all 5 interval types, invalid expressions, edge cases (midnight rollover, month boundaries)
- `getMedianDuration()`: odd count, even count, empty array, runs without finishedAt filtered out
- `formatEstimatedDuration()`: seconds, minutes, hours, mixed

### Jobs page tests

- Grouped view renders correct group headings
- Empty groups are hidden
- Jobs appear in correct groups based on cron expression
- Sort within groups by next run time
- Toggle between grouped and non-grouped view

### Dashboard widget tests

- Renders top 3 upcoming jobs
- Shows duration estimate when runs exist
- Shows "Keine Schatzung" when no runs
- Hidden when no scheduled jobs exist
- Disabled jobs excluded

## 5. Files to Modify

| File                                                     | Change                                                                |
| -------------------------------------------------------- | --------------------------------------------------------------------- |
| `packages/app/package.json`                              | Add `cron-parser` dependency                                          |
| `packages/app/src/renderer/utils/cron-utils.ts`          | Add `getNextCronDate`, `getMedianDuration`, `formatEstimatedDuration` |
| `packages/app/src/renderer/utils/cron-utils.spec.ts`     | Tests for new utilities                                               |
| `packages/app/src/renderer/pages/JobsPage.tsx`           | Add "Nach Zeit" sort mode with grouped rendering                      |
| `packages/app/src/renderer/pages/JobsPage.spec.tsx`      | Tests for grouped view                                                |
| `packages/app/src/renderer/pages/DashboardPage.tsx`      | Add "Nachste geplante Jobs" widget                                    |
| `packages/app/src/renderer/pages/DashboardPage.spec.tsx` | Tests for widget                                                      |
| `packages/app/src/renderer/hooks/useServiceApi.ts`       | Possibly add helper to fetch recent runs per job                      |
| `packages/app/src/renderer/i18n/locales/de.json`         | New German keys                                                       |
| `packages/app/src/renderer/i18n/locales/en.json`         | New English keys                                                      |
| `packages/app/src/renderer/styles/components.css`        | Styles for group headings + widget cards                              |
