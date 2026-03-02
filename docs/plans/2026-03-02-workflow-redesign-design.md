# Workflow-Prozess Redesign

**Datum**: 2026-03-02
**Status**: Genehmigt
**Ansatz**: Big-Bang-Redesign (alle drei Bereiche gleichzeitig)

## Kontext

Der bestehende Workflow-Prozess hat drei Schwachstellen:

1. Laufende Workflows zeigen keinen Step-Fortschritt
2. Der Pipeline-Editor ist für einfache Jobs zu komplex
3. Die Jobs-Tabelle bietet zu wenig visuelles Feedback

## Design

### 1. Jobs-Übersicht: Card-Grid mit Live-Workflow-Monitor

Die Tabelle wird durch ein responsives Card-Grid ersetzt.

**Kompakte Card** (Idle):

- Status-Badge (farbiger Punkt + Text), Job-Name, Quick-Actions (Start/Edit/Delete)
- Metadaten: Typ, Trigger, letzter Lauf, nächster Lauf

**Expandierte Card** (Running oder auf Klick):

- **Pipeline-Graph**: Read-only Mini-Version des React-Flow-Graphen
  - Jeder Node zeigt Status: `pending` | `running` | `success` | `error`
  - Aktive Nodes pulsieren (CSS `@keyframes pulse`, respektiert `prefers-reduced-motion`)
- **Live-Log**: Scrollbarer Container mit Echtzeit-Logzeilen (WebSocket)
  - Auto-scroll nach unten, max 100 sichtbare Zeilen
- **Fortschrittsbalken**: Gesamtfortschritt (Dateien kopiert / gesamt)

**Nach Abschluss** (im Log-Bereich):

- Zusammenfassungs-Tabelle: Ergebnis, Dauer, Dateien, Größe, Fehler, Übersprungen

**Layout**: 1 Spalte schmal, 2-3 Spalten breit. Toolbar bleibt (Suche, Filter, "Neuer Job").

### 2. Workflow-Wizard mit Vorlagen

Modaler Wizard-Dialog beim Klick auf "Neuer Job".

**Phase 1 — Vorlage wählen:**
5 Vorlagen als Karten:

1. **Einfaches Backup**: Source → Copy → Destination
2. **Zwei-Wege-Sync**: Source A ↔ Source B (bidirektional)
3. **Foto-Archiv**: Source → Filter (EXIF) → Organize → Destination
4. **Verschlüsseltes Backup**: Source → Copy → Encrypt → Destination
5. **Leer starten**: Öffnet direkt den Pipeline-Editor

**Phase 2 — Konfigurieren** (vorlagenabhängig):

- Name, Quellpfad, Zielpfad (mit Ordner-Picker)
- Zeitplan (Manuell / Täglich / Wöchentlich + Uhrzeit)
- Actions: "Zurück", "Im Editor öffnen", "Speichern"

**Technisch:**

- Vorlagen als statische TypeScript-Objekte (`templates.ts`)
- Wizard ist ein React-Portal-Modal
- "Im Editor öffnen" übergibt Vorlage als Navigation-Parameter

### 3. Pipeline-Editor-Verbesserungen

**Drag & Drop Sidebar:**

- Linkes Panel mit verfügbaren Node-Typen (gruppiert: Sources, Actions, Destinations)
- Nodes per Drag & Drop auf Canvas ziehen
- Bestehendes `+`-Button-System bleibt als Alternative

**Config-Panel:**

- Breiterer Slide-In von rechts (statt Overlay)
- Pflichtfelder markiert, Validierung inline

**Vorlagen-Integration:**

- Via Wizard vorkonfigurierte Graphs werden im Editor geladen
- Banner oben: "Erstellt aus Vorlage: [Name]"

**Run-from-Editor:**

- Live-Status direkt im Editor (Nodes pulsieren während Ausführung)

### 4. Backend: Step-Level WebSocket-Events

**Neue Events:**

```typescript
'step:started'    → { runId, workflowId, stepId, stepType, stepIndex, totalSteps }
'step:progress'   → { runId, stepId, filesCopied, filesTotal, currentFile }
'step:completed'  → { runId, stepId, status: 'success' | 'error', error?: string }
'step:log'        → { runId, stepId, timestamp, message, level: 'info' | 'warn' | 'error' }
'run:summary'     → { runId, duration, filesScanned, filesCopied, bytesTransferred,
                       errors, skipped, stepResults: Array<{stepId, status, duration}> }
```

**WorkflowExecutor-Änderungen:**

- `executeStep()` emittiert `step:started` + `step:completed`
- `runStep()` emittiert `step:log` pro Datei
- `execute()` emittiert `run:summary` am Ende

**Neuer React-Hook `useWorkflowProgress()`:**

- Sammelt Step-Events pro `runId`
- Map: `stepId → { status, progress, logs[] }`
- Konsumiert von JobCard und PipelineEditor

## Betroffene Dateien

| Datei                                                        | Änderung                     |
| ------------------------------------------------------------ | ---------------------------- |
| `packages/core/src/workflow/workflow-executor.ts`            | Step-Events emittieren       |
| `packages/service/src/services/sync-engine-service.ts`       | WS-Event-Weiterleitung       |
| `packages/app/src/renderer/pages/JobsPage.tsx`               | Komplett-Rewrite → Card-Grid |
| `packages/app/src/renderer/pages/PipelineEditorPage.tsx`     | Sidebar, Live-Status         |
| `packages/app/src/renderer/components/JobCard.tsx`           | **Neu**                      |
| `packages/app/src/renderer/components/WorkflowWizard.tsx`    | **Neu**                      |
| `packages/app/src/renderer/components/LivePipelineGraph.tsx` | **Neu**                      |
| `packages/app/src/renderer/components/LiveLog.tsx`           | **Neu**                      |
| `packages/app/src/renderer/components/RunSummary.tsx`        | **Neu**                      |
| `packages/app/src/renderer/hooks/useWorkflowProgress.ts`     | **Neu**                      |
| `packages/app/src/renderer/pipeline/templates.ts`            | **Neu** (Vorlagen)           |
| `packages/app/src/renderer/styles/components.css`            | Erweitert                    |
| `packages/app/src/renderer/i18n/locales/de.json`             | Erweitert                    |
| `packages/app/src/renderer/i18n/locales/en.json`             | Erweitert                    |

## Verifikation

1. `npm run typecheck` — keine Fehler
2. `npm test` — alle Tests grün (neue Specs für neue Komponenten)
3. Jobs-Seite: Card-Grid rendert, Filter/Suche funktionieren
4. Laufende Jobs: Pipeline-Graph pulsiert, Live-Log scrollt, Zusammenfassung erscheint
5. Wizard: Vorlagen laden, Konfiguration speichert korrekt, "Im Editor öffnen" funktioniert
6. Editor: Drag & Drop funktioniert, Config-Panel Slide-In, Run-from-Editor mit Live-Status
7. A11y: axe-core, Keyboard-Navigation, ARIA-Labels, `prefers-reduced-motion`
