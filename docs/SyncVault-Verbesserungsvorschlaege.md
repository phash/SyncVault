# SyncVault 0.11.2 – Verbesserungsvorschläge aus einer echten Installation

> Bericht zum Stand 0.11.2. Registrierte Netzwerkfreigaben gibt es seit 0.12.0; der Text
> beschreibt den damaligen Stand.

Umgebung: Windows Server 2019 Essentials (Domänencontroller), Arztpraxis.
Ziel: zwei Ordner nachts um 01:00 auf ein NAS (`\\192.168.178.44\backup`, SMB, Arbeitsgruppe,
eigener NAS-Benutzer) sichern, **als Dienst ohne angemeldeten Benutzer**.
Ergebnis: mit SyncVault als Dienst ist das so nicht möglich. Die Punkte sind nach Wichtigkeit geordnet.

---

## 1. Kritisch: Netzwerkfreigaben (SMB/UNC) als Ziel fehlen

- `LocalLocationSchema` lehnt UNC-Pfade ausdrücklich ab („Rejects UNC paths“). Es gibt nur `local`, `ftp` und `sftp`.
- Im Desktop-Betrieb klappt das nur zufällig über ein verbundenes Laufwerk (`M:`). Der Dienst sieht dieses
  Laufwerk aber nicht, weil Laufwerksbuchstaben pro Anmeldesitzung gelten.
- **Folge:** Das häufigste Backup-Ziel in kleinen Büros und Praxen (NAS per SMB) funktioniert als Dienst nicht.
- **Vorschlag:** Neuer Location-Typ `smb`:
  `{ type: 'smb', path: '\\\\host\\share\\sub', username?, password?, domain? }`
  - Der Dienst verbindet sich vor jedem Lauf mit `WNetAddConnection2` (ohne Laufwerksbuchstaben) und trennt danach.
  - Zugangsdaten verschlüsselt speichern (DPAPI, Geltungsbereich Rechner oder Dienstkonto), nie im Klartext in der Datenbank oder in Exporten.
  - Ohne Zugangsdaten: unter der Identität des Dienstes verbinden (Computerkonto).
  - UNC-Pfade weiterhin auf Pfad-Traversal prüfen, aber nicht pauschal verbieten.

## 2. Kritisch: Dienstkonto kann nicht auf das Netzwerk zugreifen und ist nicht konfigurierbar

- `service install` richtet immer `NT SERVICE\syncvault.exe` ein (virtuelles Konto). Im Netzwerk tritt es als
  Computerkonto auf. Ein NAS in einer Arbeitsgruppe lehnt das ab („Zugriff verweigert“).
- Es gibt keine Option für ein eigenes Konto (`logOnAs.account: null`). Nur `--force` erwähnt
  „custom service account“, ohne dass es eine dokumentierte Möglichkeit gibt, eines zu setzen.
- **Vorschlag:**
  - `service install --account <DOMÄNE\Benutzer>`, Passwort aus einer sicheren Eingabe oder aus stdin, nie als Kommandozeilenargument.
    Das Recht „Als Dienst anmelden“ automatisch vergeben.
  - Alternativ (besser, siehe Punkt 1): Zugangsdaten pro Ziel, dann reicht das virtuelle Konto.
  - Vor dem Speichern eines Jobs testen, ob das **Dienstkonto** Quelle und Ziel erreicht (nicht der Benutzer der GUI),
    und eine verständliche Meldung ausgeben.

## 3. Wichtig: Der Installer installiert den Dienst nicht

- Nach der Installation läuft nur die Desktop-App. Jobs laufen nur, solange jemand angemeldet ist und die App geöffnet hat.
  Das fällt erst auf, wenn ein Backup ausbleibt.
- **Vorschlag:** Im Installer eine Auswahl „Als Windows-Dienst installieren (empfohlen für Server)“,
  mit Erhöhung der Rechte. Auf Windows Server standardmäßig aktiviert.
  Die Desktop-App zeigt dauerhaft einen Hinweis „Backups laufen nur, solange diese App geöffnet ist“, solange kein Dienst installiert ist.

## 4. Wichtig: Jobs werden beim Wechsel Desktop → Dienst nicht übernommen

- Desktop-App und Dienst haben getrennte Datenbanken. Nach `service install` hat der Dienst **0 Jobs**,
  die Jobs der App bleiben unbemerkt in `%APPDATA%\@syncvault\app\syncvault.db` liegen.
- Die Desktop-App belegt Port 7432. Die Installation sollte prüfen, ob die App noch läuft, und sie sauber beenden.
- **Vorschlag:** `service install` fragt nach „Vorhandene Jobs der Desktop-App übernehmen? (j/n)“ oder bietet `--migrate-desktop-jobs` an.
  Das Koppeln (`service pair`) für den installierenden Benutzer automatisch erledigen.

## 5. Wichtig: Kommandozeile kann Jobs weder anlegen noch löschen

- Es gibt `list`, `run`, `export` und `import`, aber kein `job add`, `job remove`, `job edit` oder `job enable/disable`.
  Löschen ist nur über die GUI möglich, Anlegen nur über eine selbst gebaute JSON-Datei für `import`.
- **Vorschlag:** `syncvault job add --name … --source … --dest … --cron "0 1 * * *" --type sync-one`,
  `job remove <id|name>`, `job set <id> --enabled false`, und `import --replace` (vorhandene Jobs ersetzen).

## 6. Wichtig: Platz auf dem Ziel und Aufbewahrung

- Ein Workflow hat täglich eine Vollkopie (~130 GB) nach `M:\vaultBackup\<datum>_t2backup` geschrieben, ohne alte Kopien zu löschen.
  Nach etwa einer Woche war das NAS voll: `ENOSPC: no space left on device`, und das Backup schlug fehl.
- **Vorschlag:**
  - Aufbewahrungsregel pro Job oder Workflow (zum Beispiel „letzte N Versionen behalten“ oder „N Tage“).
  - Vor dem Lauf den freien Platz gegen die erwartete Größe prüfen und rechtzeitig warnen.
  - Fehlgeschlagene Läufe aktiv melden (E-Mail oder Windows-Ereignisprotokoll), nicht nur in `error-*.log`.

## 7. Mittel: Irreführende Fehlermeldungen

- `syncvault list` ohne installierten Dienst meldet: „Not authorised … Run this command from an elevated prompt“,
  obwohl die Shell bereits erhöht war. Die eigentliche Ursache war, dass kein Dienst installiert ist.
  → Zuerst prüfen, ob der Dienst existiert, und das klar sagen.
- `syncvault status` liefert nur „No status data received.“ → Lieber anzeigen: wer antwortet auf Port 7432
  (Desktop-App oder Dienst), wie viele Jobs es gibt, wann der letzte und der nächste Lauf ist.

## 8. Mittel: `service grant` vergibt zu viele Rechte

- `service grant E:\T2medBackup` vergibt **Ändern** an `NT SERVICE\syncvault.exe`. Für eine Quelle in einem
  Einweg-Backup reichen **Lesen und Ausführen**.
- **Vorschlag:** Abhängig von der Rolle des Ordners im Job vergeben: Quelle bei `backup` und `sync-one` nur lesend,
  Ziel ändernd. Oder `grant --read-only`.

## 9. Kleinigkeiten

- `service install` gibt ein Debug-Objekt aus (`loc: 'winsw.js ~line 77', xml: [...]`). Das ist für Anwender verwirrend.
- `SyncVault.exe` ist eine GUI-Anwendung. Mit `ELECTRON_RUN_AS_NODE` direkt aus PowerShell aufgerufen geht die Ausgabe verloren,
  nur über `syncvault.cmd` bzw. `cmd /c` funktioniert sie. Den Installationsordner optional in PATH aufnehmen.
- `workingdirectory` des Dienstes ist `C:\Users\Administrator`, also das Profil des Installierenden. Besser wäre `C:\ProgramData\SyncVault`.
- Das Dateiformat für `import` ist nicht dokumentiert. Pflichtfelder wie `filters`, `options` und `createdAt` erfährt man nur aus dem Quellcode.
  Ein Beispiel in `syncvault import --help` oder in der Dokumentation würde helfen.
