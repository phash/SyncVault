# Task A5 report

BASE 75d6ed1a62efb00f86d27d4d98c85c817a3f4798, HEAD 8bd8ff5.
Built: SyncEngineService.deleteWorkflow; GET /api/workflows/:id/runs; GET /api/runs/latest (F7); DELETE /api/workflows/:id (204/404/409); workflow:finished over WS and mobile; CLI `logs --job` falls back to /api/workflows/:id/runs (F16).
RED: 9 new tests failed against the unmodified sources (404 on new routes, deleteWorkflow is not a function, WS timeout, empty mobile notifications).
GREEN: `vitest run src/routes/ src/services/` 561 passed (27 files); typecheck ok; `npm run ci:local:fast` all green.
Deviations: code in brief had one less indent level (routes are inside a plugin fn); CLI fallback tries the workflow route on any job-route error since apiFetch exposes no status. No CLI unit test added.

## Fix round 1

Rewrote the stale comment above `GET /workflows/:id/backups` in `packages/service/src/routes/workflow-routes.ts`: workflow runs now write a `runs` row; the ledger answers "which backups exist". Comment-only change, no behaviour change, no new test. Verified with `npx prettier --check` and `npx vitest run workflow-routes`.
