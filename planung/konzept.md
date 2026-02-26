# SyncVault — Produktkonzept

> **Vision:** Die modernste, barrierefreie Backup- & Synchronisationsanwendung für Windows —
> zuverlässig wie ein Dienst, elegant wie eine App.

---

## 1. Produktüberblick

SyncVault ist eine Windows-native Desktop-Applikation, die Datei-Backups und -Synchronisation
als Hintergrundservice ausführt und über eine barrierefreie, moderne GUI gesteuert wird.
Das Produkt orientiert sich an PureSync, geht aber in Bezug auf UX, Barrierefreiheit und
Architektur deutlich weiter.

| Attribut      | Wert                                      |
| ------------- | ----------------------------------------- |
| Plattform     | Windows 10 / 11 (x64)                     |
| Primärsprache | TypeScript (Electron + Node.js)           |
| UI-Framework  | React 18 + Tailwind CSS (Fluent/Metallic) |
| Service       | Node.js via node-windows                  |
| Datenbank     | SQLite (better-sqlite3)                   |
| Lizenzmodell  | Free Personal / Pro (einmalig)            |

---

## 2. Kernfunktionen

### 2.1 Job-System

Ein **Job** ist die zentrale Einheit. Jeder Job definiert:

- **Quelle** (lokal, Netzlaufwerk, FTP/SFTP)
- **Ziel** (lokal, Netzlaufwerk, FTP/SFTP)
- **Typ** (Backup, Einweg-Sync, Bidirektional-Sync)
- **Trigger** (Zeitplan, Dateiänderung, Laufwerk verbunden, Systemstart)
- **Filter** (Glob-Pattern, Dateigröße, Datum, versteckte Dateien)
- **Optionen** (Versionierung, Konfliktbehandlung, Fehler-Retry)

### 2.2 Sync-Engine

```
Backup:           Quelle → Ziel (nur neue/geänderte Dateien, Quelle bleibt unverändert)
Einweg-Sync:      Quelle → Ziel (Ziel wird gespiegelt, Löschungen werden übertragen)
Bidirektional:    Beide Seiten synchronisiert, Konflikte nach Regel aufgelöst
Versioniert:      Ziel/{job-name}/{YYYY-MM-DD_HH-mm}/ (konfigurierbare Aufbewahrung)
```

### 2.3 Trigger-System

| Trigger       | Beschreibung                                                 |
| ------------- | ------------------------------------------------------------ |
| Zeitplan      | Cron-basiert (täglich, stündlich, wöchentlich, custom)       |
| Datei-Watcher | Echtzeit via chokidar — Start nach konfigurierbarer Ruhezeit |
| Laufwerk      | USB/Netzlaufwerk erkannt → Job startet automatisch           |
| Systemstart   | Service startet beim Windows-Boot, Job läuft sofort          |
| Manuell       | Per GUI-Klick oder CLI (`syncvault run <job-id>`)            |

### 2.4 Compare View

Vor dem eigentlichen Sync: Side-by-Side Vorschau aller Änderungen.

- Farb-kodiert: Neu (grün), Geändert (gelb), Gelöscht (rot), Unverändert (grau)
- Einzelne Dateien aus dem Sync ausschließen
- Diff-Ansicht für Textdateien

### 2.5 Undo / Papierkorb-Integration

- Vor Überschreiben/Löschen: Originaldatei in `.syncvault-trash/{timestamp}/` sichern
- GUI zeigt Undo-Historie pro Job
- Konfigurierbare Aufbewahrungsdauer (Standard: 30 Tage / 5 GB)

### 2.6 Volume Shadow Copy (VSS)

- Gesperrte/geöffnete Dateien sichern via Windows VSS API
- Shadow Copy Explorer: Versionen browsen, einzelne Dateien wiederherstellen
- Voraussetzung: Windows Pro oder höher; Fallback bei fehlenden Rechten

### 2.7 FTP / SFTP Support

- Verbindungsverwaltung mit gespeichertem Credential Store (Windows Credential Manager)
- Passive/aktive FTP-Modi, TLS-Unterstützung
- SFTP via ssh2-Bibliothek

### 2.8 Photo-Sync

- EXIF-Datum auslesen → automatische Ordnerstruktur `{Ziel}/YYYY/MM/DD/`
- Duplikat-Erkennung per Hash (kein erneutes Kopieren)
- Unterstützte Formate: JPEG, PNG, HEIC, RAW (CR2, NEF, ARW)

### 2.9 Benachrichtigungen

- Windows-Systembenachrichtigungen (Toast) nach Abschluss oder Fehler
- Optional: E-Mail-Bericht (SMTP-Konfiguration)
- Tray-Icon zeigt Status: Idle / Running / Error

---

## 3. Architektur

```
┌─────────────────────────────────────────────────────────────────┐
│  SyncVault Desktop App (Electron)                               │
│                                                                 │
│  ┌─────────────────────────────────┐                            │
│  │  React UI (Renderer Process)    │                            │
│  │  - Dashboard, Jobs, Logs,       │                            │
│  │    Settings, Compare View       │                            │
│  │  - Tailwind + Fluent/Metallic   │                            │
│  └────────────┬────────────────────┘                            │
│               │ IPC (contextBridge)                             │
│  ┌────────────▼────────────────────┐                            │
│  │  Electron Main Process          │                            │
│  │  - Tray, Notifications, Window  │                            │
│  │  - Proxy zu Service API         │                            │
│  └────────────┬────────────────────┘                            │
└───────────────│────────────────────────────────────────────────┘
                │ HTTP/WebSocket (localhost:7432)
┌───────────────▼────────────────────────────────────────────────┐
│  SyncVault Service (node-windows / Windows Service)             │
│                                                                 │
│  ┌──────────────┐  ┌──────────────┐  ┌────────────────────┐   │
│  │ REST API     │  │ WS Server    │  │  Job Scheduler     │   │
│  │ (Fastify)    │  │ (ws)         │  │  (node-cron)       │   │
│  └──────────────┘  └──────────────┘  └────────────────────┘   │
│                                                                 │
│  ┌──────────────┐  ┌──────────────┐  ┌────────────────────┐   │
│  │ Sync Engine  │  │ File Watcher │  │  Drive Monitor     │   │
│  │ (core pkg)   │  │ (chokidar)   │  │  (usb-detection)   │   │
│  └──────────────┘  └──────────────┘  └────────────────────┘   │
│                                                                 │
│  ┌─────────────────────────────────────────────────────────┐   │
│  │  SQLite Datenbank (better-sqlite3)                      │   │
│  │  jobs | runs | logs | settings | undo_items            │   │
│  └─────────────────────────────────────────────────────────┘   │
└────────────────────────────────────────────────────────────────┘
```

---

## 4. Datenmodell (SQLite)

```sql
-- Kernentitäten
CREATE TABLE jobs (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  description  TEXT,
  type         TEXT NOT NULL CHECK(type IN ('backup','sync-one','sync-two')),
  source       JSON NOT NULL,     -- { type, path, credentials? }
  destination  JSON NOT NULL,
  triggers     JSON NOT NULL,     -- Array von Trigger-Objekten
  filters      JSON NOT NULL,
  options      JSON NOT NULL,
  enabled      INTEGER DEFAULT 1,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE runs (
  id              TEXT PRIMARY KEY,
  job_id          TEXT REFERENCES jobs(id) ON DELETE CASCADE,
  status          TEXT CHECK(status IN ('running','success','warning','error','cancelled')),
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

CREATE TABLE undo_items (
  id           TEXT PRIMARY KEY,
  run_id       TEXT REFERENCES runs(id),
  original_path TEXT NOT NULL,
  backup_path   TEXT NOT NULL,
  action        TEXT CHECK(action IN ('overwrite','delete')),
  size          INTEGER,
  expires_at    INTEGER NOT NULL
);
```

---

## 5. UI-Konzept: Metallic Fluent Design

### Design-Sprache

Inspiriert von Windows 11 Fluent Design, aber mit einem **Metallic Premium Look**:

- **Farben:** Kühles Grau-Metall (`#C8CDD4`, `#9BA3AE`) als Basis, Akzentfarbe Blau (`#0078D4`)
- **Oberflächen:** Leichter Tiefeneffekt durch Box-Shadows und subtile Gradienten (hell → leicht dunkler)
- **Glas-Elemente:** Sidebar und Header mit `backdrop-filter: blur(20px)` + halbtransparentes Weiß
- **Typografie:** `Segoe UI Variable` (Windows 11 System Font) — sehr gut lesbar, nativ vertraut
- **Icons:** Fluent System Icons (Microsoft Open Source)
- **Ecken:** `border-radius: 8px` (Karten), `4px` (Buttons), `12px` (Modals)
- **Elevation:** 3 Ebenen — Base / Card / Overlay — je mit eigenem Shadow-Token

### Barrierefreiheit (WCAG 2.1 AA)

Alle UI-Elemente müssen WCAG 2.1 AA erfüllen:

| Anforderung         | Umsetzung                                                     |
| ------------------- | ------------------------------------------------------------- |
| Kontrastverhältnis  | Mindestens 4.5:1 für Normal-, 3:1 für Großtext                |
| Tastaturbedienung   | Vollständig per Tab / Arrow Keys / Enter / Escape navigierbar |
| Fokus-Indikator     | Sichtbarer blauer Fokusring (`outline: 2px solid #0078D4`)    |
| Screen Reader       | Alle Elemente mit `aria-label`, `role`, `aria-live` Regionen  |
| Farbunabhängigkeit  | Status nie nur durch Farbe — immer + Icon + Text              |
| Schriftgröße        | Mindest-Schriftgröße 14px, skalierbar bis 200%                |
| Reduzierte Bewegung | `prefers-reduced-motion` → Animationen abgeschaltet           |
| Hoher Kontrast      | Windows High Contrast Mode unterstützt                        |

### Screen-Struktur

```
App Window (min 900×600)
├── Titelleiste (custom, draggable, Fenstersteuerung rechts)
├── Navigation Sidebar (240px, collapsible → 56px Icon-Only)
│   ├── Logo + App-Name
│   ├── Dashboard
│   ├── Jobs
│   ├── Verlauf / Logs
│   ├── Einstellungen
│   └── Service-Status Badge (grün/rot)
└── Content Area
    ├── Page Header (Titel + primäre Aktion)
    └── Page Content (scrollbar)
```

### Farbpalette (CSS Tokens)

```css
:root {
  /* Metallic Base */
  --sv-surface-base: #f3f4f6;
  --sv-surface-card: #ffffff;
  --sv-surface-overlay: rgba(255, 255, 255, 0.85);
  --sv-border: rgba(0, 0, 0, 0.08);
  --sv-border-strong: rgba(0, 0, 0, 0.18);

  /* Metallic Gradient (cards, header) */
  --sv-gradient-metal: linear-gradient(160deg, #ffffff 0%, #e8eaed 100%);

  /* Text */
  --sv-text-primary: #1a1a1a;
  --sv-text-secondary: #5c6370;
  --sv-text-disabled: #9ba3ae;

  /* Accent (Windows Blue) */
  --sv-accent: #0078d4;
  --sv-accent-hover: #106ebe;
  --sv-accent-subtle: rgba(0, 120, 212, 0.1);

  /* Status */
  --sv-success: #107c10;
  --sv-warning: #ff8c00;
  --sv-error: #c50f1f;
  --sv-info: #0078d4;

  /* Shadow Tokens */
  --sv-shadow-card: 0 1px 3px rgba(0, 0, 0, 0.08), 0 4px 12px rgba(0, 0, 0, 0.05);
  --sv-shadow-overlay: 0 8px 32px rgba(0, 0, 0, 0.14);
}
```

---

## 6. CLI Interface

Neben der GUI bietet SyncVault ein CLI für Power-User und Automatisierung:

```bash
syncvault list                    # Alle Jobs anzeigen
syncvault run <job-id>            # Job manuell starten
syncvault run --all               # Alle Jobs starten
syncvault status                  # Service-Status
syncvault logs <job-id> [--last]  # Logs anzeigen
syncvault service install         # Windows Service installieren
syncvault service uninstall       # Windows Service entfernen
syncvault service start|stop      # Service steuern
syncvault export <job-id>         # Job als JSON exportieren
syncvault import <file>           # Job importieren
```

---

## 7. Installer & Distribution

- **Electron Builder** → NSIS Installer (`.exe`) und portable Variante
- **Auto-Update** via electron-updater (GitHub Releases)
- **Windows Store** Paket (MSIX) als optionaler Vertriebsweg
- **Signierpflicht** für Windows SmartScreen: Code Signing Certificate erforderlich

---

## 8. Sicherheit

| Aspekt                | Maßnahme                                                    |
| --------------------- | ----------------------------------------------------------- |
| FTP-Credentials       | Windows Credential Manager API (nicht im SQLite plain-text) |
| Service-Kommunikation | Nur localhost, Auth-Token (UUID) in SQLite gespeichert      |
| Electron Security     | contextIsolation: true, nodeIntegration: false, CSP aktiv   |
| Dateizugriff          | Service läuft als eigener Windows-Dienstbenutzer            |
| Dependency Scanning   | `npm audit` in CI/CD, dependabot alerts aktiviert           |

---

## 9. Lokalisierung

- Primär: Deutsch, Englisch
- i18n via `react-i18next` + JSON Sprachdateien in `locales/`
- Datums- und Zahlenformatierung via `Intl` API
- Sprache wechselbar in Einstellungen ohne Neustart

---

## 10. Technologie-Entscheidungen (ADR-Zusammenfassung)

| Entscheidung    | Gewählt          | Alternativen        | Begründung                                      |
| --------------- | ---------------- | ------------------- | ----------------------------------------------- |
| UI-Framework    | Electron + React | Tauri, WinUI 3, WPF | JS-Skills, Ökosystem, Cross-Platform-Option     |
| Service-Runtime | Node.js          | Java, Python, .NET  | Monorepo mit UI, kein Runtime-Overhead          |
| Datenbank       | SQLite           | LevelDB, PostgreSQL | Embedded, kein Server, gut für Desktop          |
| Styling         | Tailwind CSS     | CSS Modules, MUI    | Utility-first, kein JS-in-CSS, performant       |
| HTTP-Framework  | Fastify          | Express, Koa        | Performant, TypeScript-First, Schema-Validation |
