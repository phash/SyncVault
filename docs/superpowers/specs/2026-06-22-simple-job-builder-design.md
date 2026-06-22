# Design: Einfacher „Satz"-Job-Builder (Standard) + Pipeline-Editor als „Erweitert"

**Datum:** 2026-06-22
**Status:** Freigegeben (User: „passt")
**Betrifft:** `packages/app` (Renderer) — Job-Erstellung/-Bearbeitung

## Problem

Die Job-Erstellung läuft heute ausschließlich über den node-basierten
`PipelineEditorPage` (React-Flow-Canvas). Für den Kern-Use-Case („einen Ordner
sichern") ist das zu komplex und verstößt gegen Produktprinzip #1 der
`CLAUDE.md` („Easy to use … someone who just wants to back up their Documents
folder"). Konkrete Beschwerden des Users:

1. **Layout-Bug:** Nodes sind viel zu groß; bei maximiertem Fenster ist „die
   Hälfte des Screens nicht verfügbar".
2. **Trigger-Editor unbenutzbar.**
3. **„Das mit den Pipelines funktioniert nicht"** — sowohl zu kompliziert als
   auch funktional fehlerhaft.

### Root Cause Layout-/Funktions-Bug

`PipelineEditorPage` nutzt React-Flow mit `fitView` (nur beim ersten Mount) und
ohne `minZoom`/`maxZoom`-Begrenzung. React-Flow-Default ist `maxZoom=2`. Bei 1–2
Nodes zoomt `fitView` bis 2× → Nodes erscheinen riesig. Nach dem Hinzufügen
weiterer Nodes wird die Ansicht **nie neu eingepasst**; neue Nodes werden bei
steigendem `x` platziert und wandern rechts aus dem sichtbaren Bereich. Folge:
Der Ziel-/Aktions-Node ist nicht erreichbar → nicht konfigurierbar → kein
gültiges Ziel → **Speichern schlägt fehl**. Der Layout-Bug **ist** damit zu
großen Teilen auch der gemeldete funktionale Bug.

## Zielbild

- **Standard** für „Neuer Job": ein einziger, ruhiger, satzartig lesbarer
  Builder (kein Canvas, kein Zoom, keine Wizard-Schritte).
- **Pipeline-Editor bleibt erhalten** als optionaler „Erweitert"-Modus für
  Multi-Source-DAGs, Packen, bedingtes Löschen — und wird vom Layout-Bug befreit.

## Nicht-Ziele (YAGNI)

- Kein FTP/SFTP im einfachen Builder. Serverseitig sind neue Jobs ohnehin auf
  `local` begrenzt (B2-Audit). FTP/SFTP bleibt dem Pipeline-Editor vorbehalten.
- Kein Übertragen des halbfertigen Builder-Zustands in den Pipeline-Editor beim
  Umschalten (v1: Umschalten startet eine frische Pipeline; Bestätigung bei
  ungespeicherten Änderungen). Carry-over ist eine spätere Option.
- Keine Änderung an der Sync-Engine oder den REST-Endpunkten — der Builder nutzt
  die bestehenden, getesteten Pfade `createJob` / `createWorkflow`.

## Architektur

### Neue Komponente: `SimpleJobBuilder` (`packages/app/src/renderer/pages/SimpleJobBuilderPage.tsx`)

Eine Seite, drei Satz-Blöcke + erweiterte Optionen:

```
Name: [ Tägliches Backup____________ ]

WENN   sich Dateien in diesen Ordnern ändern oder neu hinzukommen:
         📁 C:\Users\me\Documents              [×]
         📁 C:\Users\me\Pictures               [×]
         [ + Ordner hinzufügen ]

DANN   [ kopieren ▾ ]  — in gleicher Ordnerstruktur — nach:
         📁 D:\Backup                  [Durchsuchen]

WANN   (●) Sofort, sobald sich etwas ändert
       ( ) Nach Zeitplan:  [ SchedulePicker ]
       ( ) Nur wenn ich es manuell starte

▸ Erweiterte Optionen  (Filter, Konfliktverhalten, alte Dateien löschen)

[Abbrechen]                                  [Job speichern]
⋯ Erweiterter Pipeline-Editor
```

Interner Form-State (lokal, kein globaler Store):

```ts
interface SimpleJobForm {
  name: string;
  sources: string[]; // lokale Ordnerpfade, >= 1
  destination: string; // lokaler Ordnerpfad
  mode: 'copy' | 'mirror' | 'two-way';
  when: 'instant' | 'schedule' | 'manual';
  cron: string; // nur bei when==='schedule'
  // erweitert:
  include: string[];
  exclude: string[];
  includeHidden: boolean;
  conflict: ConflictStrategy;
  // Hinweis: `deleteOrphans` ist KEIN eigenes Formularfeld. Die Lösch-Semantik
  // ist vollständig durch `mode` bestimmt (siehe Mapping unten) — ein separater
  // Schalter wäre redundant und verwirrend ("Easy to use"). Während der
  // Umsetzung so entschieden; weicht bewusst vom ursprünglichen Entwurf ab.
}
```

### Mapping Form → API-Payload

Reine, testbare Funktion `buildJobPayload(form)` (eigene Datei
`simple-job-mapping.ts`, damit unit-testbar ohne React):

- **Aktion `mode` → `JobType` + `deleteOrphans`** (exakte Semantik in der
  Implementierung per TDD gegen die Engine verifizieren):
  - `copy` → `JobType.Backup`, `deleteOrphans=false` (nur hinzufügen/aktualisieren)
  - `mirror` → `JobType.SyncOne`, `deleteOrphans=true` (Ziel = Abbild der Quelle)
  - `two-way` → `JobType.SyncTwo`, `deleteOrphans=false` (beidseitiger Abgleich)
- **`when` → `Trigger[]`:**
  - `instant` → `[{type: FileWatcher}, {type: FileAdded}]`
  - `schedule` → `[{type: Schedule, cron}]`
  - `manual` → `[{type: Manual}]`
- **`sources.length === 1`** → `createJob` mit
  `{name, type, source:{type:'local',path}, destination:{type:'local',path}, triggers, filters, options}`.
- **`sources.length > 1`** → `createWorkflow`: je Quelle ein `source`-Step, ein
  gemeinsamer `copy`-Step, ein `destination`-Step, Edges Quelle→copy→dest.
  (Nutzt denselben Payload-Aufbau wie `compileWorkflow`.)
- `filters` aus include/exclude/includeHidden; `options` aus conflict +
  deleteOrphans + sinnvollen Defaults (`retryCount:3`, `retryDelayMs:5000`,
  `versionBackup:false`).

### Routing (`App.tsx` + `NavigationContext`)

`'job-editor'` bleibt die Page; die Auswahl der Komponente erfolgt über Params:

- `workflowId` gesetzt → `PipelineEditorPage` (Workflows sind inhärent erweitert).
- `advanced === '1'` → `PipelineEditorPage`.
- sonst (neuer Job **oder** `jobId`) → `SimpleJobBuilder`.

`SimpleJobBuilder` beim Bearbeiten (`jobId`): lädt den Job; ist `source` oder
`destination` **nicht** `local` (Alt-Job), zeigt er einen Hinweis-Banner
„Im erweiterten Editor öffnen" (analog zum bestehenden `legacyAdapterWarning`)
statt einer kaputten Vorbefüllung.

Der „⋯ Erweiterter Pipeline-Editor"-Link ruft
`navigate('job-editor', { advanced: '1' })` (Bestätigung bei ungespeicherten
Änderungen).

### Layout-Bug-Fix im Pipeline-Editor (`PipelineEditorPage`)

- `<ReactFlow>` erhält `minZoom={0.2}` und `maxZoom={1.5}`.
- `fitViewOptions={{ padding: 0.3, maxZoom: 1 }}` → initialer Fit zoomt nie über
  natürliche Größe.
- Nach `handleAddNode` / Drop / Auto-Layout: Ansicht erneut einpassen
  (`fitView({ maxZoom: 1, duration: 200 })`), sodass neue Nodes sichtbar bleiben
  und nie aus dem Bild wandern.

### Ordner-Picker

Bestehender Kanal `window.syncvault.dialog.openDirectory()` (IPC
`dialog:openDirectory`, liefert Pfad oder `null`). Wird für jede „Durchsuchen"-
Schaltfläche im Builder genutzt; Pfade sind auch manuell editierbar.

## Fehlerbehandlung

- Inline-Validierung in Satzsprache: Name erforderlich; mindestens ein
  Quellordner; Zielordner erforderlich; bei `schedule` gültiger Cron.
- Speichern-Fehler (`createJob`/`createWorkflow` wirft) → klare Meldung am
  Speichern-Button, kein stiller Fehlschlag.
- Quelle == Ziel wird abgelehnt (verhindert Rekursion).

## Tests (SDD + Real-Sync-Regeln der CLAUDE.md)

- **Vitest** `simple-job-mapping.spec.ts`: `buildJobPayload` für alle
  mode/when-Kombinationen, 1 vs. n Quellen (Job vs. Workflow), Filter-Mapping.
- **Vitest** `SimpleJobBuilderPage.spec.tsx`: Rendern, Validierungsmeldungen,
  ruft die richtige API-Methode mit korrektem Payload (gemockt).
- **Playwright Real-Sync-e2e**: Job über den neuen Builder per UI-Klick anlegen
  **und ausführen**, anschließend Zieldateien auf der Platte prüfen
  (Welle-E-Muster, `real-sync-helper.ts`).
- **Pipeline-Layout-Fix**: e2e-Smoke — nach Hinzufügen von Quelle + Aktion sind
  beide Nodes im Viewport und konfigurierbar.

## Auswirkungen / Migration

- Keine DB-/Schema-Änderung. Bestehende Jobs bleiben unverändert ladbar.
- `JobEditorPage` (alter Wizard) ist im Main-App-Pfad bereits toter Code (nur
  Showcase). Bleibt vorerst unangetastet; ggf. später entfernen.
- i18n: neue Keys unter `simpleJob.*` in allen 5 Locales (de/en/it/fr/es).
