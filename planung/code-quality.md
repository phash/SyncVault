# SyncVault — Code Quality Richtlinien

> Diese Richtlinien sind **verbindlich** für das gesamte Projekt.
> Claude Code soll diese Datei kennen und bei jeder Aufgabe befolgen.

---

## 1. Spec Driven Development (SDD)

### Prinzip: Tests zuerst, Code danach

Jede neue Funktion, jedes Modul, jeder Service-Endpunkt beginnt mit dem Schreiben der Specs.
**Kein Produktionscode ohne vorhergehende Spec.**

```
1. Verstehe die Anforderung vollständig
2. Schreibe die Spec (alle Szenarien: happy path, edge cases, error cases)
3. Führe die Tests aus → sie müssen rot sein (Fail Fast)
4. Implementiere die minimal nötige Logik
5. Führe Tests aus → grün
6. Refactor (Clean Code, ohne Tests zu brechen)
7. Coverage prüfen
```

### Spec-Struktur

Jede Spec-Datei folgt diesem Muster:

```typescript
// sync-engine/diff-calculator.spec.ts

describe('DiffCalculator', () => {
  // Setup: Fixtures, Mocks, Vor-Bedingungen
  let calculator: DiffCalculator;

  beforeEach(() => {
    calculator = new DiffCalculator();
  });

  // Gruppiere nach Szenario/Feature
  describe('backup mode', () => {
    it('should mark new files in source as toCopy', () => {
      /* ... */
    });
    it('should mark modified files (newer mtime) as toCopy', () => {
      /* ... */
    });
    it('should skip files only in destination', () => {
      /* ... */
    });
    it('should handle empty source directory', () => {
      /* ... */
    });
  });

  describe('two-way sync mode', () => {
    it('should detect conflicts when both sides changed', () => {
      /* ... */
    });
    it('should resolve conflict using newer-wins strategy', () => {
      /* ... */
    });
  });

  describe('error handling', () => {
    it('should throw InvalidLocationError for non-existent source', () => {
      /* ... */
    });
  });
});
```

### Benennungskonventionen für Tests

```
✅ it('should mark new files in source as toCopy')
✅ it('should throw InvalidPathError when path is empty')
✅ it('should emit progress events during file copy')

❌ it('works correctly')
❌ it('test 1')
❌ it('handles the error case')
```

### Test-Typen

| Typ               | Werkzeug               | Ziel             | Wo                      |
| ----------------- | ---------------------- | ---------------- | ----------------------- |
| Unit Tests        | Vitest                 | ≥ 75% coverage   | `*.spec.ts` neben src   |
| Integration Tests | Vitest + Supertest     | ≥ 70% API-Routes | `*.integration.spec.ts` |
| Component Tests   | @testing-library/react | ≥ 70% coverage   | `*.spec.tsx` neben src  |
| E2E Tests         | Playwright             | Critical Paths   | `e2e/`                  |

---

## 2. Test Coverage

### Minimale Coverage-Schwellwerte

Die Schwellwerte stehen an genau einer Stelle: im `coverage`-Block der
**Root**-`vitest.config.ts`. Im Projekt-Modus liest Vitest nur diesen Block;
die `packages/*/vitest.config.ts` definieren nur das Projekt (Name, Umgebung,
Setup, `include`). Bis Review 2026-11-12 #107 standen die Schwellwerte in den
Paket-Configs und galten nie.

```ts
// vitest.config.ts (Root)
coverage: {
  provider: 'v8',
  include: ['packages/*/src/**/*.{ts,tsx}'],
  exclude: ['**/*.spec.{ts,tsx}', '**/*.test.{ts,tsx}', '**/*.stories.{ts,tsx}',
            'packages/*/src/index.ts', '**/*.d.ts', '**/types/**', '**/mocks/**'],
  // dieselben Böden für die Summe UND für jedes Paket einzeln
  thresholds: {
    ...PACKAGE_FLOORS,                       // { branches: 70, functions: 75, lines: 70, statements: 70 }
    'packages/core/src/**': PACKAGE_FLOORS,
    'packages/service/src/**': PACKAGE_FLOORS,
    'packages/app/src/**': PACKAGE_FLOORS,
  },
}
```

Durchgesetzt von `npm run coverage` (Exit ≠ 0 unter einem Schwellwert) — je
Paket, nicht nur über die Summe: ein kleines Paket kann nicht unter den Boden
sinken, während die großen die Summe halten.
`npm run ci:local` misst Coverage **nicht** (ein zweiter voller Testlauf);
`npm run coverage` gehört vor jeden Release. Stand 2026-11-13 (Zeilen /
Zweige / Funktionen): core 95/85/93, service 89/81/89, app 89/85/84 %.
`repo-tooling.spec.ts` („vitest coverage thresholds (#107)") hält die
Konfiguration an dieser Stelle.

### Was zu testen ist

**Immer testen:**

- Alle öffentlichen Funktionen und Methoden
- Alle Fehlerpfade (Error-Handling)
- Boundary-Werte (leere Arrays, null, 0, sehr große Zahlen)
- Asynchrone Operationen (Promise-Rejection, Timeout)
- Datenbank-Operationen (mit `:memory:` SQLite)

**Nicht zwingend testen:**

- Private Hilfsmethoden (werden durch public API indirekt getestet)
- Triviale Getter/Setter
- Framework-Boilerplate (z.B. Electron Window-Setup)
- Konfigurationsdateien

### Mock-Strategie

```typescript
// ✅ Externe Dependencies immer mocken
import { vi } from 'vitest';
import { createFsFromVolume, Volume } from 'memfs';

// Mock-Filesystem für File-Operations
const vol = Volume.fromJSON({ '/source/file.txt': 'content' });
const fs = createFsFromVolume(vol);
vi.mock('fs/promises', () => fs.promises);

// ✅ Zeit kontrollierbar machen
vi.useFakeTimers();
vi.setSystemTime(new Date('2025-01-15T10:00:00Z'));

// ✅ Datenbank in Memory
const db = new Database(':memory:');

// ❌ Nie echte Netzwerkaufrufe in Unit Tests
// ❌ Nie echte Dateisystem-Operationen in Unit Tests (außer Integration Tests)
```

---

## 3. Clean Code Prinzipien

### 3.1 Namensgebung

```typescript
// ✅ Intention-revealing names
const daysSinceLastRun = calculateDaysSince(run.finishedAt);
const isJobEnabled = job.enabled === 1;
const filesToCopy = syncPlan.toCopy.filter((f) => f.size > 0);

// ❌ Vage, kryptisch, irreführend
const d = calc(r.fa);
const flag = j.e === 1;
const arr = sp.tc.filter((f) => f.s > 0);
```

```typescript
// ✅ Verben für Funktionen, Nomen für Klassen/Variablen
function calculateSyncPlan(source: FileTree, dest: FileTree): SyncPlan {}
function validateJobConfig(config: unknown): JobConfig {}
class JobRepository {}
const syncEngine = new SyncEngine(config);

// ❌ Unklare Verben
function doSync() {}
function process(data: unknown) {}
```

### 3.2 Funktionen

```typescript
// ✅ Eine Aufgabe, ein Abstraktionsniveau
async function copyFile(source: string, destination: string): Promise<CopyResult> {
  await ensureDirectoryExists(path.dirname(destination));
  const bytesWritten = await streamCopy(source, destination);
  await copyFileMetadata(source, destination);
  return { source, destination, bytesWritten };
}

// ✅ Maximal 3 Parameter — danach Options-Objekt
function createJob(name: string, type: JobType, options: JobOptions): Job {}

// ❌ Zu viele Parameter
function createJob(n: string, t: string, s: string, d: string, e: boolean, r: number) {}

// ✅ Frühe Returns statt verschachtelter if-else
function getJobStatus(job: Job): JobStatus {
  if (!job.enabled) return 'disabled';
  if (job.lastRun?.status === 'error') return 'error';
  if (isJobRunning(job.id)) return 'running';
  return 'idle';
}
```

### 3.3 Fehlerbehandlung

```typescript
// ✅ Eigene Fehlerklassen für verschiedene Fehlertypen
export class SyncVaultError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly context?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SyncVaultError';
  }
}

export class InvalidPathError extends SyncVaultError {
  constructor(path: string) {
    super(`Path does not exist: ${path}`, 'INVALID_PATH', { path });
  }
}

export class FtpConnectionError extends SyncVaultError {
  constructor(host: string, cause: Error) {
    super(`FTP connection failed: ${host}`, 'FTP_CONNECTION_ERROR', { host });
    this.cause = cause;
  }
}

// ✅ Fehler immer loggen UND in DB schreiben
try {
  await executor.run(syncPlan);
} catch (error) {
  logger.error('Job execution failed', { jobId, error });
  await runRepository.markAsFailed(runId, error instanceof Error ? error.message : String(error));
  throw error; // re-throw damit Caller informiert wird
}

// ❌ Fehler schlucken
try {
  await doSomething();
} catch (e) {
  // ignoriert
}

// ❌ Nur console.error (kein Persistieren)
try {
  await doSomething();
} catch (e) {
  console.error(e);
}
```

### 3.4 Typsicherheit

```typescript
// ✅ Strict TypeScript — keine any
function processFiles(files: string[]): ProcessResult[] {}

// ✅ Zod für externe/unbekannte Daten (API-Input, DB-JSON, Config)
import { z } from 'zod';

const JobConfigSchema = z.object({
  name: z.string().min(1).max(100),
  type: z.enum(['backup', 'sync-one', 'sync-two']),
  source: LocationSchema,
  destination: LocationSchema,
});

type JobConfig = z.infer<typeof JobConfigSchema>;

// ✅ Type Guards statt Type Assertions
function isFtpLocation(location: Location): location is FtpLocation {
  return location.type === 'ftp';
}

// ❌ Type Assertions vermeiden
const config = data as JobConfig; // gefährlich!

// ✅ Non-null Assertion nur wenn wirklich sicher
const element = document.getElementById('root')!; // ok wenn immer vorhanden
```

### 3.5 Async/Await

```typescript
// ✅ Immer async/await, kein raw Promise-Chaining
async function runJob(jobId: string): Promise<RunResult> {
  const job = await jobRepository.findById(jobId);
  if (!job) throw new JobNotFoundError(jobId);

  const run = await runRepository.create({ jobId, status: 'running' });
  try {
    const result = await syncEngine.execute(job);
    await runRepository.markAsSuccess(run.id, result);
    return result;
  } catch (error) {
    await runRepository.markAsFailed(run.id, error);
    throw error;
  }
}

// ✅ Parallele Operationen mit Promise.all wenn unabhängig
const [source, destination] = await Promise.all([
  fileScanner.scan(job.source),
  fileScanner.scan(job.destination),
]);

// ❌ Sequential awaits für unabhängige Operationen
const source = await fileScanner.scan(job.source); // wartet unnötig
const destination = await fileScanner.scan(job.destination);
```

### 3.6 Module & Importe

```typescript
// ✅ Barrel-Exports pro Package (index.ts)
// packages/core/src/index.ts
export { SyncEngine } from './sync-engine/SyncEngine.js';
export { DiffCalculator } from './sync-engine/DiffCalculator.js';
export type { SyncPlan, SyncResult } from './types.js';

// ✅ Relative Imports innerhalb eines Pakets
import { DiffCalculator } from './DiffCalculator.js';

// ✅ Package-Imports zwischen Paketen
import { SyncEngine } from '@syncvault/core';

// ❌ Tiefe relative Pfade zwischen Paketen
import { SyncEngine } from '../../../core/src/sync-engine/SyncEngine.js';
```

---

## 4. Barrierefreie UI — Dark-First Design System

> **Hinweis — Design-System-Shift nach v0.1.x.**
> Die ursprüngliche Vision dieses Abschnitts war ein "Metallic Fluent
> Windows 11" Light-Mode-First mit Windows-Blau (`#0078D4`). Die
> tatsächliche Implementierung seit den ersten UI-Phasen ist ein
> **Dark-First, n8n-inspiriertes Design** mit violettem Accent
> (`#7c3aed`). Die konkreten Token-Werte werden nicht mehr hier
> dupliziert — sie leben in
> [`packages/app/src/renderer/styles/tokens.css`](../packages/app/src/renderer/styles/tokens.css)
> als Single Source of Truth.
>
> Die Design-Leitlinien (WCAG-Kontraste, Fokus-Ringe, Forced-Colors-
> Support, Reduced-Motion, Status-via-Icon-nicht-nur-Farbe, semantische
> Tokens statt Hardcoding) gelten unverändert — nur die Farbpalette
> und das Licht/Dunkel-Primat haben sich gedreht.

### 4.1 Design Tokens — Regeln (nicht Werte)

Alle visuellen Werte als CSS-Custom-Properties — **nie hardcoded**.
Die Token-Kategorien, die das System kennt:

| Kategorie  | Präfix                           | Zweck                                                                                                  |
| ---------- | -------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Surface    | `--sv-surface-*`                 | Flächen: `window`, `base`, `card`, `sidebar`, `overlay`, `elevated`, `sunken`, `muted`                 |
| Gradient   | `--sv-gradient-*`                | Card / Header / Sidebar / Button / Accent                                                              |
| Border     | `--sv-border-*`                  | `subtle`, `default`, `strong`, `focus`                                                                 |
| Text       | `--sv-text-*`                    | `primary`, `secondary`, `muted`, `disabled`, `on-accent`, `sidebar`, `sidebar-active`, `sidebar-muted` |
| Accent     | `--sv-accent*`                   | Primäre Akzentfarbe (violet `#7c3aed` in v0.2.1)                                                       |
| Status     | `--sv-status-*`                  | `success`, `warning`, `error`, `info` jeweils mit `-bg` und `-border`                                  |
| Shadow     | `--sv-shadow-*`                  | Elevations-System: `xs`, `sm`, `md`, `lg`, `xl`, `inset`                                               |
| Radius     | `--sv-radius-*`                  | `sm` (4px) · `md` (8px) · `lg` (12px) · `xl` (16px) · `pill`                                           |
| Spacing    | `--sv-space-*`                   | 4 px Grid: `1` (4px) bis `12` (48px)                                                                   |
| Typography | `--sv-font-*`                    | `family`, `size-xs`..`3xl`, `line-height-*`                                                            |
| Animation  | `--sv-duration-*`, `--sv-ease-*` | `fast`/`normal`/`slow` + `standard`/`decelerate`                                                       |

**Konventionen:**

- Tokens werden **semantisch** benannt (`--sv-status-error`) und nicht
  nach ihrem Wert (`--sv-red-500`). Das erlaubt Theme-Wechsel ohne
  Komponenten anzufassen.
- **Keine Hex-/RGB-Werte** außerhalb von `tokens.css` — Komponenten
  und Page-CSS konsumieren nur Variablen.
- **`prefers-reduced-motion: reduce`** setzt alle `animation-duration`
  und `transition-duration` auf `0.01ms` → Media-Query in `tokens.css`.
- **`forced-colors: active`** (Windows High Contrast) überschreibt die
  Accent- und Border-Tokens mit System-Farben (`ButtonBorder`,
  `Highlight`, `ButtonText`, `ButtonFace`).
- **Fokus-Ring** ist `outline: 2px solid var(--sv-border-focus)` +
  `outline-offset: 2px`. **Nie `outline: none`** ohne
  `:focus-visible`-Ersatz.

Die konkreten RGB-Werte stehen in der Realität in
`packages/app/src/renderer/styles/tokens.css`. Wenn du einen neuen
Token brauchst: dort hinzufügen, dort dokumentieren, dort den
Kontrast-Wert im Kommentar festhalten.

### 4.2 Komponenten-Richtlinien

#### Button

```tsx
// ✅ Korrekte Button-Implementierung
interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  size?: 'sm' | 'md' | 'lg';
  loading?: boolean;
  icon?: React.ReactNode;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  icon,
  children,
  disabled,
  ...props
}: ButtonProps) {
  return (
    <button
      {...props}
      disabled={disabled || loading}
      aria-busy={loading}
      aria-disabled={disabled || loading}
      className={cn(styles.button, styles[variant], styles[size])}
    >
      {loading && <Spinner aria-hidden="true" />}
      {icon && <span aria-hidden="true">{icon}</span>}
      {children}
    </button>
  );
}
```

```css
/* Metallic Button Styles */
.button {
  font-family: var(--sv-font-family);
  font-size: var(--sv-font-size-md);
  border-radius: var(--sv-radius-sm);
  border: 1px solid var(--sv-border-default);
  cursor: pointer;
  transition:
    background var(--sv-duration-fast),
    box-shadow var(--sv-duration-fast);
  min-height: 32px; /* Mindest-Touch-Target */
  padding: 5px 12px;
}

.button.primary {
  background: var(--sv-accent);
  border-color: transparent;
  color: var(--sv-text-on-accent);
  box-shadow: var(--sv-shadow-sm);
}

.button.secondary {
  background: var(--sv-gradient-button);
  color: var(--sv-text-primary);
  box-shadow: var(--sv-shadow-xs);
}

.button:hover:not(:disabled) {
  box-shadow: var(--sv-shadow-md);
}

/* ✅ IMMER sichtbarer Fokus-Ring */
.button:focus-visible {
  outline: 2px solid var(--sv-border-focus);
  outline-offset: 2px;
}

.button:disabled,
.button[aria-disabled='true'] {
  opacity: 0.5;
  cursor: not-allowed;
}
```

#### Formular-Elemente

```tsx
// ✅ Input immer mit Label und Fehler-Beschreibung
interface FormFieldProps {
  label: string;
  error?: string;
  hint?: string;
  required?: boolean;
  children: React.ReactElement;
}

export function FormField({ label, error, hint, required, children }: FormFieldProps) {
  const id = useId();
  const errorId = error ? `${id}-error` : undefined;
  const hintId = hint ? `${id}-hint` : undefined;

  return (
    <div className={styles.field}>
      <label htmlFor={id} className={styles.label}>
        {label}
        {required && (
          <span aria-hidden="true" className={styles.required}>
            *
          </span>
        )}
        {required && <span className="sr-only"> (Pflichtfeld)</span>}
      </label>

      {hint && (
        <p id={hintId} className={styles.hint}>
          {hint}
        </p>
      )}

      {React.cloneElement(children, {
        id,
        'aria-describedby': [errorId, hintId].filter(Boolean).join(' ') || undefined,
        'aria-invalid': error ? 'true' : undefined,
        'aria-required': required,
      })}

      {error && (
        <p id={errorId} className={styles.error} role="alert">
          <ErrorIcon aria-hidden="true" />
          {error}
        </p>
      )}
    </div>
  );
}
```

#### Status-Anzeige

```tsx
// ✅ Status nie nur durch Farbe kommunizieren
interface StatusBadgeProps {
  status: 'success' | 'error' | 'warning' | 'running' | 'idle';
}

const STATUS_CONFIG = {
  success: { icon: CheckIcon, label: 'Erfolgreich', className: styles.success },
  error: { icon: ErrorIcon, label: 'Fehler', className: styles.error },
  warning: { icon: WarningIcon, label: 'Warnung', className: styles.warning },
  running: { icon: SpinnerIcon, label: 'Läuft', className: styles.running },
  idle: { icon: ClockIcon, label: 'Wartend', className: styles.idle },
} as const;

export function StatusBadge({ status }: StatusBadgeProps) {
  const config = STATUS_CONFIG[status];
  return (
    // aria-label gibt Screen Readern den vollständigen Status
    <span className={cn(styles.badge, config.className)} aria-label={config.label}>
      <config.icon aria-hidden="true" />
      <span>{config.label}</span>
    </span>
  );
}
```

### 4.3 Keyboard Navigation

**Jede Page muss vollständig per Tastatur bedienbar sein:**

```
Tab / Shift+Tab   → Fokus vorwärts/rückwärts
Enter / Space     → Element aktivieren (Button, Checkbox)
Arrow Keys        → Navigation in Listen, Menüs, Tabs
Escape            → Modal/Dropdown schließen
Home / End        → Erster/letzter Eintrag in Liste

App-weite Shortcuts (dokumentiert in Einstellungen):
Ctrl+1..5         → Navigation (Dashboard, Jobs, Logs, ...)
Ctrl+N            → Neuen Job erstellen
Ctrl+R            → Ausgewählten Job starten
Ctrl+,            → Einstellungen
```

```tsx
// ✅ Keyboard-Handler für custom Listen-Navigation
function JobList({ jobs }: { jobs: Job[] }) {
  const [focusedIndex, setFocusedIndex] = useState(0);

  function handleKeyDown(e: React.KeyboardEvent) {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setFocusedIndex((i) => Math.min(i + 1, jobs.length - 1));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setFocusedIndex((i) => Math.max(i - 1, 0));
        break;
      case 'Home':
        e.preventDefault();
        setFocusedIndex(0);
        break;
      case 'End':
        e.preventDefault();
        setFocusedIndex(jobs.length - 1);
        break;
    }
  }

  return (
    <ul role="listbox" aria-label="Jobs" onKeyDown={handleKeyDown}>
      {jobs.map((job, index) => (
        <li
          key={job.id}
          role="option"
          tabIndex={focusedIndex === index ? 0 : -1}
          aria-selected={focusedIndex === index}
        >
          {/* ... */}
        </li>
      ))}
    </ul>
  );
}
```

### 4.4 ARIA Live Regions

```tsx
// ✅ Dynamische Inhalte für Screen Reader ankündigen
export function JobRunProgress({ run }: { run: ActiveRun }) {
  return (
    <>
      {/* Polite: wartet bis User fertig mit aktueller Aufgabe */}
      <div aria-live="polite" aria-atomic="false">
        <p>
          {run.filesCopied} von {run.filesTotal} Dateien kopiert
        </p>
      </div>

      {/* Assertive: unterbricht für wichtige Status-Änderungen */}
      {run.status === 'error' && (
        <div aria-live="assertive" role="alert">
          Fehler: {run.errorMessage}
        </div>
      )}
    </>
  );
}
```

---

## 5. ESLint-Regeln (erzwungen)

```json
// .eslintrc.json
{
  "extends": [
    "eslint:recommended",
    "plugin:@typescript-eslint/recommended-type-checked",
    "plugin:jsx-a11y/recommended",
    "plugin:react-hooks/recommended"
  ],
  "rules": {
    // TypeScript Sicherheit
    "@typescript-eslint/no-explicit-any": "error",
    "@typescript-eslint/no-unsafe-assignment": "error",
    "@typescript-eslint/no-floating-promises": "error",
    "@typescript-eslint/no-unused-vars": ["error", { "argsIgnorePattern": "^_" }],
    "@typescript-eslint/explicit-function-return-type": "warn",

    // Barrierefreiheit (jsx-a11y)
    "jsx-a11y/alt-text": "error",
    "jsx-a11y/anchor-has-content": "error",
    "jsx-a11y/aria-props": "error",
    "jsx-a11y/aria-role": "error",
    "jsx-a11y/click-events-have-key-events": "error",
    "jsx-a11y/focus-trap-has-interactive-children": "error",
    "jsx-a11y/interactive-supports-focus": "error",
    "jsx-a11y/label-has-associated-control": "error",
    "jsx-a11y/no-autofocus": "warn",

    // Code-Qualität
    "no-console": ["warn", { "allow": ["warn", "error"] }],
    "eqeqeq": "error",
    "no-var": "error",
    "prefer-const": "error"
  }
}
```

---

## 6. Commit-Konventionen

```
Conventional Commits (erzwungen via commitlint):

feat(jobs):      neues Feature im Job-Modul
fix(sync):       Bugfix in der Sync-Engine
test(core):      neue/geänderte Tests
refactor(api):   Code-Umbau ohne Funktionsänderung
a11y(ui):        Barrierefreiheits-Verbesserung
style:           Formatierung (kein Logik-Change)
docs:            Dokumentation
ci:              CI/CD Pipeline
chore:           Dependencies, Config

Beispiele:
✅ feat(jobs): add file-watcher trigger support
✅ fix(sync): handle locked files gracefully on Windows
✅ a11y(job-list): add keyboard navigation with arrow keys
✅ test(diff-calculator): add conflict detection edge cases

❌ fix: various bugfixes
❌ update stuff
❌ WIP
```

---

## 7. Checkliste vor jedem PR

```
Code:
□ Alle neuen Funktionen haben Specs
□ Coverage ist nicht gesunken (`npm run coverage`)
□ Keine TypeScript-Fehler (tsc --noEmit)
□ ESLint: keine Fehler
□ Kein console.log (außer debug-Mode hinter Flag)

Barrierefreiheit:
□ Neue UI-Komponenten haben ARIA-Attribute
□ Fokus-Management geprüft (Tab-Reihenfolge sinnvoll)
□ Neue Icons haben aria-hidden="true" oder aria-label
□ Status-Informationen nicht nur durch Farbe

Review:
□ CLAUDE.md aktualisiert bei Architekturänderungen
□ Breaking Changes dokumentiert
□ Performance: keine unnötigen Re-Renders (React DevTools)
```

---

## 8. Für Claude Code — Arbeitsanweisung

Wenn du an diesem Projekt arbeitest, beachte immer:

1. **Spec zuerst.** Bevor du Code schreibst, schreibe die Vitest-Spec.
2. **Coverage prüfen.** Nach jeder Implementierung: `npm run coverage` und berichte.
3. **Tokens nutzen.** Keine Farben, Abstände oder Schatten hardcoden — immer CSS-Variablen.
4. **ARIA mitdenken.** Jede neue React-Komponente sofort mit korrekten ARIA-Attributen.
5. **Fehler persistieren.** Fehler nie nur loggen — immer auch in `runs`-Tabelle schreiben.
6. **TypeScript strict.** Kein `any`, keine `as`-Assertions ohne Kommentar warum.
7. **Fokus-Ring nie entfernen.** `outline: none` ist verboten ohne `focus-visible` Alternative.
