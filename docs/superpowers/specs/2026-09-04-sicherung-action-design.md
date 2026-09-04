# Sicherung — Design-Spec

**Datum:** 2026-09-04
**Status:** zur Review
**Basis:** v0.8.1 (`master`, 6ff637e)

---

## 1. Ziel

Ein Sicherungs-Job in SyncVault soll in einem Bildschirm anlegbar sein:

> Sichere **c:\a** und **c:\b** nach **d:\sicherung**, täglich um **03:00**,
> **gepackt als .7z**, Dateiname **`meinesicherung_%YYYY%MM%DD`**,
> **3 Sicherungen** aufheben.

Um 03:00 Uhr entsteht `d:\sicherung\meinesicherung_20260905.7z` mit den
Ebenen `a/…` und `b/…`. Ist „gepackt" abgewählt, entsteht stattdessen der
Ordner `d:\sicherung\meinesicherung_20260905\` mit denselben Ebenen. Ab der
vierten Sicherung wird die jeweils älteste entfernt.

### Messung gegen die drei Leitworte

- **Easy to use** — ein Modus im einfachen Job-Builder, kein Cron-Wissen
  nötig (der bestehende `SchedulePicker` deckt „täglich 03:00" ab), keine
  Config-Datei. Der neue Modus _ersetzt_ den bisherigen „Zip-Backup", statt
  neben ihm zu stehen.
- **Performant** — das Packen läuft als externer Prozess (7-Zip) und ist
  I/O-gebunden. Zusätzliche Installer-Last: rund 1,2 MB für `7za.exe`,
  gegen ein Budget von 150 MB.
- **Very stable** — der Löschpfad ist der riskanteste Teil dieser Änderung
  und bekommt entsprechend fünf voneinander unabhängige Wächter (§6),
  Ledger-basiert statt Glob-basiert. Kein stiller Formatwechsel, kein
  stilles Überschreiben, kein Aufräumen nach einem fehlgeschlagenen Lauf.

## 2. Nicht im Umfang

Bewusst ausgelassen, jeweils mit Begründung:

| Ausgelassen                                | Grund                                                                                                                                   |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Inkrementelle / deduplizierte Sicherungen  | Jede Sicherung ist eigenständig voll. Ketten-Abhängigkeiten sind genau der Weg, auf dem ein Backup-Tool leise unwiederherstellbar wird. |
| Verschlüsselung der Archive                | Eigenes Thema mit eigener Schlüsselverwaltung; `encrypt` wurde in Audit B4 aus gutem Grund entfernt (Pass-Through-Stub).                |
| Restore-Oberfläche                         | Ein `.7z` öffnet jedes Standardwerkzeug; ein Lauf-Ordner ist ein normaler Ordner.                                                       |
| Retention nach Alter („älter als 30 Tage") | Anzahl deckt den Anwendungsfall; Alter kann später ergänzt werden, ohne das Schema zu brechen.                                          |
| Nicht-lokale Ziele (FTP/SFTP/S3)           | `destDir` ist ein lokaler Pfad oder ein gemapptes Laufwerk/UNC. Retention über ein Netzwerk-Adapter-Interface ist eine eigene Aufgabe.  |

## 3. Architektur

Ein Sicherungs-Job kompiliert zu einem Workflow mit drei Stufen:

```
source-1 (c:\a) ─┐
                 ├─► backup-1 ──on-success──► retention-1
source-2 (c:\b) ─┘
```

- Die `source`-Steps existieren unverändert und liefern Dateilisten
  (`scanDirectory`, `workflow-executor.ts:375`).
- `backup` erzeugt **genau ein** Artefakt pro Lauf und schreibt es ins
  Ledger.
- `retention` entfernt Überzählige.

Die Kante `backup-1 → retention-1` trägt `condition: 'on-success'`
(`EdgeCondition`, `workflow-types.ts:34`). Schlägt das Packen fehl, läuft
das Aufräumen nicht — eine fehlgeschlagene Nacht darf niemals die letzte
gute Sicherung kosten.

**Warum zwei Steps statt einem:** Erzeugen und Löschen sind zwei
verschiedene Fehlerbilder mit zwei verschiedenen Risikoprofilen. Getrennt
sind sie einzeln testbar, einzeln abschaltbar (ein `retention`-Step mit
`keepCount: 0` ist ein No-Op) und die `on-success`-Kante zwischen ihnen ist
explizit statt implizit.

**Warum kein `destination`-Step:** `backup` schreibt selbst an seinen
Zielort, weil es den Zielpfad ohnehin für die Namensauflösung und das
Ledger braucht. Ein nachgelagerter `destination`-Step würde das Artefakt
ein zweites Mal kopieren.

## 4. Neue Bausteine

### Namenskonvention der Dateien

`packages/core/src/backup/` ist bereits belegt — dort liegt
`config-backup-service.ts`, das _Konfigurations_-Backup, und im Service gibt
es dazu `routes/backup-routes.ts`. Um zwei Bedeutungen von „Backup" nicht zu
vermischen, liegen die neuen Bausteine bei ihren Verwandten unter
`packages/core/src/workflow/operations/` (neben `pack.ts`, `copy.ts`), das
Repository unter `db/repositories/`.

### 4.1 `packages/core/src/workflow/operations/backup-name.ts`

Rein, ohne I/O, vollständig unit-testbar.

```ts
export const NAME_TOKENS = ['%YYYY', '%YY', '%MM', '%DD', '%HH', '%mm', '%ss'] as const;

/** Expandiert die Datums-Tokens. Alles andere bleibt Literal. */
export function expandNameTemplate(template: string, at: Date): string;

/** Der Literal-Anteil vor dem ersten Token — Grundlage für den Prefix-Wächter. */
export function nameTemplatePrefix(template: string): string;

/** Wirft, wenn das Muster leer ist oder in Dateinamen verbotene Zeichen enthält. */
export function assertValidNameTemplate(template: string): void;
```

- Tokens sind null-gepolstert (`%MM` → `09`, nicht `9`). `%YY` sind die
  letzten zwei Stellen des Jahres.
- Verboten und **abgelehnt statt still ersetzt**: `< > : " / \ | ? *`,
  Steuerzeichen, führende/schließende Leerzeichen und Punkte, sowie die
  reservierten Windows-Gerätenamen (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`,
  `LPT1`–`LPT9`). Stilles Ersetzen würde bedeuten, dass der Benutzer eine
  andere Datei bekommt als angezeigt.
- `nameTemplatePrefix('meinesicherung_%YYYY%MM%DD')` ergibt
  `'meinesicherung_'`. Enthält das Muster kein Token, ist der Prefix das
  ganze Muster.

### 4.2 `packages/core/src/workflow/operations/backup-name.ts` (Fortsetzung)

```ts
export interface ResolveNameOptions {
  destDir: string;
  expandedName: string;
  extension: string; // '.7z' | '.zip' | '.tar.gz' | '' (Ordner)
  existsOnDisk: (p: string) => Promise<boolean>;
  existsInLedger: (p: string) => boolean;
}

/** Liefert den ersten freien Namen: name, name_2, name_3, … */
export async function resolveArtifactName(o: ResolveNameOptions): Promise<string>;
```

Der Zähler prüft Platte **und** Ledger. Grund: wird ein Archiv außerhalb von
SyncVault gelöscht, darf seine Nummer nicht recycelt werden, solange die
Ledger-Zeile noch existiert — sonst zeigen zwei Zeilen auf denselben Pfad
und der Retention-Wächter zählt falsch.

Obergrenze 999; danach schlägt der Lauf mit einer klaren Meldung fehl,
statt endlos zu suchen.

### 4.3 `packages/core/src/workflow/operations/sevenzip.ts`

```ts
export class SevenZipNotFoundError extends SyncVaultError {} // code: 'SEVENZIP_NOT_FOUND'

/** Sucht das Binary. Reihenfolge: extraResources → PATH → Standard-Installpfade. */
export function findSevenZip(): string | null;

/** Packt via `7za a -t7z -mx=5 <archiv> <datei…>` über eine Listendatei. */
export async function createSevenZipArchive(
  entries: ArchiveEntry[],
  archivePath: string,
): Promise<void>;
```

- `ArchiveEntry = { absolutePath: string; entryName: string }` — `entryName`
  ist der Pfad **im** Archiv, also `a/unterordner/datei.txt`.
- Die Dateiliste geht über eine Listendatei (`@liste.txt`, UTF-8, dazu das
  Schalterpaar `-scsUTF-8`) an 7-Zip, nicht über die Kommandozeile.
  Zehntausende Pfade sprengen sonst das Windows-Kommandozeilenlimit von
  32 767 Zeichen.
- Die Namen **im** Archiv steuert 7-Zip über das Arbeitsverzeichnis, nicht
  über einen Umbenennungsschalter: pro Quellgruppe ein `7za a`-Aufruf mit
  `cwd = dirname(root)` und Listeneinträgen relativ dazu. Der zweite Aufruf
  hängt an dasselbe Archiv an. Nur im seltenen Fall zweier gleichnamiger
  Quellordner wird die zweite Gruppe über Hardlinks in einem Temp-Ordner
  `<tmp>/<gruppe>` gestellt (Fallback auf Kopieren bei `EXDEV`, mit
  Warnung) — der Preis fällt dann nur für die kollidierende Gruppe an.
- Aufruf über `execFile` mit Argument-Array, **niemals** über eine Shell.
- Exit-Code ≠ 0 → Fehler mit dem 7-Zip-Ausgabetext (der Text enthält keine
  Pfade außerhalb des Ziels, ist also unbedenklich fürs Log).

**Suchreihenfolge im Detail:**

1. `process.resourcesPath/7za.exe` (Produktion, gebündelt)
2. `SYNCVAULT_SEVENZIP_PATH` (Env-Override, dient auch den Tests)
3. `7z`, `7za` auf dem `PATH` (Linux/Dev)
4. `C:\Program Files\7-Zip\7z.exe`, `C:\Program Files (x86)\7-Zip\7z.exe`

Wird nichts gefunden, wirft `createSevenZipArchive` einen
`SevenZipNotFoundError`. **Kein Fallback auf ZIP.** Der bisherige stille
Fallback in `pack.ts:68` (`const format = options.format === '7z' ? 'zip' : …`)
entfällt ersatzlos: ein Backup-Werkzeug, das heimlich das Format wechselt,
ist genau die stille Fehlfunktion, die die Stabilitätsregeln des Projekts
verbieten. Die Fehlermeldung nennt die Abhilfe („Format ZIP wählen").

Die bestehende `PackFormat`-Behandlung von `tar.gz` / `tar.bz2` bleibt
unberührt, inklusive der FUNC-M-07-Eigenheit (`tar.bz2` schreibt Brotli
als `.tar.br`).

### 4.4 `packages/core/src/workflow/operations/backup.ts`

```ts
export type BackupKind = 'archive' | 'directory';

export interface BackupOptions {
  destDir: string;
  nameTemplate: string;
  packed: boolean;
  format: '7z' | 'zip' | 'tar.gz';
  sourceRoots: string[]; // die Pfade der Vorgänger-source-Steps
  now: Date; // injiziert, damit Tests deterministisch sind
}

export interface BackupResult {
  path: string;
  kind: BackupKind;
  namePrefix: string;
  size: number;
}

export interface BackupIoContext {
  /** Wird für jede gepackte/kopierte Datei aufgerufen (Fortschritt + Log). */
  onFile?: (absolutePath: string, index: number, total: number) => void;
  /** Pro-Datei-Fehler; gibt `true` zurück, wenn weitergemacht werden soll. */
  onFileError: (absolutePath: string, err: unknown) => boolean;
  /** Abbruch an Dateigrenzen, analog zur STABILITY-H1-Regel im SyncExecutor. */
  signal?: AbortSignal;
}

export async function createBackup(
  inputPaths: string[],
  options: BackupOptions,
  ctx: BackupIoContext,
): Promise<BackupArtifactResult>;
```

**Gruppierung.** Jede Eingabedatei wird der längsten passenden
`sourceRoots`-Wurzel zugeordnet; ihr Archiv- bzw. Ordnername ist
`<basename(root)>/<relativer Pfad zur Wurzel>`. Tragen zwei Wurzeln denselben
Basename (`c:\projekte\data` und `d:\alt\data`), bekommt die zweite in der
Reihenfolge der `sourceRoots` das Suffix `_2`. Passt eine Datei zu keiner
Wurzel — sollte nicht vorkommen, wäre aber ein Executor-Bug — landet sie
unter `_unzugeordnet/` statt lautlos zu verschwinden.

Das ist neu: die heutigen `pack`- und `destination`-Branches
(`workflow-executor.ts:449`, `:549`) rufen `packFiles` bzw. `copyFiles`
**ohne** `sourceRoot` auf, wodurch alle Dateien flach nach Basename landen.

**Gepackt.** Geschrieben wird nach `<destDir>/.<name>.<ext>.tmp`, danach
`fs.rename` auf den Zielnamen. Eine volllaufende Platte oder ein Absturz
hinterlässt so nie ein halbes Archiv, das wie eine gültige Sicherung
aussieht. Beim Start eines Laufs werden verwaiste `.tmp`-Dateien desselben
Musters entfernt.

**Ungepackt.** Kopiert nach `<destDir>/<name>/<gruppe>/<rel>` über
`copyFiles(..., sourceRoot, { overwrite: false })`. Der Lauf-Ordner ist neu
und leer, Kollisionen können also nur bei einem Bug entstehen — dann
scheitert `COPYFILE_EXCL` laut (`copy.ts:46`). Bricht das Kopieren ab, wird
der unvollständige Lauf-Ordner entfernt und **nichts** ins Ledger
geschrieben; eine halbe Sicherung darf nicht als eine der drei aufgehobenen
zählen.

### 4.5 `packages/core/src/workflow/operations/retention.ts`

```ts
export interface RetentionDecision {
  path: string;
  action: 'delete' | 'keep' | 'skip-missing' | 'skip-guard';
  reason?: string;
}

/** Rein: entscheidet, berührt keine Platte. */
export function planRetention(
  rows: BackupArtifact[],
  keepCount: number,
  guards: RetentionGuards,
): RetentionDecision[];
```

Die Entscheidungslogik ist von der Ausführung getrennt, damit jeder Wächter
einzeln und ohne Dateisystem getestet werden kann. Details in §6.

### 4.6 Ledger: `backup_artifacts`

Neue Migration `V9_MIGRATIONS` in `packages/core/src/db/database.ts`
(aktueller Höchststand ist 8, `database.ts:230`), plus
`packages/core/src/db/repositories/backup-artifact-repository.ts` nach dem
bestehenden Repository-Muster.

```sql
CREATE TABLE IF NOT EXISTS backup_artifacts (
  id           TEXT PRIMARY KEY,
  workflow_id  TEXT NOT NULL,
  run_id       TEXT NOT NULL,
  path         TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK(kind IN ('archive','directory')),
  name_prefix  TEXT NOT NULL,
  dest_dir     TEXT NOT NULL,
  size         INTEGER NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_backup_artifacts_wf_created
  ON backup_artifacts(workflow_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_backup_artifacts_path
  ON backup_artifacts(path);
```

- `dest_dir` wird mitgeschrieben statt zur Laufzeit aus der Step-Config
  gelesen. Ändert jemand das Ziel eines bestehenden Jobs, dürfen die alten
  Artefakte am alten Ort nicht plötzlich unter den Wächter des neuen Ziels
  fallen.
- Der eindeutige Index auf `path` verhindert doppelte Zeilen für denselben
  Pfad — der Zustand, in dem der Retention-Zähler falsch zählen würde.
- **Kein** Fremdschlüssel auf `workflows` mit `ON DELETE CASCADE`: wird ein
  Job gelöscht, sollen seine Sicherungen auf der Platte liegen bleiben.
  Verwaiste Zeilen sind harmlos, verlorene Sicherungen nicht. Aufgeräumt
  werden sie über `deleteByWorkflowId`, das der Job-Löschpfad _bewusst_
  nicht aufruft.

Repository-Methoden:

```ts
insert(a: BackupArtifact): void;
listByWorkflow(workflowId: string): BackupArtifact[];   // created_at DESC
findByPath(path: string): BackupArtifact | null;
deleteById(id: string): void;
deleteByWorkflowId(workflowId: string): number;
```

## 5. Schema, Executor, UI — die 7-Datei-Checkliste

Zwei neue Step-Typen, jeweils die vollständige Checkliste aus
`docs/patterns.md:160`:

1. **`workflow-types.ts`** — `WorkflowStepType` um `'backup'` und
   `'retention'` erweitern.
2. **`workflow-schemas.ts`** — zwei `.strict()`-Mitglieder in der
   diskriminierten Union:

```ts
const BackupConfigSchema = z
  .object({
    destDir: OptionalSafePathSchema,
    nameTemplate: z.string().min(1).max(200),
    packed: z.boolean().default(true),
    format: z.enum(['7z', 'zip', 'tar.gz']).default('7z'),
  })
  .strict();

const RetentionConfigSchema = z
  .object({
    destDir: OptionalSafePathSchema,
    keepCount: z.number().int().min(0).max(999).default(0), // 0 = unbegrenzt
  })
  .strict();
```

`nameTemplate` wird zusätzlich per `.refine(assertValidNameTemplate)`
geprüft, damit ein `..\..\` oder ein `:` schon an der 400er-Grenze
scheitert und nicht erst im Executor. 3. **`workflow-executor.ts`** — zwei `case`-Zweige. `backup` ermittelt
seine `sourceRoots` aus den Vorgänger-`source`-Steps (der Executor hat
`workflow` in `executeStep` bereits im Zugriff, vgl. `resolveDestPath`,
`:327`), validiert `destDir` und alle Eingaben über `this.safe` /
`this.safeAll` wie jeder andere schreibende Zweig, und schreibt nach
Erfolg die Ledger-Zeile. `retention` ruft `planRetention` und führt die
`delete`-Entscheidungen aus. 4. **`pipeline/types.ts`** — `ActionType` um `'backup-action'`,
`'retention-action'`. 5. **`pipeline/node-registry.ts`** — zwei `NodeDefinition`s.
`backup-action`: `validPredecessors: ['source', 'action']`,
`validSuccessors: ['action']`. `retention-action`:
`validPredecessors: ['action']`, `validSuccessors: []`. 6. **`pipeline/compiler.ts`** — Einträge in `mapNodeTypeToStepType`
(`:643`) und der zugehörige `case` (`:465`). 7. **`pipeline/templates.ts`** — keine Änderung nötig; kein bestehendes
Template nutzt die neuen Typen.

Dazu alle fünf Locale-Dateien
(`packages/app/src/renderer/i18n/locales/{de,en,it,fr,es}.json`).

### Executor braucht DB-Zugriff

`WorkflowExecutor` nimmt heute nur `allowedRoots` entgegen
(`workflow-executor.ts:70`). Neu:

```ts
constructor(
  private readonly allowedRoots?: string[],
  private readonly backupArtifacts?: BackupArtifactRepository,
) { super(); }
```

Die einzige Konstruktionsstelle ist `sync-engine-service.ts:457`
(`new WorkflowExecutor(allowedRoots)`) und bekommt
`this.repos.backupArtifacts` als zweites Argument.

Fehlt das Repository, legt `backup` weiterhin Sicherungen an, aber
`retention` **verweigert jede Löschung** und schreibt eine Warnung ins
Job-Log. Der sichere Ausfall: lieber eine volle Platte als eine Löschung
ohne Buchführung.

## 6. Der Löschpfad

Der riskanteste Teil der Änderung. Ein Pfad wird nur gelöscht, wenn **alle
fünf** Bedingungen halten:

| #   | Wächter                                                                                                                   | Verhindert                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| 1   | Es existiert eine Ledger-Zeile mit dieser `workflow_id`.                                                                  | Löschen von allem, was SyncVault nicht selbst angelegt hat.               |
| 2   | `resolveSafePath(pfad)` liegt innerhalb von `resolveSafePath(row.dest_dir)`, verglichen auf normalisierten Pfadsegmenten. | Symlink- oder `..`-Ausbruch aus dem Zielordner.                           |
| 3   | `basename(pfad)` beginnt mit `row.name_prefix`.                                                                           | Fremde Dateien im Zielordner, auch wenn eine Ledger-Zeile beschädigt ist. |
| 4   | Die Zeile ist nicht unter den `keepCount` neuesten (`created_at DESC`).                                                   | Löschen einer noch benötigten Sicherung.                                  |
| 5   | Der Pfad existiert noch und sein Typ passt zu `kind`.                                                                     | Löschen eines Ordners, wo eine Datei erwartet wurde (und umgekehrt).      |

Fällt einer durch, ist die Entscheidung `skip-guard` mit Begründung, es geht
eine Warnung ins Job-Log und es wird **nichts gelöscht**. Fehlt die Datei
bereits (Bedingung 5 negativ, sonst alles grün), ist die Entscheidung
`skip-missing`: die Ledger-Zeile wird entfernt, sonst passiert nichts.

`keepCount: 0` bedeutet unbegrenzt — `planRetention` gibt dann für jede
Zeile `keep` zurück und fasst nichts an.

Gelöscht wird mit `fs.rm(pfad, { recursive: kind === 'directory', force: false })`.
Erst nach erfolgreichem Löschen fällt die Ledger-Zeile. Scheitert das
Löschen (Datei in Benutzung, Rechte), bleibt die Zeile stehen und der
nächste Lauf versucht es erneut.

Retention-Löschungen gehen **nicht** in die Undo-Tabelle. Die Undo-Liste ist
für unerwartete Verluste in einem Sync gedacht; das Wegräumen einer alten
Sicherung ist die angeforderte, angekündigte Funktion, und eine Kopie
anzulegen würde den Zweck (Platz freigeben) aufheben.

## 7. Bündelung von 7-Zip

`packages/app/electron-builder.yml` bekommt einen bisher nicht vorhandenen
`extraResources`-Block:

```yaml
extraResources:
  - from: resources/7zip/${os}/
    to: .
    filter: ['**/*']
```

- Windows: `7za.exe` (7-Zip Standalone Console, ~1,2 MB).
- Linux: keine Datei; `findSevenZip` greift auf `7z`/`7za` vom `PATH`
  zurück (auf Debian/Ubuntu `p7zip-full`). Fehlt es, scheitert ein
  7z-Sicherungsjob laut — ZIP und tar.gz funktionieren weiterhin ohne
  externes Werkzeug.
- Lizenz: 7-Zip steht unter der LGPL (die `.7z`-Kompression selbst ist
  gemeinfrei). Die Lizenzdatei kommt nach `resources/7zip/` und wird in der
  Drittanbieter-Liste des Repos ergänzt.
- Die Binärdatei wird nicht ins Git-Repo eingecheckt. `scripts/fetch-7zip.mjs`
  lädt sie mit geprüfter SHA-256-Summe vor dem Build; `npm run dist` ruft das
  Skript über den bestehenden `predist`-Hook auf. Der Build scheitert bei
  falscher Prüfsumme.
- `check-bundle-size.mjs` misst gzip-Budgets der Renderer-Bundles und ist von
  einer Resource-Datei nicht betroffen.

## 8. Benutzeroberfläche

`SimpleJobBuilderPage.tsx` + `simple-job-mapping.ts`.

**Modus.** `SimpleMode` wird von `'copy' | 'mirror' | 'two-way' | 'zip'` zu
`'copy' | 'mirror' | 'two-way' | 'backup'`. Die Kachel „Zip-Backup" heißt
künftig „Sicherung". Das Template `SIMPLE_TEMPLATES` (`id: 'zip'`) wird zu
`id: 'backup'` mit `apply: { mode: 'backup', when: 'schedule' }`.

**Neue Formularfelder**, nur bei `mode === 'backup'` sichtbar:

| Feld            | Steuerelement                            | Vorgabe                 |
| --------------- | ---------------------------------------- | ----------------------- |
| Format          | **eine** Auswahlliste mit vier Einträgen | `7z`                    |
| Namensmuster    | Text mit Token-Hilfe                     | `<jobname>_%YYYY%MM%DD` |
| Anzahl behalten | Zahl, 0 = unbegrenzt                     | `3`                     |

Die vier Format-Einträge bilden auf die _zwei_ Config-Felder ab — der
Benutzer trifft eine Entscheidung, nicht zwei:

| Auswahl            | `packed` | `format`    |
| ------------------ | -------- | ----------- |
| 7-Zip (`.7z`)      | `true`   | `7z`        |
| ZIP (`.zip`)       | `true`   | `zip`       |
| tar.gz             | `true`   | `tar.gz`    |
| Ungepackt (Ordner) | `false`  | (ignoriert) |

Das Namensmuster wird vorbelegt, sobald der Benutzer den Job benennt,
solange er es nicht selbst angefasst hat.

**Vorschauzeile**, live unter den Feldern:

> Nächste Sicherung: `d:\sicherung\meinesicherung_20260905.7z`
> · danach werden 3 behalten

Das ist der Kern der „Easy to use"-Anforderung: der Benutzer sieht das
Ergebnis seines Musters, bevor er speichert, und muss `%YYYY` nicht raten.
Die Vorschau nutzt dieselbe `expandNameTemplate`-Funktion wie der Executor,
nicht eine zweite Implementierung im Renderer.

**Validierung** in `validateSimpleForm`: Muster nicht leer und
`assertValidNameTemplate` bestanden; `keepCount` zwischen 0 und 999; Ziel
liegt nicht innerhalb einer der Quellen (sonst sichert der zweite Lauf die
Sicherung des ersten mit).

**Kompilierung** in `buildJobPayload`: der `mode === 'zip'`-Zweig
(`simple-job-mapping.ts:120`) wird zum `backup`-Zweig und erzeugt statt
`pack` + `destination` nun `backup-1` + `retention-1`, verbunden mit
`condition: 'on-success'`.

**Rücklesen.** `jobToSimpleForm` behandelt heute nur `Job`-Zeilen, nicht
Workflows; ein `workflowToSimpleForm` kommt hinzu. Ein gespeicherter alter
Zip-Workflow (`source…` → `pack` → `destination`) liest sich als Sicherung
mit `packed: true`, `format: 'zip'`, `keepCount: 0` und dem alten
`outputName` als Literal-Muster. Er läuft unverändert weiter: der
`pack`-Step bleibt in der Union und im Executor, er ist nur nicht mehr das,
was der einfache Builder neu erzeugt.

## 9. Fehlerbehandlung

| Fall                                           | Verhalten                                                                                                                             |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 7-Zip nicht gefunden                           | Lauf schlägt fehl, `SEVENZIP_NOT_FOUND`, Meldung nennt „Format ZIP wählen". Kein Formatwechsel.                                       |
| Zielordner nicht erreichbar (Netzlaufwerk weg) | Lauf schlägt fehl, bevor gepackt wird. Kein Ledger-Eintrag, kein Aufräumen.                                                           |
| Platte voll beim Packen                        | `.tmp` wird entfernt, Lauf schlägt fehl, kein Ledger-Eintrag.                                                                         |
| Einzelne Quelldatei nicht lesbar               | Pro-Datei-Fehler ins Log, Sicherung läuft weiter — konsistent mit der Projektregel „Per-file errors should not abort the entire job". |
| Retention kann nicht löschen                   | Warnung ins Log, Ledger-Zeile bleibt, nächster Lauf versucht erneut. Der `retention`-Step meldet **trotzdem Erfolg** (siehe unten).   |
| Kein Repository im Executor                    | `retention` löscht nichts, Warnung ins Log.                                                                                           |
| Namenszähler über 999                          | Lauf schlägt fehl mit klarer Meldung.                                                                                                 |

**Der `retention`-Step scheitert nie.** `WorkflowExecutor.execute` bildet
den Gesamterfolg als `results.every(r => r.success)`
(`workflow-executor.ts:105`). Würde ein blockiertes Löschen den Step
scheitern lassen, wäre eine erfolgreiche Sicherung als fehlgeschlagener
Lauf gemeldet — falsch und irreführend. Der Step gibt daher immer Erfolg
zurück und meldet Wächter-Verstöße und Löschfehler über `step:log` auf
`warn`- bzw. `error`-Ebene. Laut, aber nicht als Fehlschlag der Sicherung.

Die Fehlermeldungen folgen dem bestehenden `setErrorHandler`-Vertrag aus
`server.ts`: nach außen nur `code`, keine absoluten Pfade aus
`ErrnoException.message`.

## 10. Tests

Spezifikationen zuerst, in dieser Reihenfolge.

**Unit (`packages/core`)**

- `backup-name.spec.ts` (Muster-Teil) — jedes Token einzeln, Null-Polsterung,
  Jahreswechsel, Muster ohne Token, leeres Muster, jedes verbotene Zeichen,
  reservierte Gerätenamen, `nameTemplatePrefix` mit und ohne Token.
- `backup-name.spec.ts` (Zähler-Teil) — freier Name; belegt auf Platte → `_2`; belegt
  nur im Ledger → `_2`; Lücke wird nicht recycelt; Abbruch bei 999.
- `retention.spec.ts` — **ein Test pro Wächter aus §6**, jeder in der
  Variante „hält" und „fällt durch". Explizit: eine fremde Datei mit
  ähnlichem Namen im Zielordner wird nie zur Löschung vorgeschlagen;
  `keepCount: 0` schlägt nichts vor; eine Zeile, deren Pfad außerhalb von
  `dest_dir` liegt, ergibt `skip-guard`.
- `sevenzip.spec.ts` — Suchreihenfolge mit gefälschtem Dateisystem;
  `SevenZipNotFoundError` statt Fallback; Listendatei-Kodierung.
- `backup.spec.ts` — Gruppierung nach längster Wurzel; gleichnamige Wurzeln
  → `_2`; Datei ohne Wurzel → `_unzugeordnet`; `.tmp`-Umbenennung; Abbruch
  räumt auf und schreibt nichts ins Ledger.
- `backup-artifact-repository.spec.ts` — Einfügen/Listen/Löschen,
  Sortierung `created_at DESC`, eindeutiger Index auf `path`.
- `database.spec.ts` — Migration 8 → 9 auf einer bestehenden DB.

**Schema / Service**

- `workflow-schemas.spec.ts` — beide neuen Typen akzeptiert; unbekannter
  Key → Fehler; `nameTemplate` mit `..\` → Fehler; `keepCount: 1000` →
  Fehler.
- `workflow-routes.spec.ts` — POST mit Sicherungs-Workflow → 201; mit
  ungültigem Muster → 400; `GET /api/workflows/:id/backups` liefert die
  Ledger-Zeilen absteigend, klemmt `limit`, verlangt Auth, und setzt
  `exists: false` für eine von Hand gelöschte Sicherung.

**Renderer**

- `simple-job-mapping.spec.ts` — Formular → DAG mit `on-success`-Kante;
  Rückweg für einen alten Zip-Workflow; Validierungsfälle.
- Liste „Letzte Sicherungen" — Sortierung, fehlende Datei wird als solche
  ausgewiesen, Einträge jenseits von `keepCount` sind markiert, leerer
  Zustand vor dem ersten Lauf.
- `SimpleJobBuilderPage.spec.tsx` — Felder erscheinen nur im
  Sicherungs-Modus; Vorschauzeile aktualisiert sich; Tastaturbedienbarkeit
  und ARIA-Beschriftung der neuen Felder.

**Real-Sync e2e — `packages/app/e2e/tests/17-backup-action.spec.ts`**

Nicht verhandelbar (Stabilitätsregel „Real-sync e2e tests are
non-negotiable"). Über `real-sync-helper.ts`, mit Prüfung **gegen das
Dateisystem**, nicht gegen Statuscodes:

1. Zwei echte Temp-Quellen mit je einem Unterordner; Job über die
   Oberfläche anlegen, starten. Prüfen: Archiv existiert, heißt exakt
   `<name>_<heute>.7z`, und enthält beide Gruppenebenen (Entpacken und
   Baum vergleichen).
2. Ungepackte Variante: Lauf-Ordner mit `a/` und `b/` und identischem
   Inhalt der Quellen.
3. Retention: vier Läufe mit `keepCount: 3` und gestellten Daten → genau
   drei Artefakte, das älteste fehlt, die drei neuesten sind unversehrt.
4. Fremde Datei `urlaubsfotos.7z` und Datei `meinesicherung_fremd.7z` im
   Zielordner überleben alle vier Läufe.
5. Zweiter Lauf am selben Tag → `_2`, erste Datei unverändert (Größe und
   mtime).
6. Fehlgeschlagener Lauf (Ziel während des Laufs entzogen) → keine
   Löschung, alle vorhandenen Sicherungen unversehrt.
7. Nach den vier Läufen zeigt „Letzte Sicherungen" genau drei Einträge,
   deren Dateinamen mit den Dateien auf der Platte übereinstimmen.

**Gate:** `npm run ci:local` vollständig grün vor jedem Commit, gemäß der
Local-First-CI-Regel. Kein Push zum „CI anstoßen".

## 11. Reihenfolge der Umsetzung

Jede Stufe endet grün und ist für sich sinnvoll:

1. `backup-name.ts` (Muster + Zähler) + Specs (rein, kein I/O).
2. Migration V9 + `BackupArtifactRepository` + Specs.
3. `retention.ts` (`planRetention`, rein) + Specs — der Löschpfad ist
   vollständig getestet, bevor irgendetwas löschen kann.
4. `sevenzip.ts` + Specs; stiller Fallback in `pack.ts` entfernt.
5. `backup.ts` + Specs.
6. Schema + Executor-Zweige + Repository-Injektion + Specs.
7. Pipeline-Registry / Compiler / Typen (Checkliste-Punkte 4–6).
8. `simple-job-mapping.ts` + `SimpleJobBuilderPage.tsx` + Specs + fünf
   Locales.
9. `electron-builder.yml` + `scripts/fetch-7zip.mjs`.
10. `GET /api/workflows/:id/backups` + Liste „Letzte Sicherungen" im
    Job-Detail (§12) + Specs + Locale-Keys.
11. e2e `17-backup-action.spec.ts`.
12. Doku: `CLAUDE.md` (neue Stabilitätsregel zum Löschpfad),
    `docs/patterns.md`, `planung/status-and-backlog.md`.

## 12. Lauf-Historie

Sicherungen laufen als Workflow, und Workflow-Läufe schreiben keine
`runs`-Zeile: `runWorkflow` (`sync-engine-service.ts:430`) hält im Kommentar
fest „Workflow runs are tracked via logs only (no FK to jobs table)", und
die `runs`-Tabelle referenziert `jobs(id)` ohne `workflow_id`-Spalte
(`database.ts:22`). Ein 03:00-Uhr-Lauf erscheint daher weder im Dashboard
noch unter `GET /api/runs`.

**Entscheidung: die Historie kommt aus dem Ledger.** Die
`backup_artifacts`-Tabelle führt Pfad, Größe, Art und Zeitstempel jeder
Sicherung ohnehin — sie ist bereits die Wahrheit darüber, was existiert.
Statt das `runs`-Schema für alle Workflows umzubauen, wird sie sichtbar
gemacht.

**Route.** `GET /api/workflows/:id/backups` in `workflow-routes.ts`, hinter
demselben Bearer-Auth-Hook wie alles andere. Antwort ist die Ledger-Liste
für diese `workflow_id`, `created_at DESC`, mit `limit`-Klemmung auf
`MAX_PAGE_LIMIT` wie jeder andere Paginierungs-Handler. Jede Zeile trägt
zusätzlich ein zur Laufzeit ermitteltes `exists`-Flag, damit eine von Hand
gelöschte Sicherung als solche erkennbar ist statt als Karteileiche.

**Oberfläche.** Eine Liste „Letzte Sicherungen" im Job-Detail der
Sicherungs-Jobs: Zeitpunkt, Dateiname, Größe, und ob die Datei noch da ist.
Die Einträge jenseits von `keepCount` sind als „wird beim nächsten Lauf
entfernt" markiert — der Benutzer sieht die Retention voraus, statt sie
nachträglich zu bemerken.

**Grenze, offen benannt.** Im Ledger steht nur, was _entstanden_ ist. Ein
Lauf, der beim Packen scheitert, hinterlässt dort nichts und taucht in
dieser Liste nicht auf. Sichtbar ist er über `step:log` und in der
Logdatei. Die vollständige Historie inklusive Fehlschläge bräuchte eine
`workflow_id`-Spalte in `runs` (Migration nach dem Tabellen-Neubau-Muster
von V3/V4/V5, plus `RunRepository`, `run-routes`, Dashboard, Logs-Seite).
Das gilt für alle Workflows, nicht nur für Sicherungen, ist deutlich
größer als dieses Feature und geht als eigener Eintrag nach
`planung/status-and-backlog.md`.
