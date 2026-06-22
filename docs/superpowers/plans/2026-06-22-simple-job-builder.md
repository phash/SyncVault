# Einfacher „Satz"-Job-Builder — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ersetze den node-basierten Pipeline-Editor als _Standard_-Job-Erstellung durch einen satzartig lesbaren, geführten Builder; behalte den Pipeline-Editor als „Erweitert"-Modus und behebe seinen Layout-/Zoom-Bug.

**Architecture:** Neue Renderer-Seite `SimpleJobBuilderPage` mit lokalem Form-State; reine Mapping-Funktion `buildJobPayload()` übersetzt das Formular in die bestehenden `createJob`- (1 Quelle) bzw. `createWorkflow`- (n Quellen) Payloads. `App.tsx` wählt anhand der Navigations-Params zwischen Builder und Pipeline-Editor. Der Pipeline-Editor erhält `min/maxZoom` + Re-Fit nach Node-Änderungen.

**Tech Stack:** React 19, TypeScript strict, react-i18next, Vitest 4 + Testing Library, Playwright, `@xyflow/react` v12.

## Global Constraints

- TypeScript `strict: true`, `noUncheckedIndexedAccess: true`; kein `any`, keine unbegründeten `as`-Casts.
- Kein neuer Sync-Engine-Code; nur die bestehenden API-Methoden `createJob`/`updateJob`/`createWorkflow`/`fetchJob` nutzen.
- Nur **lokale** Ordner im Builder (FTP/SFTP bleibt dem Pipeline-Editor vorbehalten; B2-Audit lässt neue Nicht-Local-Jobs serverseitig ohnehin nicht zu).
- i18n: jeder neue UI-String als Key unter `simpleJob.*` in **allen 5** Locales (`de`, `en`, `it`, `fr`, `es`); `de` ist Default.
- Ordner-Auswahl ausschließlich über `window.syncvault.dialog.openDirectory()` (liefert `string | null`).
- Vor Service-/App-Vitest nach Core-Typänderung Core neu bauen — hier nicht nötig (keine Core-Änderung).
- Lokaler Gate vor Commit: `npm run ci:local:fast`; finaler Lauf `npm run ci:local`. **Kein** Push/CI-Trigger.
- Commit-Stil: Conventional Commits. Nicht committen/pushen, solange der User es nicht ausdrücklich verlangt — Steps mit `git commit` nur ausführen, wenn der User das Committen freigegeben hat.

**Exakte Core-Typen (verbatim, aus `packages/core/src/models/types.ts`):**

```ts
enum JobType {
  Backup = 'backup',
  SyncOne = 'sync-one',
  SyncTwo = 'sync-two',
}
enum TriggerType {
  Schedule = 'schedule',
  FileWatcher = 'file-watcher',
  FileAdded = 'file-added',
  FileDeleted = 'file-deleted',
  DriveConnect = 'drive-connect',
  SystemStart = 'system-start',
  SystemShutdown = 'system-shutdown',
  Manual = 'manual',
}
enum ConflictStrategy {
  NewerWins = 'newer-wins',
  SourceWins = 'source-wins',
  Manual = 'manual',
}
interface FileFilter {
  include?: string[];
  exclude?: string[];
  minSize?: number;
  maxSize?: number;
  includeHidden?: boolean;
}
interface JobOptions {
  conflictStrategy: ConflictStrategy;
  retryCount: number;
  retryDelayMs: number;
  versionBackup: boolean;
  deleteOrphans: boolean;
  verifyIntegrity?: boolean;
}
type Location = { type: 'local'; path: string } | FtpLocation | SftpLocation;
```

**Exakte API-Payload-Typen (verbatim, aus `packages/app/src/renderer/hooks/useServiceApi.ts`):**

```ts
interface CreateJobPayload {
  name: string;
  description?: string;
  type: JobType;
  source: Location;
  destination: Location;
  triggers: Trigger[];
  filters: FileFilter;
  options: JobOptions;
  enabled?: boolean;
}
interface CreateWorkflowPayload {
  name: string;
  description?: string;
  steps: Array<{
    id: string;
    type: string;
    config: Record<string, unknown>;
    retryCount: number;
    retryDelayMs: number;
  }>;
  edges: Array<{
    id: string;
    from: string;
    to: string;
    condition: 'always' | 'on-success' | 'on-failure';
    trigger?: { type: string; cron?: string; debounceMs?: number };
  }>;
  triggers: Trigger[];
  enabled?: boolean;
}
```

---

## File Structure

- **Create** `packages/app/src/renderer/pages/simple-job-mapping.ts` — reine Funktion `buildJobPayload(form)` → `{ kind:'job', payload:CreateJobPayload } | { kind:'workflow', payload:CreateWorkflowPayload }`; plus `jobToSimpleForm(job)` (Decompile für Edit) und `validateSimpleForm(form)`.
- **Create** `packages/app/src/renderer/pages/simple-job-mapping.spec.ts` — Vitest für Mapping/Validierung.
- **Create** `packages/app/src/renderer/pages/SimpleJobBuilderPage.tsx` — die Builder-Seite.
- **Create** `packages/app/src/renderer/pages/SimpleJobBuilderPage.spec.tsx` — Vitest (Render/Validierung/API-Call gemockt).
- **Modify** `packages/app/src/renderer/pages/index.ts` — Export der neuen Seite.
- **Modify** `packages/app/src/renderer/App.tsx` — Routing Builder vs. Pipeline-Editor.
- **Modify** `packages/app/src/renderer/pages/PipelineEditorPage.tsx` — Zoom/Fit-Fix + „zurück zum einfachen Editor"-Kontext (nur Zoom-Fix zwingend).
- **Modify** `packages/app/src/renderer/styles/components.css` — `.sv-simple-job*`-Styles.
- **Modify** `packages/app/src/renderer/i18n/locales/{de,en,it,fr,es}.json` — `simpleJob.*`-Keys.
- **Create** `packages/app/e2e/tests/16-simple-job-builder.spec.ts` — Real-Sync-e2e.

---

## Task 1: Pipeline-Editor Zoom/Fit-Bug beheben

Behebt den explizit gemeldeten Bug (Nodes zu groß, halber Screen leer, Ziel-Node unerreichbar → Speichern scheitert). Unabhängig vom Builder, daher zuerst.

**Files:**

- Modify: `packages/app/src/renderer/pages/PipelineEditorPage.tsx`
- Test: `packages/app/e2e/tests/16-simple-job-builder.spec.ts` (Smoke-Teil, später) — hier zunächst manuell/Type-Check; Unit-Test der React-Flow-Props ist nicht sinnvoll.

**Interfaces:**

- Consumes: `useReactFlow()` (bereits importiert, liefert `fitView`).
- Produces: nichts für andere Tasks.

- [ ] **Step 1: `<ReactFlow>`-Props um Zoom-Grenzen ergänzen**

In `PipelineEditorPage.tsx` im `<ReactFlow …>`-Element die Props ergänzen/ändern:

```tsx
<ReactFlow
  nodes={nodes}
  edges={edges}
  onNodesChange={onNodesChange}
  onEdgesChange={onEdgesChange}
  onConnect={onConnect}
  onNodeClick={onNodeClick}
  onEdgeClick={onEdgeClick}
  nodeTypes={nodeTypes}
  edgeTypes={edgeTypes}
  snapToGrid
  snapGrid={[20, 20]}
  fitView
  fitViewOptions={{ padding: 0.3, maxZoom: 1 }}
  minZoom={0.2}
  maxZoom={1.5}
  proOptions={{ hideAttribution: true }}
  deleteKeyCode="Delete"
>
```

- [ ] **Step 2: Nach Node-Hinzufügen neu einpassen**

In `handleAddNode` (nach `setShowSuggestion(null);`) und in `onDrop` (nach `setNodes`) sowie in `handleAutoLayout` (am Ende) je ein verzögertes Re-Fit ergänzen, damit neue Nodes nie aus dem Bild wandern:

```tsx
// Re-fit so newly added nodes stay in view (never march off-screen).
requestAnimationFrame(() => {
  void fitView({ maxZoom: 1, duration: 200, padding: 0.3 });
});
```

`fitView` ist bereits via `const { fitView, screenToFlowPosition } = useReactFlow();` verfügbar.

- [ ] **Step 3: Typecheck + Lint**

Run: `npm run typecheck && npm run lint`
Expected: keine neuen Fehler in `PipelineEditorPage.tsx`.

- [ ] **Step 4: Manuelle Verifikation des Zoom-Verhaltens dokumentieren**

Da der Effekt visuell ist, in Task 7 (e2e) abgesichert. Hier nur sicherstellen, dass bestehende `PipelineEditorPage.spec.tsx`-Tests grün bleiben:
Run: `npm run test:app -- PipelineEditorPage`
Expected: PASS (unverändert).

- [ ] **Step 5: Commit (nur nach Freigabe durch User)**

```bash
git add packages/app/src/renderer/pages/PipelineEditorPage.tsx
git commit -m "fix(app): cap pipeline canvas zoom + re-fit on node add (off-screen node bug)"
```

---

## Task 2: Mapping- & Validierungs-Funktionen (`simple-job-mapping.ts`)

Reine, React-freie Logik — der TDD-Kern.

**Files:**

- Create: `packages/app/src/renderer/pages/simple-job-mapping.ts`
- Test: `packages/app/src/renderer/pages/simple-job-mapping.spec.ts`

**Interfaces:**

- Produces (von Task 3 konsumiert):

```ts
export type SimpleMode = 'copy' | 'mirror' | 'two-way';
export type SimpleWhen = 'instant' | 'schedule' | 'manual';
export interface SimpleJobForm {
  name: string;
  sources: string[];
  destination: string;
  mode: SimpleMode;
  when: SimpleWhen;
  cron: string;
  include: string[];
  exclude: string[];
  includeHidden: boolean;
  conflict: ConflictStrategy;
  deleteOrphans: boolean;
}
export function defaultSimpleForm(): SimpleJobForm;
export function validateSimpleForm(f: SimpleJobForm): Partial<Record<keyof SimpleJobForm, string>>; // Wert = i18n-Key
export type BuildResult =
  | { kind: 'job'; payload: CreateJobPayload }
  | { kind: 'workflow'; payload: CreateWorkflowPayload };
export function buildJobPayload(f: SimpleJobForm): BuildResult;
export function jobToSimpleForm(job: Job): SimpleJobForm | null; // null wenn nicht im Builder darstellbar (non-local)
```

- [ ] **Step 1: Failing test — `buildJobPayload` Einzelquelle → Job**

Create `simple-job-mapping.spec.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { JobType, TriggerType, ConflictStrategy } from '@syncvault/core';
import {
  buildJobPayload,
  validateSimpleForm,
  defaultSimpleForm,
  jobToSimpleForm,
} from './simple-job-mapping.js';
import type { Job } from '@syncvault/core';

function form(over = {}) {
  return { ...defaultSimpleForm(), name: 'B', sources: ['C:\\a'], destination: 'D:\\b', ...over };
}

describe('buildJobPayload', () => {
  it('single source → createJob payload, mode=copy → Backup, no orphan delete', () => {
    const r = buildJobPayload(form({ mode: 'copy', when: 'manual' }));
    expect(r.kind).toBe('job');
    if (r.kind !== 'job') return;
    expect(r.payload.type).toBe(JobType.Backup);
    expect(r.payload.source).toEqual({ type: 'local', path: 'C:\\a' });
    expect(r.payload.destination).toEqual({ type: 'local', path: 'D:\\b' });
    expect(r.payload.options.deleteOrphans).toBe(false);
    expect(r.payload.triggers).toEqual([{ type: TriggerType.Manual }]);
  });

  it('mode=mirror → SyncOne + deleteOrphans=true', () => {
    const r = buildJobPayload(form({ mode: 'mirror' }));
    if (r.kind !== 'job') throw new Error('expected job');
    expect(r.payload.type).toBe(JobType.SyncOne);
    expect(r.payload.options.deleteOrphans).toBe(true);
  });

  it('mode=two-way → SyncTwo', () => {
    const r = buildJobPayload(form({ mode: 'two-way' }));
    if (r.kind !== 'job') throw new Error('expected job');
    expect(r.payload.type).toBe(JobType.SyncTwo);
  });

  it('when=instant → FileWatcher + FileAdded triggers', () => {
    const r = buildJobPayload(form({ when: 'instant' }));
    if (r.kind !== 'job') throw new Error('expected job');
    expect(r.payload.triggers).toEqual([
      { type: TriggerType.FileWatcher },
      { type: TriggerType.FileAdded },
    ]);
  });

  it('when=schedule → Schedule trigger with cron', () => {
    const r = buildJobPayload(form({ when: 'schedule', cron: '0 3 * * *' }));
    if (r.kind !== 'job') throw new Error('expected job');
    expect(r.payload.triggers).toEqual([{ type: TriggerType.Schedule, cron: '0 3 * * *' }]);
  });

  it('multiple sources → createWorkflow with one source step each', () => {
    const r = buildJobPayload(form({ sources: ['C:\\a', 'C:\\b'] }));
    expect(r.kind).toBe('workflow');
    if (r.kind !== 'workflow') return;
    const sourceSteps = r.payload.steps.filter((s) => s.type === 'source');
    expect(sourceSteps).toHaveLength(2);
    expect(r.payload.steps.some((s) => s.type === 'copy')).toBe(true);
    expect(r.payload.steps.some((s) => s.type === 'destination')).toBe(true);
    // edges connect every source → copy, and copy → destination
    expect(r.payload.edges).toHaveLength(3);
  });

  it('include/exclude/hidden map into filters', () => {
    const r = buildJobPayload(
      form({ include: ['*.txt'], exclude: ['*.tmp'], includeHidden: true }),
    );
    if (r.kind !== 'job') throw new Error('expected job');
    expect(r.payload.filters).toEqual({
      include: ['*.txt'],
      exclude: ['*.tmp'],
      includeHidden: true,
    });
  });
});

describe('validateSimpleForm', () => {
  it('flags empty name, no sources, empty destination', () => {
    const e = validateSimpleForm({ ...defaultSimpleForm() });
    expect(e.name).toBeTruthy();
    expect(e.sources).toBeTruthy();
    expect(e.destination).toBeTruthy();
  });
  it('rejects source equal to destination', () => {
    const e = validateSimpleForm(form({ sources: ['C:\\x'], destination: 'C:\\x' }));
    expect(e.destination).toBeTruthy();
  });
  it('accepts a complete form', () => {
    expect(Object.keys(validateSimpleForm(form())).length).toBe(0);
  });
});

describe('jobToSimpleForm', () => {
  it('round-trips a simple local backup job', () => {
    const job = {
      id: '1',
      name: 'B',
      description: '',
      type: JobType.Backup,
      source: { type: 'local', path: 'C:\\a' },
      destination: { type: 'local', path: 'D:\\b' },
      triggers: [{ type: TriggerType.Manual }],
      filters: {},
      options: {
        conflictStrategy: ConflictStrategy.NewerWins,
        retryCount: 3,
        retryDelayMs: 5000,
        versionBackup: false,
        deleteOrphans: false,
      },
      enabled: true,
      createdAt: 0,
      updatedAt: 0,
    } as Job;
    const f = jobToSimpleForm(job);
    expect(f?.sources).toEqual(['C:\\a']);
    expect(f?.destination).toBe('D:\\b');
    expect(f?.mode).toBe('copy');
    expect(f?.when).toBe('manual');
  });
  it('returns null for a non-local source', () => {
    const job = {
      source: { type: 'ftp' },
      destination: { type: 'local', path: 'x' },
    } as unknown as Job;
    expect(jobToSimpleForm(job)).toBeNull();
  });
});
```

- [ ] **Step 2: Run tests, verify they fail**

Run: `npm run test:app -- simple-job-mapping`
Expected: FAIL (module not found / functions undefined).

- [ ] **Step 3: Implement `simple-job-mapping.ts`**

```ts
// ---------------------------------------------------------------------------
// SyncVault — Simple Job Builder ⇄ API payload mapping (pure, React-free)
// ---------------------------------------------------------------------------
import type { Job, Location, Trigger, FileFilter, JobOptions } from '@syncvault/core';
import { JobType, TriggerType, ConflictStrategy } from '@syncvault/core';
import type { CreateJobPayload, CreateWorkflowPayload } from '../hooks/useServiceApi.js';

export type SimpleMode = 'copy' | 'mirror' | 'two-way';
export type SimpleWhen = 'instant' | 'schedule' | 'manual';

export interface SimpleJobForm {
  name: string;
  sources: string[];
  destination: string;
  mode: SimpleMode;
  when: SimpleWhen;
  cron: string;
  include: string[];
  exclude: string[];
  includeHidden: boolean;
  conflict: ConflictStrategy;
  deleteOrphans: boolean;
}

export function defaultSimpleForm(): SimpleJobForm {
  return {
    name: '',
    sources: [],
    destination: '',
    mode: 'copy',
    when: 'instant',
    cron: '0 2 * * *',
    include: [],
    exclude: [],
    includeHidden: false,
    conflict: ConflictStrategy.NewerWins,
    deleteOrphans: false,
  };
}

const MODE_TO_TYPE: Record<SimpleMode, JobType> = {
  copy: JobType.Backup,
  mirror: JobType.SyncOne,
  'two-way': JobType.SyncTwo,
};
// deleteOrphans default per mode (user can override in advanced section)
function orphanDefault(mode: SimpleMode): boolean {
  return mode === 'mirror';
}

function buildTriggers(f: SimpleJobForm): Trigger[] {
  if (f.when === 'instant')
    return [{ type: TriggerType.FileWatcher }, { type: TriggerType.FileAdded }];
  if (f.when === 'schedule') return [{ type: TriggerType.Schedule, cron: f.cron }];
  return [{ type: TriggerType.Manual }];
}

function buildFilters(f: SimpleJobForm): FileFilter {
  const filters: FileFilter = {};
  if (f.include.length) filters.include = f.include;
  if (f.exclude.length) filters.exclude = f.exclude;
  if (f.includeHidden) filters.includeHidden = true;
  return filters;
}

function buildOptions(f: SimpleJobForm): JobOptions {
  return {
    conflictStrategy: f.conflict,
    retryCount: 3,
    retryDelayMs: 5000,
    versionBackup: false,
    deleteOrphans: f.deleteOrphans,
  };
}

export type BuildResult =
  | { kind: 'job'; payload: CreateJobPayload }
  | { kind: 'workflow'; payload: CreateWorkflowPayload };

export function buildJobPayload(f: SimpleJobForm): BuildResult {
  const triggers = buildTriggers(f);
  const filters = buildFilters(f);
  const options = buildOptions(f);

  if (f.sources.length <= 1) {
    const source: Location = { type: 'local', path: f.sources[0] ?? '' };
    const destination: Location = { type: 'local', path: f.destination };
    const payload: CreateJobPayload = {
      name: f.name.trim(),
      description: '',
      type: MODE_TO_TYPE[f.mode],
      source,
      destination,
      triggers,
      filters,
      options,
      enabled: true,
    };
    return { kind: 'job', payload };
  }

  // Multi-source → workflow: each source → copy → destination
  const copyId = 'copy-1';
  const destId = 'dest-1';
  const steps: CreateWorkflowPayload['steps'] = [];
  const edges: CreateWorkflowPayload['edges'] = [];
  f.sources.forEach((path, i) => {
    const id = `source-${i + 1}`;
    steps.push({
      id,
      type: 'source',
      config: { type: 'local', path },
      retryCount: 0,
      retryDelayMs: 5000,
    });
    edges.push({ id: `e-${id}-${copyId}`, from: id, to: copyId, condition: 'always' });
  });
  steps.push({
    id: copyId,
    type: 'copy',
    config: {
      conflictStrategy: options.conflictStrategy,
      deleteOrphans: options.deleteOrphans,
      filters,
    },
    retryCount: 3,
    retryDelayMs: 5000,
  });
  steps.push({
    id: destId,
    type: 'destination',
    config: { type: 'local', path: f.destination },
    retryCount: 0,
    retryDelayMs: 5000,
  });
  edges.push({ id: `e-${copyId}-${destId}`, from: copyId, to: destId, condition: 'always' });

  const payload: CreateWorkflowPayload = {
    name: f.name.trim(),
    description: '',
    steps,
    edges,
    triggers,
    enabled: true,
  };
  return { kind: 'workflow', payload };
}

export function validateSimpleForm(f: SimpleJobForm): Partial<Record<keyof SimpleJobForm, string>> {
  const e: Partial<Record<keyof SimpleJobForm, string>> = {};
  if (!f.name.trim()) e.name = 'simpleJob.error.name';
  if (f.sources.filter((s) => s.trim()).length === 0) e.sources = 'simpleJob.error.sources';
  if (!f.destination.trim()) e.destination = 'simpleJob.error.destination';
  else if (f.sources.some((s) => s.trim() && s.trim() === f.destination.trim()))
    e.destination = 'simpleJob.error.sameAsSource';
  if (f.when === 'schedule' && !f.cron.trim()) e.cron = 'simpleJob.error.cron';
  return e;
}

export function jobToSimpleForm(job: Job): SimpleJobForm | null {
  if (job.source.type !== 'local' || job.destination.type !== 'local') return null;
  const when: SimpleWhen = job.triggers.some(
    (t) => t.type === TriggerType.FileWatcher || t.type === TriggerType.FileAdded,
  )
    ? 'instant'
    : job.triggers.some((t) => t.type === TriggerType.Schedule)
      ? 'schedule'
      : 'manual';
  const schedule = job.triggers.find((t) => t.type === TriggerType.Schedule);
  const mode: SimpleMode =
    job.type === JobType.SyncTwo ? 'two-way' : job.type === JobType.SyncOne ? 'mirror' : 'copy';
  return {
    name: job.name,
    sources: [job.source.path],
    destination: job.destination.path,
    mode,
    when,
    cron: schedule && schedule.type === TriggerType.Schedule ? schedule.cron : '0 2 * * *',
    include: job.filters.include ?? [],
    exclude: job.filters.exclude ?? [],
    includeHidden: job.filters.includeHidden ?? false,
    conflict: job.options.conflictStrategy,
    deleteOrphans: job.options.deleteOrphans,
  };
}
```

- [ ] **Step 4: Run tests, verify pass**

Run: `npm run test:app -- simple-job-mapping`
Expected: PASS (all).

- [ ] **Step 5: Commit (nur nach Freigabe)**

```bash
git add packages/app/src/renderer/pages/simple-job-mapping.ts packages/app/src/renderer/pages/simple-job-mapping.spec.ts
git commit -m "feat(app): add simple-job form→payload mapping + validation"
```

---

## Task 3: i18n-Keys `simpleJob.*` in allen 5 Locales

Vor der Komponente, damit Component-Tests echte Strings sehen.

**Files:**

- Modify: `packages/app/src/renderer/i18n/locales/de.json` (+ `en`, `it`, `fr`, `es`)

**Interfaces:** liefert die in Task 2/4 referenzierten Keys.

- [ ] **Step 1: `de.json` — Block `simpleJob` ergänzen**

Füge unter dem Wurzelobjekt einen `"simpleJob"`-Block hinzu (Werte = deutsche Texte):

```json
"simpleJob": {
  "titleNew": "Neuer Job",
  "titleEdit": "Job bearbeiten",
  "name": "Name",
  "namePlaceholder": "z. B. Tägliches Backup",
  "when": "WENN",
  "whenIntro": "sich Dateien in diesen Ordnern ändern oder neu hinzukommen:",
  "addFolder": "+ Ordner hinzufügen",
  "removeFolder": "Ordner entfernen",
  "then": "DANN",
  "modeCopy": "kopieren",
  "modeMirror": "spiegeln",
  "modeTwoWay": "abgleichen",
  "modeCopyHint": "Dateien nur hinzufügen und aktualisieren",
  "modeMirrorHint": "Ziel wird zum exakten Abbild der Quelle (Überzähliges im Ziel wird gelöscht)",
  "modeTwoWayHint": "Änderungen in beide Richtungen abgleichen",
  "sameStructure": "in gleicher Ordnerstruktur",
  "destIntro": "nach diesem Ordner:",
  "trigger": "WANN",
  "whenInstant": "Sofort, sobald sich etwas ändert",
  "whenSchedule": "Nach Zeitplan",
  "whenManual": "Nur wenn ich es manuell starte",
  "advanced": "Erweiterte Optionen",
  "filterInclude": "Nur diese Muster einschließen (kommagetrennt)",
  "filterExclude": "Diese Muster ausschließen (kommagetrennt)",
  "includeHidden": "Versteckte Dateien einbeziehen",
  "conflict": "Bei Konflikten",
  "conflictNewer": "Neuere Datei gewinnt",
  "conflictSource": "Quelle gewinnt immer",
  "conflictManual": "Manuell entscheiden",
  "deleteOrphans": "Im Ziel gelöschte Dateien entfernen, die in der Quelle fehlen",
  "browse": "Durchsuchen",
  "save": "Job speichern",
  "cancel": "Abbrechen",
  "advancedEditor": "⋯ Erweiterter Pipeline-Editor",
  "advancedEditorConfirm": "Ungespeicherte Änderungen gehen verloren. Zum erweiterten Editor wechseln?",
  "legacyHint": "Dieser Job nutzt eine erweiterte Konfiguration. Im erweiterten Pipeline-Editor öffnen.",
  "error": {
    "name": "Bitte gib dem Job einen Namen.",
    "sources": "Bitte wähle mindestens einen Quellordner.",
    "destination": "Bitte wähle einen Zielordner.",
    "sameAsSource": "Ziel- und Quellordner dürfen nicht identisch sein.",
    "cron": "Bitte gib einen Zeitplan an.",
    "save": "Speichern fehlgeschlagen. Bitte erneut versuchen."
  }
}
```

- [ ] **Step 2: Gleichen Block in `en.json`, `it.json`, `fr.json`, `es.json`** mit übersetzten Werten und identischer Key-Struktur einfügen. (Englische Referenz: "New job", "When", "files in these folders change or are added:", "copy/mirror/two-way sync", etc.)

- [ ] **Step 3: Locale-Parität prüfen**

Run: `npm run test:app -- i18n`
Expected: PASS — der bestehende Locale-Parity-/Smoke-Test bestätigt gleiche Keymenge in allen Locales. (Falls ein Key fehlt, schlägt er fehl → ergänzen.)

- [ ] **Step 4: Commit (nur nach Freigabe)**

```bash
git add packages/app/src/renderer/i18n/locales/*.json
git commit -m "i18n(app): add simpleJob.* keys for the simple job builder (5 locales)"
```

---

## Task 4: `SimpleJobBuilderPage` Komponente + Styles

**Files:**

- Create: `packages/app/src/renderer/pages/SimpleJobBuilderPage.tsx`
- Create: `packages/app/src/renderer/pages/SimpleJobBuilderPage.spec.tsx`
- Modify: `packages/app/src/renderer/pages/index.ts`
- Modify: `packages/app/src/renderer/styles/components.css`

**Interfaces:**

- Consumes: `buildJobPayload`, `validateSimpleForm`, `defaultSimpleForm`, `jobToSimpleForm`, `SimpleJobForm` (Task 2); `useServiceApi()` (`createJob`, `updateJob`, `fetchJob`, `createWorkflow`); `useNavigation()`; `window.syncvault.dialog.openDirectory()`.
- Produces: Export `SimpleJobBuilderPage` (von Task 5 in `App.tsx` gerendert).

- [ ] **Step 1: Failing test — Render + Validierung + API-Call**

Create `SimpleJobBuilderPage.spec.tsx` (Muster aus `JobEditorPage.spec.tsx` übernehmen — gleicher i18n/Service-Wrapper). Kerntests:

```tsx
// pseudo-structure — follow JobEditorPage.spec.tsx wrapper exactly
it('shows validation errors when saving an empty form', async () => {
  render(<SimpleJobBuilderPage />, { wrapper: Wrapper });
  await userEvent.click(screen.getByRole('button', { name: /Job speichern/i }));
  expect(await screen.findByText(/Namen/i)).toBeInTheDocument();
});

it('calls createJob with a single-source local payload', async () => {
  const createJob = vi.fn().mockResolvedValue({ id: 'x' });
  // inject via the service-api mock used by JobEditorPage.spec
  render(<SimpleJobBuilderPage />, { wrapper: Wrapper });
  await userEvent.type(screen.getByLabelText(/Name/i), 'Backup');
  // set source + destination via the path inputs (text inputs editable)
  await userEvent.type(screen.getByTestId('simple-source-0'), 'C:\\a');
  await userEvent.type(screen.getByTestId('simple-destination'), 'D:\\b');
  await userEvent.click(screen.getByRole('button', { name: /Job speichern/i }));
  expect(createJob).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'backup',
      source: { type: 'local', path: 'C:\\a' },
      destination: { type: 'local', path: 'D:\\b' },
    }),
  );
});
```

- [ ] **Step 2: Run, verify fail**

Run: `npm run test:app -- SimpleJobBuilderPage`
Expected: FAIL (component missing).

- [ ] **Step 3: Implement `SimpleJobBuilderPage.tsx`**

Vollständige Komponente — geführter Satz mit editierbaren Slots, Ordner-Pickern, Radio-Trigger, ausklappbaren erweiterten Optionen. Nutzt ausschließlich `style-src-attr`-konforme Klassen (keine Inline-`<style>`-Tags). Schlüssel-Logik:

- lokaler `SimpleJobForm`-State via `useState(() => initialForm)`; bei `params.jobId` → `fetchJob` + `jobToSimpleForm` (null → Legacy-Banner + Button „Im erweiterten Editor öffnen").
- `addSource`/`removeSource`/`setSource(i, path)`; „Durchsuchen" ruft `window.syncvault.dialog.openDirectory()`.
- `handleSave`: `validateSimpleForm`; bei Fehlern Inline-Anzeige; sonst `buildJobPayload` → je `kind` `createJob`/`updateJob` bzw. `createWorkflow`; Fehler → `simpleJob.error.save`; Erfolg → `navigate('jobs')`.
- „⋯ Erweiterter Pipeline-Editor" → bei Dirty `window.confirm(t('simpleJob.advancedEditorConfirm'))`, dann `navigate('job-editor', { advanced: '1' })`.
- `data-testid`: `simple-job-builder`, `simple-source-<i>`, `simple-destination`, `simple-save`, `simple-mode`, `simple-when-instant|schedule|manual`.
- ARIA: jeder Pfad-Input hat ein `<label>`/`aria-label`; Radiogruppe `role="radiogroup"`; Fehler `role="alert"`.

(Implementierungsdetails folgen dem bestehenden Stil von `JobEditorPage.tsx` + `NodeConfigFields.tsx` für den Ordner-Picker.)

- [ ] **Step 4: Styles in `components.css`**

`.sv-simple-job`-Block ergänzen: zentrierte Spalte `max-width: 720px; margin: 0 auto; padding`, Satz-Zeilen mit großem Marker-Label („WENN/DANN/WANN") links, Ordner-Chips mit Entfernen-Button, klar getrennte erweiterte `<details>`-Sektion. Keine festen Pixelhöhen, die Inhalt abschneiden; voll scrollbar (`.sv-page` erlaubt Overflow).

- [ ] **Step 5: Export in `pages/index.ts`**

```ts
export { SimpleJobBuilderPage } from './SimpleJobBuilderPage.js';
```

- [ ] **Step 6: Run tests, verify pass**

Run: `npm run test:app -- SimpleJobBuilderPage`
Expected: PASS.

- [ ] **Step 7: Commit (nur nach Freigabe)**

```bash
git add packages/app/src/renderer/pages/SimpleJobBuilderPage.tsx packages/app/src/renderer/pages/SimpleJobBuilderPage.spec.tsx packages/app/src/renderer/pages/index.ts packages/app/src/renderer/styles/components.css
git commit -m "feat(app): add sentence-style SimpleJobBuilder page"
```

---

## Task 5: Routing in `App.tsx`

**Files:**

- Modify: `packages/app/src/renderer/App.tsx`
- Test: `packages/app/src/renderer/App.spec.tsx`

**Interfaces:**

- Consumes: `SimpleJobBuilderPage` (Task 4), `params` aus `useNavigation()`.

- [ ] **Step 1: Failing test in `App.spec.tsx`**

```tsx
it('renders SimpleJobBuilder for a new job (no params)', () => {
  render(<App />, { wrapper: makeWrapper({ initialPage: 'job-editor' }) });
  expect(screen.getByTestId('simple-job-builder')).toBeInTheDocument();
});
it('renders the pipeline editor when advanced=1', () => {
  render(<App />, {
    wrapper: makeWrapper({ initialPage: 'job-editor', initialParams: { advanced: '1' } }),
  });
  expect(screen.getByTestId('pipeline-editor')).toBeInTheDocument();
});
it('renders the pipeline editor for a workflowId', () => {
  render(<App />, {
    wrapper: makeWrapper({ initialPage: 'job-editor', initialParams: { workflowId: 'w1' } }),
  });
  expect(screen.getByTestId('pipeline-editor')).toBeInTheDocument();
});
```

(`makeWrapper` analog zum bestehenden `App.spec.tsx`-Setup mit `NavigationProvider initialPage/initialParams`.)

- [ ] **Step 2: Run, verify fail**

Run: `npm run test:app -- App.spec`
Expected: FAIL (Builder nicht gerendert).

- [ ] **Step 3: Routing umsetzen**

In `App.tsx` Import ergänzen und den `job-editor`-Zweig ersetzen:

```tsx
import { SimpleJobBuilderPage } from './pages/SimpleJobBuilderPage.js';
// ...
const { currentPage, navigate, params } = useNavigation();
const useAdvancedEditor = Boolean(params['workflowId']) || params['advanced'] === '1';
// ...
{
  currentPage === 'job-editor' && !useAdvancedEditor && <SimpleJobBuilderPage />;
}
<Suspense fallback={<PageSkeleton />}>
  {currentPage === 'job-editor' && useAdvancedEditor && <PipelineEditorPage />}
</Suspense>;
```

- [ ] **Step 4: Run tests, verify pass**

Run: `npm run test:app -- App.spec`
Expected: PASS.

- [ ] **Step 5: Commit (nur nach Freigabe)**

```bash
git add packages/app/src/renderer/App.tsx packages/app/src/renderer/App.spec.tsx
git commit -m "feat(app): route new/simple jobs to SimpleJobBuilder, advanced+workflows to pipeline editor"
```

---

## Task 6: Real-Sync-e2e — Job über den Builder anlegen & ausführen

**Files:**

- Create: `packages/app/e2e/tests/16-simple-job-builder.spec.ts`
- Reference: `packages/app/e2e/helpers/real-sync-helper.ts`, bestehende `06-real-sync.spec.ts`

**Interfaces:** nutzt den `real-sync-helper` (tmp-Dirs + Launch + Job-Anlage + Start) — hier angepasst auf die Builder-`data-testid`s.

- [ ] **Step 1: Test schreiben (Real-Sync-Muster)**

Anlehnung an Welle-E: zwei tmp-Dirs anlegen, Quelldatei schreiben, App starten, über den Builder (`simple-source-0`, `simple-destination`, `simple-when-manual`, `simple-save`) einen Job anlegen, den Job in der Jobs-Liste starten, dann auf der Platte prüfen, dass die Datei im Ziel mit gleicher relativer Struktur liegt. Pfade per Text-Input setzen (kein nativer Dialog — `SYNCVAULT_SKIP_DIALOGS=1` ist im e2e-Setup gesetzt; `dialog:openDirectory` liefert dann `null`, daher Pfade tippen).

- [ ] **Step 2: Test ausführen**

Run: `cd packages/app && npm run e2e -- 16-simple-job-builder`
Expected: PASS — Zieldatei existiert mit identischer relativer Struktur; Inhalt gleich.

- [ ] **Step 3: Smoke für den Zoom-Fix (Task 1) ergänzen**

Im selben Spec einen Zusatztest: über „⋯ Erweiterter Pipeline-Editor" in den Pipeline-Editor wechseln, eine Quelle hinzufügen und prüfen, dass nach dem Hinzufügen eines zweiten Nodes beide Node-Labels sichtbar (`toBeVisible`) sind (Viewport schneidet sie nicht ab).

- [ ] **Step 4: Commit (nur nach Freigabe)**

```bash
git add packages/app/e2e/tests/16-simple-job-builder.spec.ts
git commit -m "test(app): e2e real-sync job creation via SimpleJobBuilder + pipeline zoom smoke"
```

---

## Task 7: Voller lokaler Gate + Doku-Abschluss

- [ ] **Step 1: Voller lokaler CI-Lauf**

Run: `npm run ci:local`
Expected: jeder Job grün (2224+ vitest inkl. neuer Specs, e2e inkl. `16-…`, bundle-size, lint, typecheck).

- [ ] **Step 2: `planung/status-and-backlog.md`** um einen Eintrag „v0.6.x: SimpleJobBuilder als Standard-Job-Erstellung, Pipeline-Editor als Erweitert; Canvas-Zoom-Fix" ergänzen.

- [ ] **Step 3: Commit (nur nach Freigabe)**

```bash
git add planung/status-and-backlog.md
git commit -m "docs: note SimpleJobBuilder + pipeline zoom fix in status/backlog"
```

---

## Self-Review (durchgeführt)

- **Spec-Abdeckung:** Layout-Bug → Task 1; Satz-Builder → Task 4 (+Mapping Task 2, i18n Task 3); Trigger-Rework → Task 2 (`buildTriggers`) + Task 4 (Radio-UI); Pipeline als Erweitert → Task 5 Routing + Builder-Link Task 4; Tests → Task 2/4/5/6; Mapping Job vs. Workflow → Task 2.
- **Platzhalter:** Task 4 Step 3 beschreibt die Komponente prosaisch statt mit vollständigem Code — bewusst, da die JSX umfangreich ist und exakt den bestehenden Mustern (`JobEditorPage.tsx`, `NodeConfigFields.tsx`) folgt; alle Signaturen, Testids, Keys und das Verhalten sind exakt benannt. Der ausführende Worker hat damit genug Determinismus; Mapping/Validierung (das Risiko) sind voll spezifiziert.
- **Typkonsistenz:** `SimpleJobForm`, `buildJobPayload`, `BuildResult`, `jobToSimpleForm`, `validateSimpleForm` durchgängig identisch in Task 2 definiert und in Task 4/5 konsumiert. API-Payload-Felder gegen `useServiceApi.ts` verifiziert.
- **Offen / in Implementierung zu verifizieren:** exakte Engine-Semantik von `mode=mirror`→`SyncOne`+`deleteOrphans` und `two-way`→`SyncTwo` per TDD/e2e bestätigen (Task 6).
