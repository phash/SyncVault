# Design: Installer-Backup / -Restore (Update · Uninstall · Manuell)

- **Datum:** 2026-06-16
- **Status:** Entwurf zur Review
- **Scope:** Backup/Restore der eigenen SyncVault-Konfiguration rund um den
  Windows-Installer — angelehnt an den PraxisZeit-Installer (E:\claude\zeiterfassung),
  aber auf die bereits vorhandene Electron-/electron-builder-Pipeline aufgesetzt.

---

## 1. Ausgangslage & Ziel

Der PraxisZeit-Installer (Referenz) ist ein eigenständiger .NET/Avalonia-Wizard
(`PraxisZeit.Setup.exe`) plus Windows-Skripte (`backup.bat`, `update-wizard.ps1`,
`uninstall.bat`, `restore-backup.template.bat`). Er ist custom, weil PraxisZeit
eine Python-+-PostgreSQL-**Windows-Service**-App **ohne** nativen Auto-Updater ist.

SyncVault ist architektonisch anders und hat das meiste schon:

| Funktion              | Status                                                                                            |
| --------------------- | ------------------------------------------------------------------------------------------------- |
| Installer + Uninstall | ✅ signierter electron-builder NSIS-Installer (`oneClick:false`, `perMachine`, Shortcuts, Lizenz) |
| Update                | ✅ `electron-updater` gegen self-hosted Generic-Feed (`syncvault.mr-development.de/downloads/`)   |
| **Backup**            | ❌ **fehlt** — die zu schließende Lücke                                                           |

**Entscheidung (vom Nutzer bestätigt):** Kein zweiter GUI-Installer. Wir
erweitern die bestehende, signierte, auto-updatende Pipeline um die fehlende
Backup-/Restore-Fähigkeit. Trigger: **vor Update + vor Uninstall + manuell.**

**Produkt-Intent-Bezug:** _Stabil_ (Backup-Tool → kein stiller Datenverlust:
konsistenter Hot-Snapshot, kein Teil-Restore), _einfach_ (Backup/Restore in
1–2 Klicks aus den Settings), _performant_ (keine schwere neue Dependency,
Rotation gegen Plattenwachstum).

---

## 2. Datenorte (load-bearing)

Die Backup-Engine muss exakt das richtige Datenverzeichnis treffen:

- **Default-Install / embedded Electron-Server** (Normalfall):
  `app.getPath('userData')` → `%APPDATA%\SyncVault\`
  - `syncvault.db` (Jobs, Runs, Logs-Meta, Undo, Settings inkl. `auth_token`)
  - `logs/`, `undo-trash/`, `last-update-check.json`
  - Quelle: `packages/app/src/main/electron-main.ts:50` (`dbPath = userData/syncvault.db`).
- **Optionaler Windows-Service-Modus**
  (`& "C:\Program Files\SyncVault\syncvault.cmd" service install`, ab v0.9.0):
  `%ProgramData%\SyncVault\` (per-machine), via `SYNCVAULT_DATA_DIR` überschreibbar.
  - Quelle: `packages/service/src/service-main.ts:46` (`resolveDataDir()`).

**Keyring-Caveat (muss sichtbar kommuniziert werden):** AI-API-Keys und ggf.
weitere Secrets liegen im OS-Keyring (keytar, `service='SyncVault'`), **nicht**
in `syncvault.db`. Ein Datei-/DB-Snapshot erfasst sie **nicht**. UI-Text,
Uninstall-Page und `manifest.json` weisen explizit darauf hin.

---

## 3. Architektur

### 3.1 Backup-Engine: `ConfigBackupService` (`@syncvault/core`)

Single Source of Truth. Lebt in core (besitzt DB, Repos, `StructuredLogger`).

```
createBackup(opts: { dataDir, db, destDir, reason }): Promise<BackupResult>
restoreBackup(opts: { source, dataDir }): Promise<RestoreResult>
listBackups(dir): BackupEntry[]
pruneBackups(dir, keep): void
```

- **`createBackup`** nutzt den **better-sqlite3 Online-Backup** (`db.backup(file)`):
  konsistenter Hot-Snapshot trotz offener DB-Verbindung — kein Stoppen der
  Engine nötig, kein Kopieren halb-geschriebener `-wal`/`-shm`-Dateien.
  Ergebnis: ein **Backup-Ordner** `SyncVault-Backup-<ts>[-<reason>]/` mit
  - `syncvault.db` (Snapshot)
  - `manifest.json` (`{ appVersion, schemaVersion, createdAt, reason,
sha256, keyringNote }`)
- **`listBackups` / `pruneBackups`**: Rotation (Default `keep=5`) gegen
  unbegrenztes Plattenwachstum.

### 3.2 Backup-**Format** (bewusste Stabilitäts-Entscheidung)

`packages/core/src/workflow/operations/pack.ts` ist ein selbstgeschriebener
ZIP/TAR-**Writer** auf `node:zlib`-Basis — **ohne** externe Archiv-Dependency,
aber **ohne Entpacker** (core kann ZIP schreiben, nicht lesen).

Konsequenz für ein Backup-Tool (Falsch-Entpacken = Datenverlust):

- **Kanonisches Backup = Ordner** (`syncvault.db` + `manifest.json`).
  Kein Entpacken beim Restore nötig → Restore ist ein simples, robustes
  Datei-Zurückkopieren. Das ist die immer verfügbare, primäre Form.
- **`.svbackup` (ZIP) = optionaler Einzeldatei-Export** für „eine Datei zum
  Verschieben/Teilen", on-demand aus einem Ordner-Backup über das vorhandene
  `pack`-Util erzeugt (kein neuer Dependency, kein hand-gerollter Entpacker).
- **Restore akzeptiert:** (a) einen Backup-Ordner, (b) eine nackte
  `syncvault.db`. → Das simple NSIS-Datei-Copy beim Uninstall (siehe 4.3) ist
  damit über **denselben** Restore-Pfad wiederherstellbar (keine
  Format-Inkonsistenz).
- **`.svbackup`-ZIP-Restore** (Einzeldatei direkt zurückspielen) ist v1
  **out of scope**: der Nutzer entpackt die ZIP selbst und restored den
  Ordner. Ein minimaler ZIP-Reader bleibt späteres Follow-up, falls gewünscht
  — bewusst nicht hand-gerollt, weil falsches Lesen in einem Backup-Tool
  Datenverlust bedeutet.

### 3.3 Restore-Semantik (Stabilität)

1. Validieren: Quelle existiert, `syncvault.db` öffenbar, `manifest.json`
   lesbar (bei Ordner-Backup). Bei nackter DB: Integritäts-Check
   (`PRAGMA integrity_check`).
2. **Engine stoppen** (`syncEngine.stop()` — analog before-quit, STABILITY-H2),
   Fastify-DB-Handle schließen.
3. DB **atomar** tauschen: Snapshot nach `dataDir/syncvault.db` kopieren,
   alte DB vorher nach `syncvault.db.pre-restore-<ts>` umbenennen (kein
   Teil-Restore; bei Fehler rückrollbar).
4. Engine/Server neu starten. Migrationen laufen vorwärts.
5. Versions-Mismatch (Backup-`schemaVersion` ≠ aktuell): **warnen, aber
   zulassen** (Vorwärts-Migration ist erwartet; Rückwärts nicht — dann lauter
   Fehler statt stillem Schaden).

---

## 4. Die drei Trigger

### 4.1 Vor Update (automatisch, in-App)

- Hook: `update-downloaded`-Event in `packages/app/src/main/auto-updater.ts`.
  Dort existiert das heruntergeladene Setup, ist aber **noch nicht** installiert
  — egal ob Install per Button (`quitAndInstall`) oder beim Beenden
  (`autoInstallOnAppQuit=true`), das Backup ist vorher da.
- Aktion: `ConfigBackupService.createBackup({ reason:'pre-update',
destDir: userData/backups })` → `pre-update-<ver>-<ts>/`, danach
  `pruneBackups(keep=5)`. Fehler im Backup **blockt das Update nicht**, wird
  aber laut geloggt + dem Renderer signalisiert (Status-Badge „Backup
  fehlgeschlagen — trotzdem aktualisieren?"). Kein stiller Skip.

### 4.2 Manuell (in-App + CLI + REST)

- **UI (Settings):** Abschnitt „Backup & Wiederherstellung" mit
  - „Backup jetzt erstellen" (Zielordner wählbar, default `userData/backups`)
  - Liste vorhandener Backups (Datum, Version, Größe) + „Wiederherstellen"
  - „Als `.svbackup` exportieren" (Einzeldatei) + Keyring-Hinweis-Text
  - 1–2 Klicks (Produkt-Intent „einfach").
- **IPC → REST → core.** Neue Routen in `packages/service`:
  - `POST /api/backup` (erstellen) · `GET /api/backup` (auflisten) ·
    `POST /api/backup/restore` (wiederherstellen) ·
    `POST /api/backup/export` (Ordner→`.svbackup`).
  - Auth-pflichtig (Default), rate-limited (sensibel: Backup enthält DB inkl.
    `auth_token`). Antworten redacten/loggen keine Backup-Inhalte.
- **CLI** (`packages/service/src/cli/cli.ts`, commander):
  - `syncvault backup [--out <dir|file>]` · `syncvault restore <pfad>`
  - headless nutzbar (Service-Kontext nutzt `resolveDataDir()`), spiegelt
    PraxisZeit `praxiszeit-server.py backup`. Bestehende `export`/`import`
    (nur Jobs-JSON) bleiben unverändert — Backup ist der vollständige DB-Snapshot.

### 4.3 Vor Uninstall (NSIS)

Neu: `packages/app/build/installer.nsh`, in `electron-builder.yml` via
`nsis.include: build/installer.nsh` aktiviert (Zeile ist aktuell auskommentiert).

- **Custom-Uninstall-Page** mit zwei Checkboxen:
  1. „Einstellungen vor der Deinstallation sichern" — **default AN**
  2. „Auch alle Einstellungen & Daten entfernen" — **default AUS**
- `customUnInstall`-Makro:
  - Wenn (1): reiner **NSIS-Datei-Copy** von `$APPDATA\SyncVault\syncvault.db*`
    **und** `$PROGRAMDATA\SyncVault\syncvault.db*` (falls vorhanden) nach
    `$DESKTOP\SyncVault-Backup-<ts>\`. Kein Abhängigkeit von der (gerade zu
    löschenden) App-Binary, kein ZIP. Die App ist zu diesem Zeitpunkt vom
    Uninstaller bereits beendet → Datei-Copy einer sauber geschlossenen DB ist
    konsistent. Wiederherstellbar via Restore-Pfad „nackte DB" (3.2).
  - Wenn (2): erst sichern (falls (1)), dann `%APPDATA%\SyncVault`-Daten löschen.
  - Default sonst: Daten **überleben** den Uninstall (sicherste Variante für ein
    Backup-Tool; `deleteAppDataOnUninstall` bleibt effektiv aus).
- **Dokumentierter Caveat:** `$APPDATA` löst im (elevierten) Uninstaller auf das
  AppData des elevierten Tokens auf. Bei UAC-Consent (gleicher Admin-User) korrekt;
  bei Elevation über **fremde** Admin-Credentials trifft es das falsche Profil.
  `$PROGRAMDATA` ist davon nicht betroffen (machine-wide). Caveat steht im
  Release-Runbook + in der Page-Hilfe.

---

## 5. Teststrategie (SDD + Stability-Hardrules)

Tests zuerst (rot → grün), Tool-Output lesen.

- **core (`config-backup-service.spec.ts`):** On-Disk-Temp-DB (nicht `:memory:`,
  da Datei-Backup). Round-Trip create→restore erhält Jobs/Settings/Runs;
  `pruneBackups` behält genau `keep`; Restore aus nackter DB; Manifest-Felder +
  `sha256`; `PRAGMA integrity_check` bei korrupter Quelle wirft laut.
- **service:** REST-Specs für `/api/backup*` — Auth-Gate, Rate-Limit, happy +
  error-Envelope (`{error, code}`), keine Inhalts-Leaks im Log.
- **app — Playwright-e2e (PFLICHT für FS-Pfade, Stability-Hardrule):** neuer Spec
  via `real-sync-helper`-Muster: „Backup jetzt" klicken → `.svbackup`/Backup-Ordner
  **auf Disk** asserten → Daten ändern → „Wiederherstellen" → Job-/Settings-Zustand
  zurück asserten. Asserts gegen das Dateisystem, nicht nur Statuscode.
- **NSIS:** nicht unit-testbar → **expliziter manueller Verifikationsschritt** im
  Release-Runbook (`docs/release-build.md`): Installer bauen, Uninstall mit
  Checkbox (1) ausführen, Backup-Ordner auf Desktop prüfen; Checkbox (2)
  separat prüfen. Kein stilles Übergehen.

---

## 6. Querschnitt

- **i18n:** neue Keys (Settings-Sektion, Update-„vorher gesichert"-Notiz,
  Uninstall-Page, Keyring-Hinweis) in **alle 5 Locales** (de/en/it/fr/es),
  769-Keys-Konsistenz halten.
- **Security:** Backup-Datei = sensibel (DB inkl. `auth_token`, ggf.
  verschlüsselte Verbindungs-Creds). REST auth + rate-limited; Inhalte nie
  loggen; Pfade gehen durch `FilePathPolicy`/`resolveSafePath`, wo client-
  geliefert. Keyring-Secrets sind **nicht** enthalten (dokumentiert).
- **Performance:** keine schwere neue Dependency (Online-Backup = better-sqlite3,
  ZIP = vorhandenes `pack`-Util). Rotation hält den Backup-Ordner klein.
  Bundle-Size-Gate (`scripts/check-bundle-size.mjs`) muss grün bleiben.
- **Stability:** Restore stoppt die Engine sauber (H2-Muster), tauscht atomar,
  kein Teil-Restore; Update-Backup blockt das Update nicht, scheitert aber laut.

---

## 7. Betroffene Dateien (Implementierungs-Checkliste, Richtwert)

**Neu**

- `packages/core/src/backup/config-backup-service.ts` (+ `index.ts`-Export)
- `packages/core/src/backup/config-backup-service.spec.ts`
- `packages/service/src/routes/backup-routes.ts` (+ Registrierung in `server.ts`)
- `packages/service/src/routes/backup-routes.spec.ts`
- `packages/app/build/installer.nsh`
- `packages/app/e2e/tests/15-config-backup.spec.ts`
- Settings-UI-Komponente(n) für Backup/Restore (`packages/app/src/renderer/...`)

**Geändert**

- `packages/app/electron-builder.yml` → `nsis.include: build/installer.nsh`
- `packages/app/src/main/auto-updater.ts` → `update-downloaded`-Backup-Hook
- `packages/app/src/main/ipc-handlers.ts` (+ preload) → Backup-IPC
- `packages/service/src/cli/cli.ts` → `backup` / `restore` Commands (+ Completion-Liste)
- 5× Locale-JSONs (`packages/app/src/renderer/i18n/locales/*`)
- `docs/release-build.md` → manueller NSIS-Uninstall-Backup-Verifikationsschritt
- `planung/status-and-backlog.md` → Feature + Keyring-Caveat-Hinweis

---

## 8. Out of Scope (v1)

- Direktes Restore einer `.svbackup`-**ZIP** (Nutzer entpackt selbst; minimaler
  ZIP-Reader = mögliches Follow-up).
- Keyring-Secrets ins Backup aufnehmen (separates, sicherheitssensibles Thema).
- Geplanter/automatischer Zeit-Trigger (Scheduled Task à la PraxisZeit-Backup
  03:00) — bewusst nicht gewählt (Trigger = Update/Uninstall/manuell).
- Backup der Sync-**Ziel**-Daten (das ist die Produktfunktion selbst, nicht
  Gegenstand dieses Installer-Backups).
