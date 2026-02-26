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

### Minimale Coverage-Schwellwerte (erzwungen in CI)

```json
// vitest.config.ts
{
  "coverage": {
    "provider": "v8",
    "thresholds": {
      "branches": 70,
      "functions": 75,
      "lines": 70,
      "statements": 70
    },
    "exclude": [
      "**/*.spec.ts",
      "**/*.spec.tsx",
      "**/index.ts",
      "**/*.d.ts",
      "**/types/**",
      "**/mocks/**"
    ]
  }
}
```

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

## 4. Barrierefreie Windows UI — Metallic Design

### 4.1 Design Tokens

Alle visuellen Werte als CSS-Custom-Properties — **nie hardcoded**:

```css
/* packages/app/src/styles/tokens.css */
:root {
  /* === METALLIC SURFACE === */
  --sv-surface-window: #f0f2f4;
  --sv-surface-base: #f5f6f8;
  --sv-surface-card: #ffffff;
  --sv-surface-card-hover: #fafbfc;
  --sv-surface-sidebar: rgba(240, 242, 244, 0.85);
  --sv-surface-overlay: rgba(255, 255, 255, 0.92);

  /* Metallic Gradients */
  --sv-gradient-card: linear-gradient(160deg, #ffffff 0%, #eef0f2 100%);
  --sv-gradient-header: linear-gradient(180deg, #f8f9fa 0%, #eaecee 100%);
  --sv-gradient-button: linear-gradient(180deg, #ffffff 0%, #e8eaed 100%);
  --sv-gradient-button-active: linear-gradient(180deg, #e0e3e7 0%, #d4d8dc 100%);

  /* === BORDERS === */
  --sv-border-subtle: rgba(0, 0, 0, 0.06);
  --sv-border-default: rgba(0, 0, 0, 0.12);
  --sv-border-strong: rgba(0, 0, 0, 0.22);
  --sv-border-focus: #0078d4;

  /* === TEXT === */
  --sv-text-primary: #1a1c1e; /* Kontrast auf weiß: 16.5:1 ✅ */
  --sv-text-secondary: #4a5568; /* Kontrast auf weiß: 7.4:1 ✅ */
  --sv-text-muted: #718096; /* Kontrast auf weiß: 4.6:1 ✅ */
  --sv-text-disabled: #a0aec0; /* Nur für deaktivierte UI */
  --sv-text-on-accent: #ffffff; /* Auf Accent-Blau: 5.1:1 ✅ */

  /* === ACCENT === */
  --sv-accent: #0078d4;
  --sv-accent-hover: #106ebe;
  --sv-accent-active: #005a9e;
  --sv-accent-subtle: rgba(0, 120, 212, 0.08);
  --sv-accent-subtle-hover: rgba(0, 120, 212, 0.14);

  /* === STATUS === */
  --sv-status-success: #107c10;
  --sv-status-success-bg: rgba(16, 124, 16, 0.08);
  --sv-status-warning: #9d5d00; /* Dunkler für Kontrast ✅ */
  --sv-status-warning-bg: rgba(255, 140, 0, 0.1);
  --sv-status-error: #c50f1f;
  --sv-status-error-bg: rgba(197, 15, 31, 0.08);
  --sv-status-info: #0078d4;
  --sv-status-info-bg: rgba(0, 120, 212, 0.08);

  /* === SHADOWS (Metallic Elevation) === */
  --sv-shadow-xs: 0 1px 2px rgba(0, 0, 0, 0.04);
  --sv-shadow-sm: 0 1px 3px rgba(0, 0, 0, 0.07), 0 2px 6px rgba(0, 0, 0, 0.04);
  --sv-shadow-md: 0 2px 6px rgba(0, 0, 0, 0.08), 0 6px 20px rgba(0, 0, 0, 0.05);
  --sv-shadow-lg: 0 8px 24px rgba(0, 0, 0, 0.1), 0 2px 8px rgba(0, 0, 0, 0.06);
  --sv-shadow-xl: 0 16px 48px rgba(0, 0, 0, 0.14), 0 4px 12px rgba(0, 0, 0, 0.08);

  /* Metal Inset Shadow (vertieft wirkende Elemente) */
  --sv-shadow-inset: inset 0 1px 3px rgba(0, 0, 0, 0.08), inset 0 0 0 1px rgba(0, 0, 0, 0.06);

  /* === RADIUS === */
  --sv-radius-sm: 4px;
  --sv-radius-md: 8px;
  --sv-radius-lg: 12px;
  --sv-radius-xl: 16px;
  --sv-radius-pill: 100px;

  /* === SPACING (4px Grid) === */
  --sv-space-1: 4px;
  --sv-space-2: 8px;
  --sv-space-3: 12px;
  --sv-space-4: 16px;
  --sv-space-5: 20px;
  --sv-space-6: 24px;
  --sv-space-8: 32px;
  --sv-space-10: 40px;
  --sv-space-12: 48px;

  /* === TYPOGRAPHY === */
  --sv-font-family: 'Segoe UI Variable', 'Segoe UI', system-ui, sans-serif;
  --sv-font-size-xs: 12px;
  --sv-font-size-sm: 13px;
  --sv-font-size-md: 14px; /* Base */
  --sv-font-size-lg: 16px;
  --sv-font-size-xl: 20px;
  --sv-font-size-2xl: 24px;
  --sv-font-size-3xl: 32px;
  --sv-line-height-tight: 1.25;
  --sv-line-height-normal: 1.5;
  --sv-line-height-loose: 1.75;

  /* === ANIMATION === */
  --sv-duration-fast: 100ms;
  --sv-duration-normal: 200ms;
  --sv-duration-slow: 350ms;
  --sv-ease-standard: cubic-bezier(0.4, 0, 0.2, 1);
  --sv-ease-decelerate: cubic-bezier(0, 0, 0.2, 1);
}

/* Dark Mode */
@media (prefers-color-scheme: dark) {
  :root {
    --sv-surface-window: #1c1e21;
    --sv-surface-base: #202327;
    --sv-surface-card: #2a2d32;
    --sv-surface-card-hover: #303438;
    --sv-gradient-card: linear-gradient(160deg, #2e3136 0%, #252830 100%);
    --sv-border-subtle: rgba(255, 255, 255, 0.05);
    --sv-border-default: rgba(255, 255, 255, 0.1);
    --sv-border-strong: rgba(255, 255, 255, 0.18);
    --sv-text-primary: #f0f2f4;
    --sv-text-secondary: #b0b8c4;
    --sv-text-muted: #7a8694;
    --sv-shadow-md: 0 2px 6px rgba(0, 0, 0, 0.3), 0 6px 20px rgba(0, 0, 0, 0.2);
  }
}

/* Reduzierte Bewegung */
@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation-duration: 0.01ms !important;
    transition-duration: 0.01ms !important;
  }
}

/* Windows High Contrast */
@media (forced-colors: active) {
  :root {
    --sv-border-default: ButtonBorder;
    --sv-accent: Highlight;
    --sv-text-primary: ButtonText;
    --sv-surface-card: ButtonFace;
  }
}
```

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
□ Coverage ist nicht gesunken (CI zeigt Delta)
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
