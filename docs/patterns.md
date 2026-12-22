# Patterns worth copying

Reference material — patterns that emerged from PR #73 / Welle A–E
and proved useful enough to become conventions. Copy them when you
land in a similar spot — do NOT reinvent.

## Real-sync integration test pattern

Any new sync-engine path (mode, filter, conflict strategy, adapter)
gets a Playwright test that exercises the whole vertical slice:

```ts
import {
  makeRealSyncDirs,
  cleanupRealSync,
  launchRealApp,
  createJobViaApi,
  clickStartInUi,
  waitForDest,
  writeFileRel,
  collectRelativePaths,
  readRel,
} from '../helpers/real-sync-helper.js';

test('my new behaviour', async () => {
  const dirs = makeRealSyncDirs('sv-my-test');
  try {
    writeFileRel(dirs.sourceDir, 'a.txt', 'content');
    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'my test',
        type: 'backup',
      });
      await clickStartInUi(page, jobId);
      await waitForDest(dirs.destDir, (p) => p.includes('a.txt'));
      expect(readRel(dirs.destDir, 'a.txt')).toBe('content');
    } finally {
      await app.close();
    }
  } finally {
    await cleanupRealSync(dirs);
  }
});
```

~15 lines per new test. Do not bypass the UI (`clickStartInUi`) —
the whole point is that the button click is wired end-to-end.

**Real-sync tests must seed the path allowlist.** Since FILE-POLICY-H1
the default allowlist is `[Documents, Pictures, Music, Videos,
Desktop, Downloads]` under `os.homedir()` — `os.tmpdir()` is NOT in
that set, so a sync job with a tmp source path is rejected at
`resolveSafePath()` and the destination stays empty. The symptom is
a puzzling "expected 5 files, got 0" with no visible error (the
actual `PathNotAllowedError` is only retrievable via
`GET /api/runs?jobId=...`). `createJobViaApi` calls
`setAllowedRootsViaApi` (GET → merge → PUT, so multi-job tests
accumulate) before POSTing the job. Inline tests that don't use
`createJobViaApi` — e.g. `06-real-sync.spec.ts` — must do the same
`PUT /api/settings/allowed-roots` themselves. See the v0.3.0
real-sync infra fix.

## Locale smoke pattern (jsdom, no Electron)

For i18n-heavy changes that don't need a running service, render the
affected page under every locale via React Testing Library and assert
that (a) it mounts without crashing and (b) no i18n key strings leak
into the DOM. See `packages/app/src/renderer/i18n/i18n-smoke.spec.tsx`
— 70 assertions in ~150 ms per full run.

## Performance benchmarks write a JSON report

`packages/app/e2e/tests/05-performance.spec.ts` writes its numbers to
`packages/app/e2e/performance-report.json` which the e2e CI job
uploads as an artifact. Use the same shape (`{coldStart, navigation,
memory}`) for any new perf spec — the Welle D summary report consumes
it by key.

## Bundle-size guard

`scripts/check-bundle-size.mjs` is the template for absolute (not
percentage) budgets. When adding a new chunk via Vite `codeSplitting` groups,
add a budget row at the same time. Budgets grow only with a commit
message justifying the bump.

## i18n startup flow

**German is bundled, the other four locales are lazy.** `i18n/index.ts`
statically imports `locales/de.json` only and registers a tiny i18next
backend plugin whose `read()` resolves `en` / `it` / `fr` / `es` through
a `import('./locales/<lng>.json')` — one chunk per language, ~30 KB gzip
each, fetched the first time that language is selected. Bundling all
five would blow the page-load-critical entry chunk's budget
in `scripts/check-bundle-size.mjs` (each chunk now has its
own budget row there). Two rules follow:

- **Never add a static `import … from './locales/<x>.json'`** for a
  non-default locale — it silently folds that locale back into the entry
  chunk. `i18n-lazy.spec.ts` guards this (`hasResourceBundle` must be
  `false` for all four before a switch).
- **Always `await i18n.changeLanguage(...)`.** i18next loads the
  resources first and only then applies the language and emits
  `languageChanged`, so an awaited call never renders a half-populated
  store; a fire-and-forget call renders the _old_ language until the
  chunk lands. `fallbackLng` is `de` (not `en`) precisely because `de` is
  the only always-in-memory locale — an `en` fallback would pull the
  English chunk in on every cold start.

Startup ordering (START-02): `bootstrap()` in `bootstrap.tsx` mounts React
**immediately** with the bundled German while the splash is still up,
and loads the saved settings in the background (`startup-settings.ts`:
`applyRememberedSettings()`, `loadStartupSettings()`). That reads the
language — from the service DB (`GET /api/settings`), or this user's own
choice when linked to the Windows service — and awaits
`i18n.changeLanguage()`, which re-renders the tree once the locale chunk
is in. Do not serialize the first paint behind that fetch.
`SettingsPage.loadSettings()` and `handleSave()` also await
`i18n.changeLanguage()` to keep the dropdown and the actual i18n state in
sync.

## Shared `StructuredLogger` interface

Any core module that needs to log takes an optional
`logger?: StructuredLogger` parameter and defaults to
`createConsoleLogger('<module-name>')`. Callers in `packages/service`
pass `getFileLogger()` (a real Winston instance, which satisfies the
interface structurally). See CODE-C2 in `phase-3-backlog.md` and
`packages/core/src/logging/structured-logger.ts`.

## Talking to the running service from an external Node script

When you need to POST a job, seed settings, or trigger a run from
outside Electron (one-off migration, debug script, integration
against the installed app), this is the known-good recipe — used
for example by `scripts/job-setup-entwickelte-bilder.mjs`:

1. **Read the auth token from SQLite.** Key `auth_token` in the
   `settings` table, auto-generated on first start via
   `crypto.randomBytes(32).toString('hex')`. Location:
   `%APPDATA%\@syncvault\app\syncvault.db` on Windows. The DB is
   in WAL mode so a read-only `better-sqlite3` open works while
   the app holds the write handle.
2. **Run the script from the REPO ROOT, not `packages/app`.**
   Node's `require.resolve('better-sqlite3')` walks up from
   `process.cwd()`, not from the script's file. From
   `packages/app` it finds the app-local copy (Electron ABI,
   won't load under host Node). From the repo root it finds
   `node_modules/better-sqlite3` (host Node ABI — loadable).
   Subtle, will burn you otherwise.
3. **Include the auth header** on every `/api/*` request:
   `Authorization: Bearer ${token}`. `/health` is the one
   exception; everything else 401s without it.
4. **Seed the allowlist via GET → union → PUT** on
   `/api/settings/allowed-roots` before POSTing a job whose
   paths fall outside the FILE-POLICY-H1 defaults — same
   pattern as the real-sync e2e helper. PUT has replace
   semantics at the API level, so merge locally first.
5. **Trigger types are kebab-case** (`'file-watcher'`,
   `'system-start'`, `'system-shutdown'`), NOT PascalCase
   (`'FileWatcher'` → Zod rejects with `invalid_union
discriminator`). See `TriggerType` in
   `packages/core/src/models/types.ts` for the full list.

## `@syncvault/core` mock in route specs

Any service route-level spec that uses `vi.mock('@syncvault/core')`
must keep the mock in sync with the route's actual imports. When a
new helper is added to the route (e.g. `resolveSafePath`,
`resolveAllowedRootsForSync`, `createConsoleLogger`, a new model
export), the mock factory must export it too. Otherwise the test
crashes at runtime with `undefined is not a function` — there is
NO TypeScript error because the source-level types still line up,
the gap is visible only at import-evaluation. See
the mock at the top of `packages/service/src/routes/photo-routes.spec.ts` for the
pattern. For path helpers that production code uses the RETURN
value of (after audit A-1 canonicalisation), the mock must echo the
input: `mockResolveSafePath.mockImplementation((p: string) => p)` —
not `.mockReturnValue('ok')`, which silently routes copyFile at an
unrelated string.

## Adding or removing a workflow step type

Touches **7** files. Missing any creates silent drift (UI offers a node
the API rejects, or legacy DB rows no longer save). Checklist from
the B4 removal of `compare`/`encrypt`/`version-backup`/`email`, plus
the v0.9 Sicherung addition of `backup`/`retention`:

1. `packages/core/src/workflow/workflow-types.ts` — `WorkflowStepType` union
2. `packages/core/src/models/workflow-schemas.ts` — Zod discriminated union
3. `packages/core/src/workflow/workflow-executor.ts` — `switch` case
4. `packages/service/src/routes/workflow-routes.ts` — `legacyStepTypesIn()`
5. `packages/app/src/renderer/pipeline/types.ts` — `ActionType` union
6. `packages/app/src/renderer/pipeline/node-registry.ts` — `NodeDefinition`
7. `packages/app/src/renderer/pipeline/compiler.ts` — `mapNodeTypeToStepType`
   - any template-emitter code that adds nodes of that type (e.g.
     `pages/simple-job-mapping.ts`)

Plus: all 5 locale JSON files if the node has labels. For REMOVALS,
`GET /api/workflows` annotates responses with `legacyStepTypes[]`
so the Pipeline Editor can render a warning banner for stored
workflows that still carry the removed type — the banner is in
`PipelineEditorPage.tsx`, keyed by `pipeline.legacyStepsWarning`.
The `workflow-executor.ts` default branch emits an error-level
`step:log` for legacy types (loud failure beats silent pass-through).

### The two traps in that list

**Entry 4 was missing, and it cost a user-visible defect.**
`legacyStepTypesIn()` used to keep its own hand-written copy of the
valid step types. That copy went stale the moment the union grew:
`backup` and `retention` were reported as removed types, so every
working Sicherung greeted its owner with "this pipeline contains
removed steps" on the feature's own happy path. It now DERIVES the
set from `VALID_WORKFLOW_STEP_TYPES`, which is itself derived from
`WorkflowStepSchema.options`. Do not re-introduce a second list —
same lesson as `SENSITIVE_KEYS` in CLAUDE.md.

**Entries 1 and 2 are still two hand-maintained lists, and getting
only one of them wrong fails SILENTLY.** `WorkflowStepType` (the TS
union) and the Zod discriminated union are separate declarations.
Add a type to entry 1 only and everything compiles, the executor
branch type-checks, the UI offers the node — and `POST /api/workflows`
answers 400 for every workflow containing it, because Zod never
learned the literal. There is no compile error anywhere to tell you.
Until they are unified, adding a step type means editing both and
proving it with a `WorkflowStepSchema.safeParse` test, not with a
shape assertion.

**Every step config schema is `.strict()`.** An extra key is not
stripped, it is a 400 for the entire workflow. `simple-job-mapping.ts`
put a `type: 'local'` into its `source` step config and made every
workflow the simple builder produced unsavable — for months, because
every unit test asserted on the payload's SHAPE and none ever fed it
to the schema the service validates with. Any code that BUILDS a step
config needs a test that parses its output with `WorkflowStepSchema`.

## Adding a backup artifact kind

`backup` writes exactly one artifact and records it in `backup_artifacts`;
`retention` prunes from that ledger. A new artifact kind (say an encrypted
container) touches: the `kind` CHECK constraint in the V9 migration, the
narrowing in `rowToArtifact`, `extensionFor()` and the writer branch in
`backup.ts`, the `existsOnDisk` guard in the executor's `retention` case,
and a real-sync e2e case. Ship the migration and the writer together — a
`kind` the guard cannot stat is a row that never prunes.
