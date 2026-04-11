# SyncVault — Produktkonzept

> **Vision:** Eine einfach zu bedienende, performante und sehr stabile
> Backup- und Synchronisations-App — für Menschen, die schon zu viele
> Tools im Alltag haben.
>
> **Aktueller Stand:** v0.2.1 (Tag `v0.2.1`, 2026-04-11). Dieses
> Dokument beschreibt die **Produktsicht**. Für Architektur-Details
> siehe [`arc42.md`](arc42.md), für Releases
> [`../CHANGELOG.md`](../CHANGELOG.md), für Hard Rules
> [`../CLAUDE.md`](../CLAUDE.md).

---

## 1. Produktüberblick

SyncVault ist eine Desktop-App für Datei-Backup und -Synchronisation,
bestehend aus einem Hintergrund-Service und einer Electron/React-GUI.

| Attribut        | Wert                                                                    |
| --------------- | ----------------------------------------------------------------------- |
| Primärplattform | Windows 10 / 11 (x64)                                                   |
| Beta-Plattform  | Linux (AppImage + .deb; VSS no-op, Shell-Extension deaktiviert)         |
| Sprachen        | Deutsch, Englisch, Italienisch, Französisch, Spanisch (769 Keys/Locale) |
| Primärsprache   | TypeScript (Electron 40 + Node 22.12+)                                  |
| UI-Framework    | React 19 + CSS-Custom-Properties (dark-first, n8n-inspired)             |
| Service-Runtime | Fastify 5 auf `localhost:7432` (aktuell in-process, siehe PERF-A1/A2)   |
| Windows-Service | `node-windows` Wrapper                                                  |
| Datenbank       | SQLite (better-sqlite3, WAL-Mode)                                       |
| Validierung     | Zod 4 (diskriminierte Unions an allen Grenzen)                          |
| Lizenzmodell    | Free Personal / Pro (einmalig)                                          |

### 1.1 Produktintent — die drei Ankerworte

In Prioritätsreihenfolge (stehen im Konflikt, Höherpriorisierung gewinnt):

1. **Einfach zu bedienen.** Zielnutzer ist ein Prosumer/IT-Admin, der
   täglich ein Dutzend Tools bedient. SyncVault soll keins davon
   werden. Features müssen in 1–2 Klicks erreichbar sein; Defaults
   müssen sicher sein; die UI darf niemals Cron-Syntax oder
   Config-Datei-Archäologie verlangen. Wenn ein Feature diese Regel
   bricht — das Feature vereinfachen, nicht den Nutzer.
2. **Performant.** Cold Start < 1,5 s, Page Navigation < 100 ms,
   Sync-Throughput festplattenbegrenzt, Installer < 150 MB. Gemessen
   in CI via `scripts/check-bundle-size.mjs` und Playwright
   Performance Spec.
3. **Sehr stabil.** Das ist ein Backup-Tool. Silent Data Loss ist das
   schlimmste mögliche Ergebnis. Silent Misbehaviour (Sync meldet
   Erfolg, hat aber nicht kopiert) ist schlimmer als ein lauter
   Fehler. Jeder Filesystem-pfad wird per Real-Sync-Integrationstest
   gegen die Destination geprüft, nicht nur gegen den HTTP-Status.
   Siehe den **ENGINE-B1-Post-Mortem** in
   [`arc42.md` §11.3](arc42.md#engine-b1--silent-bidirectional-sync-data-loss-fixed-in-v021).

---

## 2. Kernfunktionen

### 2.1 Job-System

Ein **Job** ist die zentrale Einheit. Jeder Job definiert:

- **Quelle und Ziel** — aus 5 Adapter-Typen wählbar:
  Local, FTP, SFTP, AWS S3, OneDrive
- **Modus** — Backup (einseitig Kopie), Einweg-Sync (mirror, mit
  Löschungen), Bidirektional-Sync (merge, mit Konfliktregeln)
- **Trigger** — Cron-Zeitplan, Datei-Watcher (chokidar), Laufwerk
  verbunden (USB/Netz), Systemstart, manuell
- **Filter** — Include/Exclude Glob-Patterns, Min/Max-Dateigröße,
  versteckte Dateien, Workflow-Steps
- **Optionen** — Verschlüsselung (AES-256-GCM), Versionierung,
  Konfliktstrategie (source-wins / dest-wins / newer-wins),
  Fehler-Retry, Backup-Verification per SHA-256

### 2.2 Sync-Modi

```
Backup:        Quelle → Ziel (nur neue/geänderte Dateien, Quelle bleibt unverändert)
Einweg-Sync:   Quelle → Ziel (Spiegel, Löschungen werden übertragen)
Bidirektional: Merge beider Seiten, Konflikte per Regel aufgelöst
               (seit v0.2.1 funktioniert die Reverse-Copy korrekt, siehe ENGINE-B1)
Versioniert:   Ziel/{job-name}/{YYYY-MM-DD_HH-mm}/ (konfigurierbare Aufbewahrung)
```

Die `SyncAction.direction`-Regel ist load-bearing, siehe
[`CLAUDE.md` § Stability hard rules](../CLAUDE.md).

### 2.3 Trigger-System

| Trigger       | Implementierung                                             |
| ------------- | ----------------------------------------------------------- |
| Zeitplan      | `node-cron` — täglich, stündlich, wöchentlich, custom       |
| Datei-Watcher | `chokidar` — Echtzeit, Start nach konfigurierbarer Ruhezeit |
| Laufwerk      | USB/Netzlaufwerk erkannt → Job startet automatisch          |
| Systemstart   | Service startet beim OS-Boot, Job läuft sofort              |
| Manuell       | Per GUI-Klick oder CLI (`syncvault run <job-id>`)           |

Bei Überlappung (Cron feuert während vorherige Run läuft) wird ein
`job:skipped`-Event emittiert statt die zweite Run zu starten.

### 2.4 Compare View

Vor dem Sync: Side-by-Side Vorschau aller Änderungen. Farb-kodiert
(Neu/Geändert/Gelöscht/Unverändert), einzelne Dateien aus der Run
ausschließbar, Diff-Ansicht für Textdateien.

### 2.5 Undo / Papierkorb

Vor Überschreiben/Löschen sichert der Executor die Originaldatei in
`<userData>/undo-trash/<runId>/<relativePath>`. **ENGINE-B2** (früher
offen, seit v0.2.3 `bca814f` geschlossen): Der `SyncEngineService`
reicht jetzt einen `undoDir` an den `SyncExecutor` durch; `backupIfExists`
emittiert ein strukturiertes `undo-backup-created`-Event, das der
Service abfängt und über `UndoRepository.create()` mit 30 Tagen
Default-Retention persistiert. Die Undo-Seite funktioniert damit out
of the box.

### 2.6 Volume Shadow Copy (VSS)

Gesperrte/geöffnete Dateien werden auf Windows über die VSS API
gesichert. Auf Linux ist VSS ein No-Op; der Adapter fällt auf eine
normale Kopie zurück.

### 2.7 Storage-Adapter

| Adapter  | Protokoll             | Auth                           | Bibliothek           |
| -------- | --------------------- | ------------------------------ | -------------------- |
| Local    | Node `fs`             | OS-Rechte                      | node stdlib          |
| SMB      | Node `fs` (gemountet) | OS-Rechte                      | node stdlib          |
| FTP      | FTP/FTPS              | OS-Keyring                     | `basic-ftp`          |
| SFTP     | SSH-Channel           | Keyring + TOFU known_hosts     | `ssh2`               |
| S3       | AWS REST              | Keyring Access Key/Secret      | `@aws-sdk/client-s3` |
| OneDrive | Microsoft Graph       | OAuth2 Refresh Token (Keyring) | Microsoft Graph REST |

Credentials liegen im **OS-Keyring** (DPAPI auf Windows, libsecret
auf Linux, Keychain auf macOS) über `keytar`, **nie in SQLite**.

SFTP-Host-Keys werden **Trust-On-First-Use** verifiziert — Fingerprint
im `SHA256:<base64-nopad>` Format, Änderungen lassen den Job hart
scheitern und landen im Audit-Log.

### 2.8 Photo-Sync

- EXIF-Datum auslesen → automatische Ordnerstruktur `{Ziel}/YYYY/MM/DD/`
- Duplikat-Erkennung per Hash
- Formate: JPEG, PNG, HEIC, RAW (CR2, NEF, ARW)
- Eigene Page in der UI + REST-Route `/api/photo-sync/plan`

### 2.9 Pipeline-Editor (Workflows)

Visueller Node-Editor (xyflow) für komplexere Job-Ketten:

- Inline-Konfiguration pro Node
- Grid-Snap, Auto-Layout (dagre)
- Undo/Redo-Historie
- Trigger-Filter, Kanten-Conditionals, Smart Suggestions
- Steps: `source`, `copy`, `move`, `delete`, `pack`, `compare`,
  `encrypt`, `version-backup`, `destination` (alle schema-validiert
  via `.strict()` Zod Unions — CODE-C4)

### 2.10 Mobile Companion

Progressive Web App unter `http://localhost:7432/companion` —
Monitoring der Runs vom Telefon im gleichen LAN. Lese-mostly;
schreibende Aktionen erfordern Auth-Token.

### 2.11 Peer-Sync (LAN)

Mehrere SyncVault-Instanzen im gleichen Netz entdecken sich
(Local-Discovery) und können Jobs zwischen Geräten synchronisieren.
Ein optionaler **Relay-Server** im gleichen Prozess macht das auch
über NAT-Grenzen möglich. Residual Risk SEC-L09 (ed25519 Peer
Identity) siehe [`audit-v0.1.9/phase-3-backlog.md`](audit-v0.1.9/phase-3-backlog.md).

### 2.12 AI Job Creator

Optionaler Premium-Button öffnet einen Chat mit Anthropic (oder
OpenAI/Mistral/Gemini/Custom), der aus natürlicher Sprache einen Job
erzeugt. API-Key liegt im OS-Keyring, Custom-Provider-URLs werden
durch `assertSafeExternalUrl()` auf SSRF gefiltert (Private IPs,
Cloud-Metadata-Endpoints, Nicht-HTTPS → blockiert).

### 2.13 Benachrichtigungen

- OS-Toast (Windows) oder `libnotify` (Linux)
- E-Mail-Bericht via SMTP (nodemailer), mit `POST /api/settings/test-email`
- Tray-Icon zeigt Status (Idle / Running / Error)

### 2.14 CLI

Für Power-User und Automatisierung, 8 Commands:

```bash
syncvault list                         # Jobs anzeigen
syncvault run <jobId> [--all]          # Job(s) starten
syncvault status                       # Service + aktive Runs
syncvault logs [--jobId] [--limit]     # Neueste Log-Einträge
syncvault service start|stop|status|install|uninstall
syncvault export --output jobs.json    # Job-Backup
syncvault import --file jobs.json
syncvault completion bash|zsh|powershell  # Tab-Completion
```

### 2.15 Shell-Extension (Windows)

Kontextmenü-Eintrag im Windows Explorer — "Jetzt mit SyncVault
sichern". Auf Linux deaktiviert.

---

## 3. Architektur — Kurzreferenz

Details in [`arc42.md`](arc42.md). Grobstruktur:

```
┌──────────────────────────────────────────────────────────┐
│  SyncVault Desktop App (Electron 40)                     │
│                                                          │
│  Renderer (React 19 SPA) — dark n8n-inspired, violet     │
│     │   IPC (contextBridge, allowlisted channels)        │
│  Main Process  — tray, updater, window, BMC button, CSP  │
│                                                          │
└──────────────┬───────────────────────────────────────────┘
               │ fetch/WS → http://localhost:7432
               │           ^^ localhost, NICHT 127.0.0.1
               │              (CSP connect-src strikt)
┌──────────────▼───────────────────────────────────────────┐
│  Embedded Service (Fastify 5, in-process)                │
│                                                          │
│  REST API       WS Server        Rate Limit              │
│  (/api/jobs,    (/ws)            100/min global          │
│   /api/runs,                     + Overrides             │
│   /api/peers,                                            │
│   /api/workflows,                Auth Bearer Token       │
│   /api/photo-sync, …)            (default enabled)       │
│                                                          │
│  Job Scheduler  File Watcher    Drive Monitor            │
│  (node-cron)    (chokidar)      (usb-detection)          │
└──────────────┬───────────────────────────────────────────┘
               │
┌──────────────▼───────────────────────────────────────────┐
│  @syncvault/core                                         │
│                                                          │
│  Sync-Engine:   DiffCalculator → SyncExecutor            │
│  Adapters:      Local | FTP | SFTP | S3 | OneDrive       │
│  Repos:         Job, Run, Log, Undo, Settings,           │
│                 KnownHosts, Workflow, Peer               │
│  Crypto:        AES-256-GCM, per-job key, OS keyring     │
│  VSS:           Windows shadow copy (no-op on Linux)     │
│  PhotoSync:     EXIF reader + organiser                  │
│  Relay:         Peer-Discovery + Relay-WS                │
│  Policy:        FilePathPolicy (5-layer enforcement)     │
│  Logger:        StructuredLogger interface               │
│                                                          │
│  SQLite (WAL, better-sqlite3):                           │
│  jobs | runs | logs | undo_items | settings |            │
│  known_hosts | workflows | peers                         │
└──────────────────────────────────────────────────────────┘
```

---

## 4. Datenmodell (SQLite, WAL)

```sql
-- Kernentitäten
CREATE TABLE jobs (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  description  TEXT,
  type         TEXT NOT NULL CHECK(type IN ('backup','sync-one','sync-two')),
  source       JSON NOT NULL,   -- { type: 'local'|'ftp'|'sftp'|'s3'|'onedrive', path, credentialsRef? }
  destination  JSON NOT NULL,
  triggers     JSON NOT NULL,   -- diskriminierte Zod-Union
  filters      JSON NOT NULL,
  options      JSON NOT NULL,   -- { encryption?, conflictStrategy, verify?, … }
  enabled      INTEGER DEFAULT 1,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE runs (
  id              TEXT PRIMARY KEY,
  job_id          TEXT REFERENCES jobs(id) ON DELETE CASCADE,
  status          TEXT CHECK(status IN ('running','success','warning','error','cancelled','skipped')),
  started_at      INTEGER NOT NULL,
  finished_at     INTEGER,
  files_scanned   INTEGER DEFAULT 0,
  files_copied    INTEGER DEFAULT 0,
  files_deleted   INTEGER DEFAULT 0,
  files_skipped   INTEGER DEFAULT 0,
  bytes_total     INTEGER DEFAULT 0,
  error_message   TEXT
);

CREATE TABLE logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id     TEXT REFERENCES runs(id) ON DELETE CASCADE,
  level      TEXT CHECK(level IN ('debug','info','warn','error')),
  message    TEXT NOT NULL,
  file_path  TEXT,
  timestamp  INTEGER NOT NULL
);

CREATE TABLE undo_items (            -- seit v0.2.3 aktiv befüllt (ENGINE-B2 geschlossen, bca814f)
  id           TEXT PRIMARY KEY,
  run_id       TEXT REFERENCES runs(id),
  original_path TEXT NOT NULL,
  backup_path   TEXT NOT NULL,
  action        TEXT CHECK(action IN ('overwrite','delete')),
  size          INTEGER,
  expires_at    INTEGER NOT NULL
);

CREATE TABLE settings (
  key     TEXT PRIMARY KEY,
  value   TEXT
);

CREATE TABLE known_hosts (           -- SFTP TOFU
  hostname    TEXT NOT NULL,
  port        INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,          -- SHA256:<base64-nopad>
  first_seen  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL,
  approved    INTEGER DEFAULT 0,
  PRIMARY KEY (hostname, port)
);

CREATE TABLE workflows (
  id      TEXT PRIMARY KEY,
  name    TEXT NOT NULL,
  steps   JSON NOT NULL,              -- .strict() Zod union pro Step
  enabled INTEGER DEFAULT 1
);

CREATE TABLE peers (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  address    TEXT NOT NULL,
  last_seen  INTEGER NOT NULL,
  trusted    INTEGER DEFAULT 0
);
```

---

## 5. UI-Konzept

### Design-Sprache

**Dark-first, n8n-inspired**, mit violettem Accent (`#7c3aed`).
Details der Token-Werte in
[`packages/app/src/renderer/styles/tokens.css`](../packages/app/src/renderer/styles/tokens.css)
— **Single Source of Truth**, nicht hier dupliziert.

Die konkreten Design-Regeln (Kontrast, Fokus-Ring, Status-via-Icon,
Spacing-Grid) stehen in [`code-quality.md` §4](code-quality.md).

### Barrierefreiheit (WCAG 2.1 AA)

Alle UI-Elemente müssen WCAG 2.1 AA erfüllen — verifiziert in CI via
`jest-axe`:

| Anforderung         | Umsetzung                                                     |
| ------------------- | ------------------------------------------------------------- |
| Kontrastverhältnis  | Mindestens 4.5:1 für Normal-, 3:1 für Großtext                |
| Tastaturbedienung   | Vollständig per Tab / Arrow Keys / Enter / Escape navigierbar |
| Fokus-Indikator     | Sichtbarer Fokusring (`:focus-visible` + violet)              |
| Screen Reader       | Alle Elemente mit `aria-label`, `role`, `aria-live`           |
| Farbunabhängigkeit  | Status nie nur durch Farbe — immer + Icon + Text              |
| Schriftgröße        | Mindestens 14 px, skalierbar bis 200 %                        |
| Reduzierte Bewegung | `prefers-reduced-motion` → Animationen abgeschaltet           |
| Hoher Kontrast      | Windows `forced-colors: active` voll unterstützt              |

### Screen-Struktur

```
App Window (min 900×600, Sidebar collapsed ab <1100 px)
├── Titelleiste (custom, draggable, Fenstersteuerung rechts, SyncVault-Logo)
├── Navigation Sidebar (240px, collapsible → 56px Icon-Only)
│   ├── Logo + App-Name
│   ├── Dashboard
│   ├── Jobs
│   ├── Pipeline Editor
│   ├── Verlauf / Logs
│   ├── Undo
│   ├── Photo Sync
│   ├── Peers
│   ├── Update
│   ├── Einstellungen
│   └── Service-Status Badge (grün/rot)
└── Content Area (scrollbar)
```

### Keyboard-Shortcuts

```
Ctrl+1..7         → Navigation zwischen Sidebar-Pages
Ctrl+N            → Neuen Job erstellen
Ctrl+R            → Ausgewählten Job starten
Ctrl+,            → Einstellungen
Tab / Shift+Tab   → Fokus vor/zurück
Enter / Space     → Element aktivieren
Arrow Keys        → Listen/Menü-Navigation
Escape            → Modal/Dropdown schließen
Home / End        → Erster/letzter Eintrag in Liste
```

---

## 6. CLI Interface

Siehe §2.14 oben und `scripts/ci/README.md` + `CLAUDE.md § Commands`
für Entwickler-Commands. Die CLI wird in den Service-Prozess
eingebettet und nutzt die gleiche REST-API wie die GUI.

---

## 7. Installer & Distribution

| Artefakt                       | Plattform    | Größe v0.2.1 |
| ------------------------------ | ------------ | ------------ |
| `SyncVault Setup 0.2.1.exe`    | Windows NSIS | ~104 MB      |
| `SyncVault-Portable-0.2.1.exe` | Windows      | ~104 MB      |
| `SyncVault-0.2.1.AppImage`     | Linux (beta) | ~128 MB      |
| `SyncVault_0.2.1_amd64.deb`    | Linux (beta) | ~100 MB      |
| `SHA256SUMS.txt`               | —            | —            |

- **Windows-Installer:** NSIS, per-machine install (Admin-Elevation),
  Start-Menu- + Desktop-Shortcut, Uninstaller.
- **Portable:** Single EXE, keine Installation, läuft aus beliebigem
  Ordner.
- **AppImage:** Self-contained, funktioniert auf jeder halbwegs
  aktuellen glibc-Distro, `chmod +x && ./SyncVault-0.2.1.AppImage`.
- **deb:** Depends auf `libgtk-3-0`, `libnotify4`, `libnss3`,
  `libxss1`, `libxtst6`, `xdg-utils`, `libatspi2.0-0`, `libsecret-1-0`.
- **Auto-Update:** `electron-updater` gegen GitHub Releases,
  `verifyUpdateCodeSignature: true` auf Windows. **`autoDownload:
false`** — der Renderer gatet Downloads hinter einen User-Button.
- **Code-Signing:** optional, aktiv wenn `WIN_CSC_LINK` +
  `WIN_CSC_KEY_PASSWORD` gesetzt sind. Vollständiger Runbook:
  [`audit-v0.1.9/CODE-SIGNING.md`](audit-v0.1.9/CODE-SIGNING.md).
- **Linux ist offiziell Beta.** VSS, Shell-Extension und
  `getAlwaysDeniedPaths()` sind Windows-only. Alles andere arbeitet
  identisch.

---

## 8. Sicherheit

Vollständige Audit-Historie in
[`audit-v0.1.9/README.md`](audit-v0.1.9/README.md). Zusammenfassung
der Hard Rules (auch in [`CLAUDE.md`](../CLAUDE.md) dokumentiert):

| Aspekt                     | Maßnahme                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| AI-API-Keys                | OS-Keyring via `keytar` (DPAPI/libsecret), niemals in SQLite                                |
| FTP/SFTP/S3/OneDrive-Creds | Ebenfalls im OS-Keyring                                                                     |
| Service-Kommunikation      | Nur `localhost:7432`, Bearer-Token-Auth (default an, nicht abschaltbar in Prod)             |
| Electron-Härtung           | `contextIsolation: true`, `nodeIntegration: false`, striktes CSP in Prod                    |
| CSP (production)           | `style-src 'self'; style-src-attr 'unsafe-inline'` — kein `<style>`-Inject                  |
| Dateizugriff               | `FilePathPolicy.resolveSafePath()` an 5 Layern (Schema → Adapter → Engine → Workflow → IPC) |
| Path-Policy-Limits         | Max-Länge 1024, keine UNC, keine Device-Paths, keine Null-Bytes                             |
| SFTP-Host-Keys             | TOFU via `KnownHostsRepository`, Fingerprint im SHA256-Base64-Format                        |
| AI Custom-Provider-URLs    | `assertSafeExternalUrl()` — blockiert Non-HTTPS, Private IPs, Metadata-Endpoints            |
| `shell.openExternal`       | Allowlist `https:`, `http:`, `mailto:`                                                      |
| Workflow-Step-Configs      | `.strict()` Zod — rejected unbekannte Keys                                                  |
| Rate-Limiting              | Global 100/min, AI-Chat 10/min, FTP-Test 5/min, Job-Run 20/min                              |
| Regex-Safety               | `safe-regex2` runtime check (ReDoS-Prevention)                                              |
| Dependency-Scanning        | `npm audit --audit-level=high` in local CI, 0 HIGH+ findings at v0.2.3                      |
| Auto-Update                | Signatur-Verifikation bei jeder Update-Installation                                         |

**Bekannte offene Punkte** (authoritative baseline:
[`audit-v0.2.3/review-findings.md`](audit-v0.2.3/review-findings.md);
historischer Kontext in [`audit-v0.1.9/phase-3-backlog.md`](audit-v0.1.9/phase-3-backlog.md)
und [`arc42.md` §11](arc42.md)):

- ~~**FILE-POLICY-L1**~~ — in v0.2.2 geschlossen (`b751408`)
- ~~**ENGINE-B2**~~ — in v0.2.3 geschlossen (`bca814f`)
- **SEC-M1** — Electron `sandbox: true` Re-Test ausstehend (v0.3.0+)
- **SEC-M3** — Crypto-Migration PBKDF2 → Argon2id (v1.0.0)
- **SEC-L09** — Relay-Peer-Identität via ed25519 (v1.0.0)
- **TEST-GAP-1/2/5/6/7** — Non-Local-Adapter-e2e, Partial-Write,
  Reverse+Encryption, concurrent runs, Unicode/Long-Path corners
- **STABILITY-M1/M2/M5** — Error-Code-Propagation, leere Zwischendirs,
  VSS-Provider ungenutzt

---

## 9. Lokalisierung

- **5 Sprachen:** Deutsch, Englisch, Italienisch, Französisch, Spanisch
- **769 Keys pro Locale**, Drift ist in CI verboten:
  - `i18n-parity.spec.ts` — 49 Tests: jede Key in jeder Locale, keine
    leeren Strings, keine untranslated Placeholders
  - `i18n-smoke.spec.tsx` — 70 Tests: jede Main-Page × jede Locale,
    kein Raw-Key-Leak im DOM
- **react-i18next** + JSON-Sprachdateien in
  `packages/app/src/renderer/i18n/locales/{de,en,it,fr,es}.json`
- **Datums- und Zahlenformatierung** via `Intl` API (locale-aware)
- **Sprachwechsel** in Einstellungen ohne Neustart, persistiert in Settings-DB

---

## 10. Technologie-Entscheidungen

Als ADRs unter [`adr/`](adr/):

| #   | Titel                                   | Status   |
| --- | --------------------------------------- | -------- |
| 001 | `autoDownload: false` für Updates       | accepted |
| 002 | Embedded Service Auth (default enabled) | accepted |
| 003 | FilePathPolicy-Semantik (5 Layer)       | accepted |
| 004 | Keytar statt DPAPI-Direct               | accepted |

**Grundlegende Tech-Stack-Entscheidungen:**

| Entscheidung    | Gewählt                   | Alternativen          | Kurzbegründung                                    |
| --------------- | ------------------------- | --------------------- | ------------------------------------------------- |
| UI-Framework    | Electron 40 + React 19    | Tauri, WinUI 3, WPF   | JS-Skills, Ökosystem, Cross-Platform (Linux beta) |
| Service-Runtime | Node.js 22.12+            | Java, Python, .NET    | Monorepo mit UI, kein Runtime-Overhead            |
| HTTP-Framework  | Fastify 5                 | Express, Koa          | Performant, TS-First, Schema-Validation           |
| Datenbank       | SQLite (better-sqlite3)   | LevelDB, PostgreSQL   | Embedded, kein Server, WAL, transactional         |
| Validierung     | Zod 4                     | io-ts, yup            | Diskriminierte Unions, `.strict()`, TS-first      |
| Tests (unit)    | Vitest 4                  | Jest                  | Native ESM, parallel, schnell                     |
| Tests (e2e)     | Playwright                | Spectron, WebDriverIO | Electron-Driver, echte Desktop-Runs               |
| Secrets-Storage | `keytar` (OS-Keyring)     | electron-store, DB    | DPAPI/libsecret, keine Plaintext im FS            |
| i18n            | react-i18next             | formatjs, lingui      | Kleines Bundle, etabliert                         |
| Installer       | electron-builder 26       | electron-forge        | NSIS, AppImage, deb alle in einer Config          |
| CI              | `scripts/ci/*.sh` (lokal) | GitHub Actions        | GH Actions intentional disabled, siehe CLAUDE.md  |

Ergänzende Entscheidungen, die noch als ADRs formalisiert werden
sollten:

- **Node 22.12 Minimum** (ADR-Kandidat) — wegen stabiler
  `require(esm)`-Unterstützung die der `@syncvault/core`
  Exports-Field braucht, wenn Electron-Main nach CJS kompiliert wird
- **Local-first CI** (ADR-Kandidat) — siehe CLAUDE.md Hard Rule
- **`SyncAction.direction` Field** (ENGINE-B1-Fix, ADR-Kandidat)
- **Electron 40.8.5 Pin** (ADR-Kandidat) — wegen ABI-Rebuild-Kette
  für better-sqlite3, keytar, ssh2 crypto, cpu-features
