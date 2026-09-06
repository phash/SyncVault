# SyncVault — Roadmap (historical planning document)

> **⚠️ Historical document — do not edit the task checkboxes.**
>
> All 9 phases (0–8) in this document have been **delivered** as of
> v0.2.0 (tag `ae3103c`, 2026-04-10). The checkboxes below are kept
> in their original `[ ]` state as a historical artefact of what was
> planned at project start; they do not reflect current status.
>
> **For the current state of the project:**
>
> - [`../CHANGELOG.md`](../CHANGELOG.md) — shipped work per version (0.1.0, 0.2.0, 0.2.1)
> - [`../CLAUDE.md`](../CLAUDE.md) — current conventions + hard rules + open items
> - [`arc42.md`](arc42.md) — architecture reference (living document)
> - [`audit-v0.1.9/README.md`](audit-v0.1.9/README.md) — security + performance audit
> - [`audit-v0.1.9/phase-3-backlog.md`](audit-v0.1.9/phase-3-backlog.md) — next-wave work for v0.3.0+
> - [`releases/v0.2.1.md`](releases/v0.2.1.md) — latest release notes
>
> **Post-v0.2.0 work is tracked as audit waves, not roadmap phases:**
>
> - **v0.1.9 audit → v0.2.0** — 7/7 CRITICAL + 8/8 HIGH security findings closed
> - **Phase 3 second wave → acf6cee (PR #73)** — locales (IT/FR/ES), Welle D perf, Welle E real-sync e2e, ENGINE-B1 fix, CSP hardening, shared Pino redact, `.strict()` workflow schemas, Winston logging, 4 ADRs
> - **PR #74** — Linux installer metadata, platform-aware path-policy tests, libsecret system dep
> - **Local CI wave** — GitHub Actions disabled, `scripts/ci/*.sh` is the new gate
> - **v0.2.1 release** — all of the above tagged and shipped 2026-04-11
>
> The original phase plan below is preserved so future maintainers can
> understand the original scope and sequence of work. Do not update
> the checkboxes — they are a time capsule.

---

## Übersicht

```
Phase 0  │ Setup & Infrastruktur          │ ~2 Tage
Phase 1  │ Core Engine (Service)          │ ~5 Tage
Phase 2  │ REST/WS API                    │ ~3 Tage
Phase 3  │ Electron Shell + Tray          │ ~3 Tage
Phase 4  │ React UI — MVP                 │ ~7 Tage
Phase 5  │ Erweiterte Features            │ ~7 Tage
Phase 6  │ Barrierefreiheit & Polish      │ ~4 Tage
Phase 7  │ Installer & Distribution       │ ~3 Tage
Phase 8  │ Pro-Features                   │ offen
```

---

## Phase 0 — Setup & Infrastruktur

**Ziel:** Monorepo steht, CI läuft, alle Developer-Tools konfiguriert.

### Aufgaben

- [ ] **P0.1** Monorepo initialisieren
  - `npm workspaces` mit 3 Packages: `core`, `service`, `app`
  - Root `package.json` mit `dev`, `build`, `test` Scripts
  - `tsconfig.base.json` mit strikten Einstellungen

- [ ] **P0.2** TypeScript-Konfiguration
  - `strict: true`, `noUncheckedIndexedAccess: true`
  - Path-Aliases: `@syncvault/core`, `@syncvault/service`, `@syncvault/app`
  - Separate `tsconfig.build.json` (ohne Tests)

- [ ] **P0.3** Code Quality Tooling
  - ESLint mit `@typescript-eslint`, `eslint-plugin-jsx-a11y`
  - Prettier mit einheitlicher Config
  - Husky + lint-staged (Pre-Commit Hook)
  - Commitlint (Conventional Commits)

- [ ] **P0.4** Test-Infrastruktur
  - Vitest für alle Packages
  - `@testing-library/react` für UI-Tests
  - Coverage-Reporting: Istanbul / c8
  - Coverage-Threshold: `branches: 70, lines: 70, functions: 75`

- [ ] **P0.5** GitHub Actions CI
  - Pipeline: lint → typecheck → test → coverage-check → build
  - Coverage-Badge im README
  - Dependabot für npm + GitHub Actions

- [ ] **P0.6** CLAUDE.md erstellen
  - Alle Befehle dokumentieren
  - Architekturentscheidungen kurz zusammenfassen
  - Konventionen (Fehlerbehandlung, Logging, Datenbankzugriff)

**Akzeptanzkriterien:**

- `npm run dev` startet Service + App gleichzeitig
- `npm test` läuft durch (alle 3 Packages)
- ESLint + Prettier schlagen bei Verstößen fehl
- CI-Pipeline ist grün

---

## Phase 1 — Core Engine

**Ziel:** Sync-Logik ist vollständig implementiert und unit-getestet, unabhängig von UI/Service.

### Package: `@syncvault/core`

- [ ] **P1.1** Datenmodelle & Typen
  - `Job`, `Run`, `Log`, `SyncResult`, `Location`, `Trigger`, `FileFilter`
  - Zod-Schemas für Validierung (wird auch in API genutzt)
  - Unit-Tests: Schema-Validierung mit gültigen und ungültigen Inputs

- [ ] **P1.2** Datenbankschicht
  - SQLite via `better-sqlite3`, alle Tabellen mit Migrationen
  - Repository-Pattern: `JobRepository`, `RunRepository`, `LogRepository`
  - Transaktionen für atomare Operationen
  - Unit-Tests: CRUD für alle Repositories (In-Memory SQLite `:memory:`)

- [ ] **P1.3** Sync Engine — File Scanner
  - Rekursiver Directory-Walker mit Filter-Unterstützung
  - Glob-Pattern Matching via `minimatch`
  - Gibt `FileTree` mit Metadaten zurück (mtime, size, hash optional)
  - Unit-Tests: Scan mit verschiedenen Filtern, leere Ordner, symlinks

- [ ] **P1.4** Sync Engine — Diff Calculator
  - Vergleicht zwei `FileTree`-Objekte
  - Gibt `SyncPlan` zurück: `{ toCopy, toDelete, toSkip, conflicts }`
  - Strategien: Backup / Einweg / Bidirektional
  - Unit-Tests: Alle Diff-Szenarien (neu, geändert, gelöscht, Konflikt)

- [ ] **P1.5** Sync Engine — Executor
  - Führt `SyncPlan` aus: kopieren, löschen, verschieben
  - Progress-Callbacks für Fortschrittsanzeige
  - Undo-Backup vor Überschreiben/Löschen
  - Fehler-Handling: einzelne Datei-Fehler stoppen nicht den Job
  - Unit-Tests: Execution mit Mock-Filesystem (`memfs`)

- [ ] **P1.6** FTP/SFTP Client
  - Wrapper um `basic-ftp` und `ssh2` mit einheitlichem Interface
  - Entspricht `Location`-Interface (austauschbar mit lokalem FS)
  - Unit-Tests: Mock-FTP-Server mit `ftp-srv`

- [ ] **P1.7** Job Scheduler
  - Cron-Scheduling via `node-cron`
  - Laufwerk-Erkennung via `usb-detection`
  - File-Watcher via `chokidar` (Debounce: 30s Standard)
  - Unit-Tests: Trigger-Logik mit gemockter Zeit

**Akzeptanzkriterien:**

- Coverage `@syncvault/core` ≥ 80%
- Alle Unit-Tests in < 10 Sekunden
- `npm run test:core` ist stabil (keine flaky tests)

---

## Phase 2 — Service API

**Ziel:** REST + WebSocket API vollständig dokumentiert, getestet und als Windows Service installierbar.

### Package: `@syncvault/service`

- [ ] **P2.1** Fastify-Server Setup
  - Plugin-Architektur: Routes in eigene Module
  - JSON-Schema-Validierung für alle Routen (aus Zod-Schemas generiert)
  - Auth via Bearer-Token (UUID aus DB)
  - CORS nur für `localhost`

- [ ] **P2.2** Job-Routen

  ```
  GET    /api/jobs              Liste aller Jobs
  POST   /api/jobs              Job erstellen
  GET    /api/jobs/:id          Job Detail
  PUT    /api/jobs/:id          Job aktualisieren
  DELETE /api/jobs/:id          Job löschen
  POST   /api/jobs/:id/run      Job manuell starten
  POST   /api/jobs/:id/cancel   Laufenden Job abbrechen
  ```

- [ ] **P2.3** Run & Log Routen

  ```
  GET  /api/runs                Alle Runs (paginiert)
  GET  /api/runs/:id            Run Detail + Logs
  GET  /api/jobs/:id/runs       Runs für Job
  GET  /api/undo                Undo-Items
  POST /api/undo/:id/restore    Datei wiederherstellen
  ```

- [ ] **P2.4** WebSocket Events

  ```
  server → client:
    job:started     { jobId, runId }
    job:progress    { runId, filesTotal, filesCopied, currentFile, bytesTotal, bytesCopied }
    job:finished    { runId, result }
    job:error       { runId, message }
    service:status  { jobs: JobStatus[] }
  ```

- [ ] **P2.5** Settings-Route

  ```
  GET  /api/settings
  PUT  /api/settings
  POST /api/settings/test-ftp   FTP-Verbindung testen
  ```

- [ ] **P2.6** Windows Service Integration
  - `node-windows` Service-Wrapper
  - Autostart beim Boot
  - Graceful Shutdown (laufende Jobs abwarten max. 60s)
  - Logging via `winston` in `%APPDATA%\SyncVault\logs\`

- [ ] **P2.7** Integration Tests
  - Supertest für alle REST-Endpunkte
  - WebSocket-Events testen
  - Coverage `@syncvault/service` ≥ 70%

**Akzeptanzkriterien:**

- `& "C:\Program Files\SyncVault\syncvault.cmd" service install`
  installiert und startet den Windows Service (aus einer Administrator-
  PowerShell). Der Installer legt `syncvault.cmd` neben `SyncVault.exe` ab;
  ein blosses `syncvault service install` funktioniert erst, wenn das
  Installationsverzeichnis selbst im PATH steht — der Installer fasst den
  System-PATH bewusst nicht an.
- API-Dokumentation via Swagger UI unter `http://localhost:7432/docs`
- Alle API-Tests grün

---

## Phase 3 — Electron Shell

**Ziel:** Electron-App startet, verbindet sich mit Service, Tray-Icon funktioniert.

### Package: `@syncvault/app` — Electron Main

- [ ] **P3.1** Electron Main Process
  - `BrowserWindow` mit Custom Titlebar
  - `contextBridge` / `preload.ts` — sicheres IPC API
  - Kein `nodeIntegration`, CSP-Header gesetzt

- [ ] **P3.2** Service Manager
  - Beim App-Start: Service-Status prüfen
  - Service starten falls nicht aktiv (mit User-Bestätigung)
  - Reconnect-Logik bei Verbindungsunterbrechung

- [ ] **P3.3** Tray Icon
  - Icon: grün (idle), blau animiert (running), rot (error)
  - Context-Menü: Status, Jobs starten, Fenster zeigen/verbergen, Beenden
  - Windows-Toast-Benachrichtigungen nach Job-Abschluss

- [ ] **P3.4** Auto-Updater
  - `electron-updater` mit GitHub Releases
  - Update-Benachrichtigung im UI
  - Silent Download, Neustart-Prompt

- [ ] **P3.5** Deep Links
  - Protokoll `syncvault://` registrieren
  - `syncvault://jobs/new` öffnet Job-Editor

**Akzeptanzkriterien:**

- App startet in < 3 Sekunden
- Tray-Icon reagiert auf Service-Events
- `npm run dist` erzeugt signierbare Installer-EXE

---

## Phase 4 — React UI (MVP)

**Ziel:** Vollständige GUI für alle Core-Features mit Metallic Design und Barrierefreiheit.

### Pages

- [ ] **P4.1** Design System / Component Library
  - Tokens (Farben, Spacing, Shadows) als CSS-Variables
  - Basiskomponenten: Button, Input, Select, Checkbox, Badge, Card, Modal, Toast
  - Alle Komponenten: ARIA-Attribute, Keyboard-navigierbar, Focus-Ring sichtbar
  - Storybook-Setup für Component-Dokumentation

- [ ] **P4.2** Layout & Navigation
  - App-Shell: Sidebar + Content Area
  - Sidebar collapsible (240px ↔ 56px) mit `aria-expanded`
  - Tastaturkürzel: `Ctrl+1..5` für Navigation

- [ ] **P4.3** Dashboard
  - Stats-Karten: Aktive Jobs, letzter Run, Fehler heute
  - Recent Activity Feed (WebSocket-Live-Updates)
  - Quick-Run Buttons

- [ ] **P4.4** Job-Liste
  - Tabelle mit Status, letztem Run, nächstem Trigger
  - Sortieren, Filtern, Suchen
  - Inline-Aktionen: Run, Enable/Disable, Edit, Delete
  - Tastatur: Space = Run, Del = Delete, Enter = Edit

- [ ] **P4.5** Job-Editor (Wizard, 5 Schritte)
  - Step 1: Job-Typ wählen (große Icon-Karten mit Erklärung)
  - Step 2: Quelle/Ziel (Ordner-Picker, FTP-Form)
  - Step 3: Trigger (Schedule-Builder mit visueller Preview)
  - Step 4: Filter & Optionen
  - Step 5: Zusammenfassung + Speichern
  - Validierung pro Schritt, Fehler barrierefrei angezeigt

- [ ] **P4.6** Logs & Verlauf
  - Run-Liste pro Job (paginiert)
  - Log-Detail: Dateiliste mit Status, Fehlerdetails
  - Export als CSV

- [ ] **P4.7** Einstellungen
  - Service-Steuerung (Start/Stop/Restart)
  - Sprache, Theme (Hell/Dunkel/System)
  - Benachrichtigungen
  - Undo-Einstellungen (Aufbewahrung)

**Akzeptanzkriterien:**

- Lighthouse Accessibility Score ≥ 90
- Vollständig per Tastatur bedienbar
- Alle Live-Updates via WebSocket funktionieren
- Coverage React-Komponenten ≥ 70%

---

## Phase 5 — Erweiterte Features

- [ ] **P5.1** Compare View
  - Split-Panel: Quelle links, Ziel rechts
  - Datei-Baum mit Farb-Kodierung
  - Einzel-Dateien de-selektieren vor Sync
  - "Sync ausgewählte" Button

- [ ] **P5.2** Undo / Wiederherstellung
  - UI: Undo-History mit Suchfunktion
  - Einzel-Datei Wiederherstellung
  - Batch-Wiederherstellung nach Run
  - Automatisches Cleanup abgelaufener Items

- [ ] **P5.3** Volume Shadow Copy
  - Shadow Copy Explorer UI
  - "Datei aus Shadow Copy wiederherstellen"
  - VSS-Snapshot für laufenden Job erstellen

- [ ] **P5.4** Photo-Sync Assistent
  - Kamera/Gerät auswählen
  - Vorschau der Ordnerstruktur
  - Duplikat-Erkennung anzeigen

- [ ] **P5.5** E-Mail Benachrichtigungen
  - SMTP-Konfiguration in Einstellungen
  - HTML-E-Mail Template
  - Test-E-Mail Button

- [ ] **P5.6** CLI Vervollständigung
  - Alle CLI-Befehle aus Phase-Konzept implementieren
  - Shell-Completion für PowerShell + bash

---

## Phase 6 — Barrierefreiheit & UI-Polish

- [ ] **P6.1** Accessibility Audit
  - axe-core automatisiert in Vitest integriert
  - Manuelle Tests mit Windows Narrator
  - NVDA Screen Reader Test
  - Alle WCAG 2.1 AA Fehler beheben

- [ ] **P6.2** High Contrast Mode
  - Windows High Contrast Black + White getestet
  - Alle Icons mit SVG (keine Bitmap-Icons)
  - Borders explizit gesetzt (nicht nur via Box-Shadow)

- [ ] **P6.3** Animations & Reduced Motion
  - Page-Transitions mit Framer Motion
  - `prefers-reduced-motion` deaktiviert alle Transitions
  - Ladeanimationen für async Operationen

- [ ] **P6.4** Responsives Layout
  - Mindestbreite: 900px
  - Sidebar auto-collapse unter 1100px
  - Skalierung bis 200% Systemschriftgröße getestet

- [ ] **P6.5** Error States & Empty States
  - Leere Job-Liste → Onboarding-Prompt mit "Ersten Job erstellen"
  - Netzwerkfehler → Retry-Button
  - Service nicht erreichbar → Service-Start Prompt

---

## Phase 7 — Installer & Distribution

- [ ] **P7.1** NSIS Installer
  - Electron Builder Config
  - Installiert nach `%LOCALAPPDATA%\SyncVault`
  - Windows Service wird automatisch registriert
  - Deinstallation entfernt Service + fragt nach Datenlöschung

- [ ] **P7.2** Portable Version
  - Single-EXE ohne Installation
  - Service als lokaler Prozess statt Windows Service

- [ ] **P7.3** Code Signing
  - Signaturen für EXE + NSIS Installer
  - Windows SmartScreen Reputation aufbauen

- [ ] **P7.4** GitHub Release Pipeline
  - Tag `v*` triggert Build aller Artefakte
  - Automatischer Release-Draft mit Changelog
  - SHA256-Checksums in Release Notes

---

## Phase 8 — Pro Features (Post-Launch)

- [ ] SFTP-Support
- [ ] Cloud-Backup (S3, Backblaze B2, OneDrive)
- [ ] Verschlüsseltes Backup (AES-256)
- [ ] Multi-Computer Job-Sync via SyncVault Cloud
- [ ] Backup-Verifikation (Read-Back + Hash-Check)
- [ ] Windows-Explorer Kontextmenü-Integration
- [ ] Mobile Companion App (Job-Status, Benachrichtigungen)

---

## Meilensteine

| Milestone             | Phasen | Beschreibung                              |
| --------------------- | ------ | ----------------------------------------- |
| **Alpha**             | 0–2    | Service + API, kein UI, CLI nutzbar       |
| **Beta**              | 0–4    | Vollständige GUI, alle Core-Features      |
| **Release Candidate** | 0–6    | Barrierefrei, polished, alle Tests grün   |
| **v1.0**              | 0–7    | Installer, signiert, öffentlich verfügbar |
| **v2.0**              | 8      | Pro-Features                              |

---

## Claude Code Workflow-Empfehlung

```bash
# Für jede Phase:
cd syncvault
claude

# Starte jede Session mit:
> Lies CLAUDE.md und gib mir eine Zusammenfassung des aktuellen Standes

# Feature-Entwicklung immer spec-first:
> Schreibe zuerst die Vitest-Specs für P1.4 Diff Calculator,
> dann implementiere die Funktion bis alle Tests grün sind

# Nie vergessen:
> Prüfe die Test-Coverage für @syncvault/core und zeige was unter 70% liegt
```
