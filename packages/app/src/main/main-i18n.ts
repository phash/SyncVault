// ---------------------------------------------------------------------------
// SyncVault — main-process string table (APP-29)
// ---------------------------------------------------------------------------
// The renderer's i18next bundle is not available in the Electron main process,
// yet the main process owns a few user-visible strings: the tray menu, native
// confirmation dialogs and the "service failed to start" error box. Before
// this table the tray was English-only and the error box German-only.
//
// Kept deliberately tiny and dependency-free. The language comes from a
// provider set by electron-main (persisted `language` setting first, OS
// locale second) so this module never touches the DB itself.
// ---------------------------------------------------------------------------

export const MAIN_LOCALES = ['de', 'en', 'it', 'fr', 'es'] as const;
export type MainLocale = (typeof MAIN_LOCALES)[number];

const DE = {
  'tray.showHide': 'Anzeigen / Ausblenden',
  'tray.status': 'Status: {status}',
  'tray.statusIdle': 'Bereit',
  'tray.statusRunning': 'Synchronisiert…',
  'tray.statusPaused': 'Pausiert – automatische Läufe warten',
  'tray.statusPausedNamed': '„{name}“ pausiert – automatische Läufe warten',
  'tray.statusError': 'Letzter Lauf mit Problemen – Verlauf in SyncVault ansehen',
  'tray.statusErrorNamed': 'Probleme bei „{name}“ – Verlauf in SyncVault ansehen',
  'tray.statusErrorNamedMore':
    'Probleme bei „{name}“ und {count} weiteren – Verlauf in SyncVault ansehen',
  'tray.quit': 'Beenden',
  'tray.tooltip': 'SyncVault – {status}',
  'notify.errorTitle': 'SyncVault: „{name}“ ist fehlgeschlagen',
  'notify.warningTitle': 'SyncVault: „{name}“ endete mit Warnungen',
  'notify.errorTitleUnnamed': 'SyncVault: Ein Lauf ist fehlgeschlagen',
  'notify.warningTitleUnnamed': 'SyncVault: Ein Lauf endete mit Warnungen',
  'notify.body': 'Klicken Sie hier, um im Verlauf nachzusehen, was passiert ist.',
  'serviceError.title': 'SyncVault – Hintergrunddienst-Fehler',
  'serviceError.body':
    'Der Hintergrunddienst von SyncVault konnte nicht gestartet werden.\n\n{error}\n\nDetails: {logPath}',
  'common.unknownError': 'Unbekannter Fehler',
  'common.cancel': 'Abbrechen',
  'confirm.quitTitle': 'SyncVault beenden?',
  'confirm.quitMessageOne': 'Ein Job läuft gerade.',
  'confirm.quitMessageMany': '{count} Jobs laufen gerade.',
  'confirm.quitDetail':
    'Laufende Jobs werden nach der aktuellen Datei abgebrochen. Eine Sicherung, die gerade erstellt wird, wird verworfen und erst beim nächsten Lauf neu erstellt – Jobs ohne Zeitplan müssen Sie dann selbst wieder starten.',
  'confirm.quitAction': 'Trotzdem beenden',
  'confirm.installTitle': 'Update jetzt installieren?',
  'confirm.installMessageOne': 'Ein Job läuft gerade.',
  'confirm.installMessageMany': '{count} Jobs laufen gerade.',
  'confirm.installDetail':
    'Für die Installation wird SyncVault beendet. Laufende Jobs werden nach der aktuellen Datei abgebrochen. Eine Sicherung, die gerade erstellt wird, wird verworfen und erst beim nächsten Lauf neu erstellt – Jobs ohne Zeitplan müssen Sie dann selbst wieder starten.',
  'confirm.installAction': 'Trotzdem installieren',
  'restore.jobsRunningOne':
    'Die Wiederherstellung wurde nicht gestartet, weil noch ein Job läuft. Warten Sie, bis er fertig ist, oder brechen Sie ihn ab.',
  'restore.jobsRunningMany':
    'Die Wiederherstellung wurde nicht gestartet, weil noch {count} Jobs laufen. Warten Sie, bis sie fertig sind, oder brechen Sie sie ab.',
  'restore.trackingLost':
    'Wiederhergestellt. Die bisherige Datenbank war nicht lesbar, deshalb stammt die Liste Ihrer Sicherungsarchive aus der zurückgespielten Sicherung: Archive, die danach entstanden sind, fehlen darin und werden nicht mehr automatisch aufgeräumt. Prüfen Sie den Zielordner Ihrer Sicherungen und löschen Sie nicht mehr benötigte Archive dort selbst.',
  'restore.startFailed':
    'Die Sicherung wurde zurückgespielt, aber SyncVault konnte damit nicht starten. Die bisherigen Einstellungen sind wieder in Kraft. Bitte eine andere Sicherung wählen.',
  'restore.serviceMode':
    'SyncVault läuft als Windows-Dienst. Die Wiederherstellung hier würde nur die ungenutzte Datenbank dieser App ändern, nicht die des Dienstes. Stellen Sie die Sicherung als Administrator mit „syncvault restore <Sicherung> --service“ wieder her, während der Dienst gestoppt ist.',
  'restore.notSyncVault':
    'Diese Datei ist keine SyncVault-Sicherung. Es wurde nichts geändert. Wählen Sie einen Sicherungsordner, den SyncVault angelegt hat.',
  'restore.schemaTooNew':
    'Diese Sicherung stammt aus einer neueren SyncVault-Version. Es wurde nichts geändert. Aktualisieren Sie SyncVault zuerst und stellen Sie sie dann wieder her.',
  'restore.invalidSource':
    'In diesem Ordner liegt keine SyncVault-Sicherung (syncvault.db), oder er ist eine Netzwerkfreigabe. Es wurde nichts geändert. Wählen Sie den Ordner, den „In Ordner exportieren …“ angelegt hat, oder eine Sicherung aus der Liste.',
  'restore.manifestMismatch':
    'Die Sicherung ist beschädigt oder wurde verändert: Ihre Prüfsumme stimmt nicht mehr. Es wurde nichts geändert. Wählen Sie eine andere Sicherung.',
  'serviceError.portInUse':
    'Port 7432 wird von einem anderen Programm oder einer anderen SyncVault-Instanz belegt. Beenden Sie das andere Programm und starten Sie SyncVault neu.',
  'serviceError.otherSession':
    'SyncVault läuft auf diesem PC bereits in der Sitzung eines anderen Benutzers. Es kann immer nur ein angemeldeter Benutzer SyncVault verwenden. Melden Sie den anderen Benutzer ab – oder richten Sie den Windows-Dienst ein, dann laufen die Sicherungen unabhängig von der Anmeldung.',
  'serviceError.serviceCheckTimeout':
    'Windows hat nicht geantwortet, ob der SyncVault-Dienst eingerichtet ist. Zur Sicherheit wurde kein eigener Hintergrunddienst gestartet. Starten Sie SyncVault neu – bleibt die Meldung, starten Sie den PC neu.',
  'serviceError.dbCorrupt':
    'Die SyncVault-Datenbank ist beschädigt. Bis sie ersetzt ist, laufen keine Synchronisierungen. Die Datei bleibt unverändert erhalten. Spielen Sie eine Konfigurationssicherung zurück.',
  'serviceError.dbUnavailable':
    'Die SyncVault-Datenbank lässt sich gerade nicht öffnen – ein anderes Programm (etwa ein Virenscanner oder eine Sicherungssoftware) hält sie fest, oder der Ordner {folder} ist nicht erreichbar. Die Datei ist nicht beschädigt und bleibt unverändert. Starten Sie SyncVault in ein paar Minuten neu. Bleibt die Meldung, prüfen Sie die Zugriffsrechte für diesen Ordner.',
  'serviceError.dbDiskFull':
    'Auf dem Laufwerk mit dem Ordner {folder} ist kein Platz mehr frei. Die SyncVault-Datenbank bleibt unverändert. Geben Sie auf diesem Laufwerk Speicherplatz frei und starten Sie SyncVault neu.',
  'serviceError.dbReadonly':
    'SyncVault darf die Datenbank im Ordner {folder} nicht ändern (schreibgeschützt oder fehlende Rechte). Die Datei bleibt unverändert. Prüfen Sie die Schreibrechte für diesen Ordner und starten Sie SyncVault neu.',
  'serviceError.dbIo':
    'Beim Lesen oder Schreiben der Datenbank im Ordner {folder} ist ein Laufwerksfehler aufgetreten. Die Datei bleibt unverändert. Prüfen Sie das Laufwerk und starten Sie SyncVault neu.',
  'serviceError.dbTooNew':
    'Die SyncVault-Datenbank stammt von einer neueren SyncVault-Version (Datenbankversion {found}, diese Version kennt bis {supported}). Es wurde nichts geändert. Bitte installieren Sie die neuere SyncVault-Version wieder.',
  'dbRecovery.title': 'SyncVault – Datenbank beschädigt',
  'dbRecovery.message':
    'Die SyncVault-Datenbank ist beschädigt. Bis sie ersetzt ist, laufen keine Synchronisierungen.',
  'dbRecovery.detail':
    'SyncVault kann die letzte Konfigurationssicherung vom {date} zurückspielen – mit den Jobs und Einstellungen von damals. Die beschädigte Datei wird nicht gelöscht, sondern daneben aufbewahrt.',
  'dbRecovery.restore': 'Sicherung zurückspielen',
  'dbRecovery.later': 'Nicht jetzt',
  'dbRecovery.trackingLost':
    'Die bisherige Datenbank war nicht lesbar: Sicherungsarchive, die nach dem {date} entstanden sind, fehlen in der Liste und werden nicht mehr automatisch aufgeräumt. Prüfen Sie den Zielordner Ihrer Sicherungen.',
  'dbRecovery.done':
    'Die Sicherung vom {date} wurde zurückgespielt. SyncVault läuft wieder – prüfen Sie kurz Ihre Jobs.',
  'dbRecovery.failed':
    'Die Sicherung konnte nicht zurückgespielt werden. Es wurde nichts gelöscht.\n\n{error}\n\nDetails: {logPath}',
  'common.ok': 'OK',
  'tray.statusServiceUnreachable': 'Dienst nicht erreichbar – es laufen keine Sicherungen',
  'tray.statusNeedsPairing': 'Nicht mit dem Dienst gekoppelt – SyncVault öffnen',
  'tray.statusStartFailed': 'Hintergrunddienst nicht gestartet – es laufen keine Sicherungen',
  'renderer.failedMessage': 'Das Fenster von SyncVault konnte nicht angezeigt werden.',
  'renderer.failedDetail':
    'Es wurde mehrmals neu geladen, ohne Erfolg. Sicherungen laufen im Hintergrund weiter. Sie können es noch einmal laden oder SyncVault beenden und neu starten.\n\nDetails: {logPath}',
  'renderer.unresponsiveMessage': 'Das Fenster von SyncVault reagiert nicht.',
  'renderer.unresponsiveDetail':
    'Sicherungen laufen im Hintergrund weiter. Sie können warten oder das Fenster neu laden.',
  'renderer.reload': 'Fenster neu laden',
  'renderer.wait': 'Warten',
  'renderer.quit': 'SyncVault beenden',
} as const;

export type MainStringKey = keyof typeof DE;
type StringTable = Record<MainStringKey, string>;

const EN: StringTable = {
  'tray.showHide': 'Show / Hide',
  'tray.status': 'Status: {status}',
  'tray.statusIdle': 'Idle',
  'tray.statusRunning': 'Syncing…',
  'tray.statusPaused': 'Paused – automatic runs are waiting',
  'tray.statusPausedNamed': '"{name}" paused – automatic runs are waiting',
  'tray.statusError': 'Last run had problems – see the history in SyncVault',
  'tray.statusErrorNamed': 'Problems in "{name}" – see the history in SyncVault',
  'tray.statusErrorNamedMore':
    'Problems in "{name}" and {count} more – see the history in SyncVault',
  'tray.quit': 'Quit',
  'tray.tooltip': 'SyncVault – {status}',
  'notify.errorTitle': 'SyncVault: "{name}" failed',
  'notify.warningTitle': 'SyncVault: "{name}" finished with warnings',
  'notify.errorTitleUnnamed': 'SyncVault: A run failed',
  'notify.warningTitleUnnamed': 'SyncVault: A run finished with warnings',
  'notify.body': 'Click here to see in the history what happened.',
  'serviceError.title': 'SyncVault – Service error',
  'serviceError.body':
    'The embedded service could not be started.\n\n{error}\n\nDetails: {logPath}',
  'common.unknownError': 'Unknown error',
  'common.cancel': 'Cancel',
  'confirm.quitTitle': 'Quit SyncVault?',
  'confirm.quitMessageOne': 'One job is running right now.',
  'confirm.quitMessageMany': '{count} jobs are running right now.',
  'confirm.quitDetail':
    'Running jobs stop after the current file. A backup that is being created is discarded and only created again on the next run – jobs without a schedule you then have to start yourself.',
  'confirm.quitAction': 'Quit anyway',
  'confirm.installTitle': 'Install the update now?',
  'confirm.installMessageOne': 'One job is running right now.',
  'confirm.installMessageMany': '{count} jobs are running right now.',
  'confirm.installDetail':
    'SyncVault quits to install the update. Running jobs stop after the current file. A backup that is being created is discarded and only created again on the next run – jobs without a schedule you then have to start yourself.',
  'confirm.installAction': 'Install anyway',
  'restore.jobsRunningOne':
    'The restore was not started because a job is still running. Please wait for it to finish or cancel it.',
  'restore.jobsRunningMany':
    'The restore was not started because {count} jobs are still running. Please wait for them to finish or cancel them.',
  'restore.trackingLost':
    'Restored. The previous database could not be read, so the list of your backup archives comes from the restored backup: archives made after it are missing from it and are no longer cleaned up automatically. Check the destination folder of your backups and delete archives you no longer need there yourself.',
  'restore.startFailed':
    'The backup was restored, but SyncVault could not start with it. Your previous settings are back in place. Please choose another backup.',
  'restore.serviceMode':
    'SyncVault runs as a Windows service. Restoring here would only change this app\'s unused database, not the service\'s. Restore the backup as an administrator with "syncvault restore <backup> --service" while the service is stopped.',
  'restore.notSyncVault':
    'This file is not a SyncVault backup. Nothing was changed. Choose a backup folder that SyncVault created.',
  'restore.schemaTooNew':
    'This backup comes from a newer SyncVault version. Nothing was changed. Update SyncVault first, then restore it.',
  'restore.invalidSource':
    'This folder holds no SyncVault backup (syncvault.db), or it is a network share. Nothing was changed. Choose the folder that “Export to folder …” created, or a backup from the list.',
  'restore.manifestMismatch':
    'The backup is damaged or was changed: its checksum no longer matches. Nothing was changed. Choose another backup.',
  'serviceError.portInUse':
    'Port 7432 is used by another program or another SyncVault instance. Close the other program and start SyncVault again.',
  'serviceError.otherSession':
    "SyncVault is already running on this PC in another user's session. Only one signed-in user can use SyncVault at a time. Sign the other user out – or set up the Windows service, then backups run no matter who is signed in.",
  'serviceError.serviceCheckTimeout':
    'Windows did not answer whether the SyncVault service is set up. To be safe, no service of its own was started. Start SyncVault again – if the message stays, restart the PC.',
  'serviceError.dbCorrupt':
    'The SyncVault database is damaged. No syncs run until it is replaced. The file is kept unchanged. Restore a configuration backup.',
  'serviceError.dbUnavailable':
    'The SyncVault database cannot be opened right now – another program (such as a virus scanner or backup software) is holding it, or the folder {folder} is not available. The file is not damaged and stays unchanged. Start SyncVault again in a few minutes. If this message stays, check the access permissions for that folder.',
  'serviceError.dbDiskFull':
    'The drive with the folder {folder} is full. The SyncVault database stays unchanged. Free up space on that drive and start SyncVault again.',
  'serviceError.dbReadonly':
    'SyncVault may not change the database in the folder {folder} (read-only or missing permissions). The file stays unchanged. Check the write permissions for that folder and start SyncVault again.',
  'serviceError.dbIo':
    'A drive error occurred while reading or writing the database in the folder {folder}. The file stays unchanged. Check the drive and start SyncVault again.',
  'serviceError.dbTooNew':
    'The SyncVault database comes from a newer SyncVault version (database version {found}, this version knows up to {supported}). Nothing was changed. Please install the newer SyncVault version again.',
  'dbRecovery.title': 'SyncVault – Database damaged',
  'dbRecovery.message': 'The SyncVault database is damaged. No syncs run until it is replaced.',
  'dbRecovery.detail':
    'SyncVault can restore the latest configuration backup from {date} – with the jobs and settings of that time. The damaged file is not deleted; it is kept next to it.',
  'dbRecovery.restore': 'Restore backup',
  'dbRecovery.later': 'Not now',
  'dbRecovery.trackingLost':
    'The previous database could not be read: backup archives made after {date} are missing from the list and are no longer cleaned up automatically. Check the destination folder of your backups.',
  'dbRecovery.done':
    'The backup from {date} was restored. SyncVault is running again – please take a quick look at your jobs.',
  'dbRecovery.failed':
    'The backup could not be restored. Nothing was deleted.\n\n{error}\n\nDetails: {logPath}',
  'common.ok': 'OK',
  'tray.statusServiceUnreachable': 'Service not reachable – no backups are running',
  'tray.statusNeedsPairing': 'Not paired with the service – open SyncVault',
  'tray.statusStartFailed': 'Service not started – no backups are running',
  'renderer.failedMessage': 'The SyncVault window could not be displayed.',
  'renderer.failedDetail':
    'It was reloaded several times without success. Backups keep running in the background. You can load it once more, or quit SyncVault and start it again.\n\nDetails: {logPath}',
  'renderer.unresponsiveMessage': 'The SyncVault window is not responding.',
  'renderer.unresponsiveDetail':
    'Backups keep running in the background. You can wait or reload the window.',
  'renderer.reload': 'Reload window',
  'renderer.wait': 'Wait',
  'renderer.quit': 'Quit SyncVault',
};

const IT: StringTable = {
  'tray.showHide': 'Mostra / Nascondi',
  'tray.status': 'Stato: {status}',
  'tray.statusIdle': 'Pronto',
  'tray.statusRunning': 'Sincronizzazione…',
  'tray.statusPaused': 'In pausa – le esecuzioni automatiche attendono',
  'tray.statusPausedNamed': '«{name}» in pausa – le esecuzioni automatiche attendono',
  'tray.statusError': 'Ultima esecuzione con problemi – vedi la cronologia in SyncVault',
  'tray.statusErrorNamed': 'Problemi in «{name}» – vedi la cronologia in SyncVault',
  'tray.statusErrorNamedMore':
    'Problemi in «{name}» e in altri {count} – vedi la cronologia in SyncVault',
  'tray.quit': 'Esci',
  'tray.tooltip': 'SyncVault – {status}',
  'notify.errorTitle': 'SyncVault: «{name}» non è riuscito',
  'notify.warningTitle': 'SyncVault: «{name}» terminato con avvisi',
  'notify.errorTitleUnnamed': "SyncVault: Un'esecuzione non è riuscita",
  'notify.warningTitleUnnamed': "SyncVault: Un'esecuzione è terminata con avvisi",
  'notify.body': 'Fai clic qui per vedere nella cronologia cosa è successo.',
  'serviceError.title': 'SyncVault – Errore del servizio',
  'serviceError.body':
    'Impossibile avviare il servizio integrato.\n\n{error}\n\nDettagli: {logPath}',
  'common.unknownError': 'Errore sconosciuto',
  'common.cancel': 'Annulla',
  'confirm.quitTitle': 'Uscire da SyncVault?',
  'confirm.quitMessageOne': 'Un job è in esecuzione.',
  'confirm.quitMessageMany': '{count} job sono in esecuzione.',
  'confirm.quitDetail':
    "I job in corso vengono interrotti dopo il file attuale. Un backup in fase di creazione viene scartato e ricreato solo all'esecuzione successiva – i job senza pianificazione dovrai avviarli di nuovo tu.",
  'confirm.quitAction': 'Esci comunque',
  'confirm.installTitle': "Installare ora l'aggiornamento?",
  'confirm.installMessageOne': 'Un job è in esecuzione.',
  'confirm.installMessageMany': '{count} job sono in esecuzione.',
  'confirm.installDetail':
    "Per l'installazione SyncVault viene chiuso. I job in corso vengono interrotti dopo il file attuale. Un backup in fase di creazione viene scartato e ricreato solo all'esecuzione successiva – i job senza pianificazione dovrai avviarli di nuovo tu.",
  'confirm.installAction': 'Installa comunque',
  'restore.jobsRunningOne':
    'Il ripristino non è stato avviato perché un job è ancora in corso. Attendi che termini o annullalo.',
  'restore.jobsRunningMany':
    'Il ripristino non è stato avviato perché {count} job sono ancora in corso. Attendi che terminino o annullali.',
  'restore.trackingLost':
    'Ripristinato. Il database precedente non era leggibile, quindi l’elenco degli archivi di backup proviene dal backup ripristinato: gli archivi creati dopo mancano e non vengono più eliminati automaticamente. Controlla la cartella di destinazione dei backup ed elimina tu stesso gli archivi non più necessari.',
  'restore.startFailed':
    'Il backup è stato ripristinato, ma SyncVault non è riuscito ad avviarsi con esso. Le impostazioni precedenti sono di nuovo attive. Scegliere un altro backup.',
  'restore.serviceMode':
    'SyncVault è in esecuzione come servizio Windows. Il ripristino qui modificherebbe solo il database inutilizzato di questa app, non quello del servizio. Ripristina il backup come amministratore con "syncvault restore <backup> --service" mentre il servizio è arrestato.',
  'restore.notSyncVault':
    'Questo file non è un backup di SyncVault. Non è stato modificato nulla. Scegli una cartella di backup creata da SyncVault.',
  'restore.schemaTooNew':
    'Questo backup proviene da una versione più recente di SyncVault. Non è stato modificato nulla. Aggiorna prima SyncVault, poi ripristinalo.',
  'restore.invalidSource':
    "Questa cartella non contiene un backup di SyncVault (syncvault.db), oppure è una condivisione di rete. Non è stato modificato nulla. Scegli la cartella creata da «Esporta in una cartella …» o un backup dall'elenco.",
  'restore.manifestMismatch':
    'Il backup è danneggiato o è stato modificato: il suo checksum non corrisponde più. Non è stato modificato nulla. Scegli un altro backup.',
  'serviceError.portInUse':
    "La porta 7432 è usata da un altro programma o da un'altra istanza di SyncVault. Chiudi l'altro programma e riavvia SyncVault.",
  'serviceError.otherSession':
    "SyncVault è già in esecuzione su questo PC nella sessione di un altro utente. Solo un utente connesso alla volta può usare SyncVault. Disconnetti l'altro utente – oppure configura il servizio Windows: così i backup funzionano indipendentemente da chi è connesso.",
  'serviceError.serviceCheckTimeout':
    'Windows non ha risposto se il servizio SyncVault è configurato. Per sicurezza non è stato avviato un servizio proprio. Riavvia SyncVault – se il messaggio rimane, riavvia il PC.',
  'serviceError.dbCorrupt':
    'Il database di SyncVault è danneggiato. Finché non viene sostituito, nessuna sincronizzazione viene eseguita. Il file resta invariato. Ripristina un backup della configurazione.',
  'serviceError.dbUnavailable':
    'Il database di SyncVault al momento non può essere aperto – un altro programma (ad esempio un antivirus o un software di backup) lo sta usando, oppure la cartella {folder} non è raggiungibile. Il file non è danneggiato e resta invariato. Riavvia SyncVault tra qualche minuto. Se il messaggio rimane, controlla i permessi di accesso di quella cartella.',
  'serviceError.dbDiskFull':
    "L'unità con la cartella {folder} è piena. Il database di SyncVault resta invariato. Libera spazio su quell'unità e riavvia SyncVault.",
  'serviceError.dbReadonly':
    'SyncVault non può modificare il database nella cartella {folder} (sola lettura o permessi mancanti). Il file resta invariato. Controlla i permessi di scrittura di quella cartella e riavvia SyncVault.',
  'serviceError.dbIo':
    "Si è verificato un errore dell'unità durante la lettura o la scrittura del database nella cartella {folder}. Il file resta invariato. Controlla l'unità e riavvia SyncVault.",
  'serviceError.dbTooNew':
    'Il database di SyncVault proviene da una versione più recente di SyncVault (versione del database {found}, questa versione arriva fino a {supported}). Non è stato modificato nulla. Reinstalla la versione più recente di SyncVault.',
  'dbRecovery.title': 'SyncVault – Database danneggiato',
  'dbRecovery.message':
    'Il database di SyncVault è danneggiato. Finché non viene sostituito, nessuna sincronizzazione viene eseguita.',
  'dbRecovery.detail':
    "SyncVault può ripristinare l'ultimo backup della configurazione del {date}, con i job e le impostazioni di allora. Il file danneggiato non viene eliminato, ma conservato accanto.",
  'dbRecovery.restore': 'Ripristina backup',
  'dbRecovery.later': 'Non ora',
  'dbRecovery.trackingLost':
    'Il database precedente non era leggibile: gli archivi di backup creati dopo il {date} mancano dall’elenco e non vengono più eliminati automaticamente. Controlla la cartella di destinazione dei backup.',
  'dbRecovery.done':
    'Il backup del {date} è stato ripristinato. SyncVault è di nuovo in funzione: controlla brevemente i tuoi job.',
  'dbRecovery.failed':
    'Non è stato possibile ripristinare il backup. Non è stato eliminato nulla.\n\n{error}\n\nDettagli: {logPath}',
  'common.ok': 'OK',
  'tray.statusServiceUnreachable': 'Servizio non raggiungibile – nessun backup in esecuzione',
  'tray.statusNeedsPairing': 'Non associato al servizio – apri SyncVault',
  'tray.statusStartFailed': 'Servizio non avviato – nessun backup in esecuzione',
  'renderer.failedMessage': 'Impossibile visualizzare la finestra di SyncVault.',
  'renderer.failedDetail':
    'È stata ricaricata più volte senza successo. I backup continuano in background. Puoi ricaricarla ancora una volta oppure chiudere SyncVault e riavviarlo.\n\nDettagli: {logPath}',
  'renderer.unresponsiveMessage': 'La finestra di SyncVault non risponde.',
  'renderer.unresponsiveDetail':
    'I backup continuano in background. Puoi attendere o ricaricare la finestra.',
  'renderer.reload': 'Ricarica finestra',
  'renderer.wait': 'Attendi',
  'renderer.quit': 'Chiudi SyncVault',
};

const FR: StringTable = {
  'tray.showHide': 'Afficher / Masquer',
  'tray.status': 'État : {status}',
  'tray.statusIdle': 'Prêt',
  'tray.statusRunning': 'Synchronisation…',
  'tray.statusPaused': 'En pause – les exécutions automatiques attendent',
  'tray.statusPausedNamed': '« {name} » en pause – les exécutions automatiques attendent',
  'tray.statusError': 'Dernière exécution avec des problèmes – voir l’historique dans SyncVault',
  'tray.statusErrorNamed': 'Problèmes dans « {name} » – voir l’historique dans SyncVault',
  'tray.statusErrorNamedMore':
    'Problèmes dans « {name} » et {count} autres – voir l’historique dans SyncVault',
  'tray.quit': 'Quitter',
  'tray.tooltip': 'SyncVault – {status}',
  'notify.errorTitle': 'SyncVault : « {name} » a échoué',
  'notify.warningTitle': "SyncVault : « {name} » s'est terminé avec des avertissements",
  'notify.errorTitleUnnamed': 'SyncVault : Une exécution a échoué',
  'notify.warningTitleUnnamed': "SyncVault : Une exécution s'est terminée avec des avertissements",
  'notify.body': "Cliquez ici pour voir dans l'historique ce qui s'est passé.",
  'serviceError.title': 'SyncVault – Erreur du service',
  'serviceError.body': "Le service intégré n'a pas pu démarrer.\n\n{error}\n\nDétails : {logPath}",
  'common.unknownError': 'Erreur inconnue',
  'common.cancel': 'Annuler',
  'confirm.quitTitle': 'Quitter SyncVault ?',
  'confirm.quitMessageOne': 'Une tâche est en cours.',
  'confirm.quitMessageMany': '{count} tâches sont en cours.',
  'confirm.quitDetail':
    "Les tâches en cours s'arrêtent après le fichier actuel. Une sauvegarde en cours de création est abandonnée et ne sera recréée qu'à la prochaine exécution – les tâches sans planification devront alors être relancées par vous.",
  'confirm.quitAction': 'Quitter quand même',
  'confirm.installTitle': 'Installer la mise à jour maintenant ?',
  'confirm.installMessageOne': 'Une tâche est en cours.',
  'confirm.installMessageMany': '{count} tâches sont en cours.',
  'confirm.installDetail':
    "SyncVault se ferme pour installer la mise à jour. Les tâches en cours s'arrêtent après le fichier actuel. Une sauvegarde en cours de création est abandonnée et ne sera recréée qu'à la prochaine exécution – les tâches sans planification devront alors être relancées par vous.",
  'confirm.installAction': 'Installer quand même',
  'restore.jobsRunningOne':
    "La restauration n'a pas été lancée car une tâche est encore en cours. Attendez qu'elle se termine ou annulez-la.",
  'restore.jobsRunningMany':
    "La restauration n'a pas été lancée car {count} tâches sont encore en cours. Attendez qu'elles se terminent ou annulez-les.",
  'restore.trackingLost':
    'Restauré. L’ancienne base de données était illisible, la liste de vos archives de sauvegarde provient donc de la sauvegarde restaurée : les archives créées ensuite n’y figurent pas et ne sont plus nettoyées automatiquement. Vérifiez le dossier de destination de vos sauvegardes et supprimez-y vous-même les archives devenues inutiles.',
  'restore.startFailed':
    'La sauvegarde a été restaurée, mais SyncVault n’a pas pu démarrer avec elle. Les paramètres précédents sont de nouveau en place. Veuillez choisir une autre sauvegarde.',
  'restore.serviceMode':
    "SyncVault s'exécute en tant que service Windows. Une restauration ici ne modifierait que la base de données inutilisée de cette application, pas celle du service. Restaurez la sauvegarde en tant qu'administrateur avec « syncvault restore <sauvegarde> --service » pendant que le service est arrêté.",
  'restore.notSyncVault':
    "Ce fichier n'est pas une sauvegarde SyncVault. Rien n'a été modifié. Choisissez un dossier de sauvegarde créé par SyncVault.",
  'restore.schemaTooNew':
    "Cette sauvegarde provient d'une version plus récente de SyncVault. Rien n'a été modifié. Mettez d'abord SyncVault à jour, puis restaurez-la.",
  'restore.invalidSource':
    "Ce dossier ne contient aucune sauvegarde SyncVault (syncvault.db), ou il s'agit d'un partage réseau. Rien n'a été modifié. Choisissez le dossier créé par « Exporter dans un dossier … » ou une sauvegarde de la liste.",
  'restore.manifestMismatch':
    "La sauvegarde est endommagée ou a été modifiée : sa somme de contrôle ne correspond plus. Rien n'a été modifié. Choisissez une autre sauvegarde.",
  'serviceError.portInUse':
    "Le port 7432 est utilisé par un autre programme ou une autre instance de SyncVault. Fermez l'autre programme et redémarrez SyncVault.",
  'serviceError.otherSession':
    "SyncVault est déjà en cours d'exécution sur ce PC dans la session d'un autre utilisateur. Un seul utilisateur connecté à la fois peut utiliser SyncVault. Déconnectez l'autre utilisateur – ou configurez le service Windows : les sauvegardes fonctionnent alors quelle que soit la session ouverte.",
  'serviceError.serviceCheckTimeout':
    "Windows n'a pas indiqué si le service SyncVault est configuré. Par sécurité, aucun service propre n'a été démarré. Redémarrez SyncVault – si le message persiste, redémarrez le PC.",
  'serviceError.dbCorrupt':
    "La base de données de SyncVault est endommagée. Aucune synchronisation n'a lieu tant qu'elle n'est pas remplacée. Le fichier est conservé tel quel. Restaurez une sauvegarde de la configuration.",
  'serviceError.dbUnavailable':
    "La base de données de SyncVault ne peut pas être ouverte pour le moment – un autre programme (par exemple un antivirus ou un logiciel de sauvegarde) la bloque, ou le dossier {folder} n'est pas accessible. Le fichier n'est pas endommagé et reste inchangé. Redémarrez SyncVault dans quelques minutes. Si le message persiste, vérifiez les droits d'accès à ce dossier.",
  'serviceError.dbDiskFull':
    "Le lecteur contenant le dossier {folder} est plein. La base de données de SyncVault reste inchangée. Libérez de l'espace sur ce lecteur et redémarrez SyncVault.",
  'serviceError.dbReadonly':
    "SyncVault ne peut pas modifier la base de données dans le dossier {folder} (lecture seule ou droits manquants). Le fichier reste inchangé. Vérifiez les droits d'écriture de ce dossier et redémarrez SyncVault.",
  'serviceError.dbIo':
    "Une erreur de lecteur s'est produite lors de la lecture ou de l'écriture de la base de données dans le dossier {folder}. Le fichier reste inchangé. Vérifiez le lecteur et redémarrez SyncVault.",
  'serviceError.dbTooNew':
    "La base de données de SyncVault provient d'une version plus récente de SyncVault (version de base {found}, cette version connaît jusqu'à {supported}). Rien n'a été modifié. Veuillez réinstaller la version plus récente de SyncVault.",
  'dbRecovery.title': 'SyncVault – Base de données endommagée',
  'dbRecovery.message':
    "La base de données de SyncVault est endommagée. Aucune synchronisation n'a lieu tant qu'elle n'est pas remplacée.",
  'dbRecovery.detail':
    "SyncVault peut restaurer la dernière sauvegarde de la configuration du {date}, avec les tâches et les paramètres de l'époque. Le fichier endommagé n'est pas supprimé : il est conservé à côté.",
  'dbRecovery.restore': 'Restaurer la sauvegarde',
  'dbRecovery.later': 'Pas maintenant',
  'dbRecovery.trackingLost':
    'L’ancienne base de données était illisible : les archives de sauvegarde créées après le {date} ne figurent pas dans la liste et ne sont plus nettoyées automatiquement. Vérifiez le dossier de destination de vos sauvegardes.',
  'dbRecovery.done':
    'La sauvegarde du {date} a été restaurée. SyncVault fonctionne de nouveau – vérifiez rapidement vos tâches.',
  'dbRecovery.failed':
    "La sauvegarde n'a pas pu être restaurée. Rien n'a été supprimé.\n\n{error}\n\nDétails : {logPath}",
  'common.ok': 'OK',
  'tray.statusServiceUnreachable': 'Service injoignable – aucune sauvegarde en cours',
  'tray.statusNeedsPairing': 'Non associé au service – ouvrez SyncVault',
  'tray.statusStartFailed': 'Service non démarré – aucune sauvegarde en cours',
  'renderer.failedMessage': "La fenêtre de SyncVault n'a pas pu être affichée.",
  'renderer.failedDetail':
    'Elle a été rechargée plusieurs fois, sans succès. Les sauvegardes continuent en arrière-plan. Vous pouvez la recharger encore une fois, ou quitter SyncVault et le redémarrer.\n\nDétails : {logPath}',
  'renderer.unresponsiveMessage': 'La fenêtre de SyncVault ne répond pas.',
  'renderer.unresponsiveDetail':
    'Les sauvegardes continuent en arrière-plan. Vous pouvez patienter ou recharger la fenêtre.',
  'renderer.reload': 'Recharger la fenêtre',
  'renderer.wait': 'Patienter',
  'renderer.quit': 'Quitter SyncVault',
};

const ES: StringTable = {
  'tray.showHide': 'Mostrar / Ocultar',
  'tray.status': 'Estado: {status}',
  'tray.statusIdle': 'Listo',
  'tray.statusRunning': 'Sincronizando…',
  'tray.statusPaused': 'En pausa – las ejecuciones automáticas esperan',
  'tray.statusPausedNamed': '«{name}» en pausa – las ejecuciones automáticas esperan',
  'tray.statusError': 'La última ejecución tuvo problemas – mira el historial en SyncVault',
  'tray.statusErrorNamed': 'Problemas en «{name}» – mira el historial en SyncVault',
  'tray.statusErrorNamedMore':
    'Problemas en «{name}» y {count} más – mira el historial en SyncVault',
  'tray.quit': 'Salir',
  'tray.tooltip': 'SyncVault – {status}',
  'notify.errorTitle': 'SyncVault: «{name}» ha fallado',
  'notify.warningTitle': 'SyncVault: «{name}» terminó con advertencias',
  'notify.errorTitleUnnamed': 'SyncVault: Una ejecución ha fallado',
  'notify.warningTitleUnnamed': 'SyncVault: Una ejecución terminó con advertencias',
  'notify.body': 'Haz clic aquí para ver en el historial qué ha pasado.',
  'serviceError.title': 'SyncVault – Error del servicio',
  'serviceError.body':
    'No se pudo iniciar el servicio integrado.\n\n{error}\n\nDetalles: {logPath}',
  'common.unknownError': 'Error desconocido',
  'common.cancel': 'Cancelar',
  'confirm.quitTitle': '¿Salir de SyncVault?',
  'confirm.quitMessageOne': 'Hay un trabajo en curso.',
  'confirm.quitMessageMany': 'Hay {count} trabajos en curso.',
  'confirm.quitDetail':
    'Los trabajos en curso se detienen tras el archivo actual. Una copia de seguridad que se está creando se descarta y solo se vuelve a crear en la próxima ejecución – los trabajos sin programación tendrás que iniciarlos tú.',
  'confirm.quitAction': 'Salir de todos modos',
  'confirm.installTitle': '¿Instalar la actualización ahora?',
  'confirm.installMessageOne': 'Hay un trabajo en curso.',
  'confirm.installMessageMany': 'Hay {count} trabajos en curso.',
  'confirm.installDetail':
    'SyncVault se cierra para instalar la actualización. Los trabajos en curso se detienen tras el archivo actual. Una copia de seguridad que se está creando se descarta y solo se vuelve a crear en la próxima ejecución – los trabajos sin programación tendrás que iniciarlos tú.',
  'confirm.installAction': 'Instalar de todos modos',
  'restore.jobsRunningOne':
    'La restauración no se inició porque todavía hay un trabajo en curso. Espera a que termine o cancélalo.',
  'restore.jobsRunningMany':
    'La restauración no se inició porque todavía hay {count} trabajos en curso. Espera a que terminen o cancélalos.',
  'restore.trackingLost':
    'Restaurado. La base de datos anterior no se podía leer, por eso la lista de sus archivos de copia procede de la copia restaurada: los archivos creados después no aparecen y ya no se limpian automáticamente. Revise la carpeta de destino de sus copias y elimine usted mismo los archivos que ya no necesite.',
  'restore.startFailed':
    'Se restauró la copia, pero SyncVault no pudo iniciarse con ella. La configuración anterior vuelve a estar activa. Elija otra copia.',
  'restore.serviceMode':
    'SyncVault se ejecuta como servicio de Windows. Restaurar aquí solo cambiaría la base de datos sin uso de esta aplicación, no la del servicio. Restaura la copia como administrador con "syncvault restore <backup> --service" mientras el servicio está detenido.',
  'restore.notSyncVault':
    'Este archivo no es una copia de seguridad de SyncVault. No se ha cambiado nada. Elige una carpeta de copia que haya creado SyncVault.',
  'restore.schemaTooNew':
    'Esta copia procede de una versión más reciente de SyncVault. No se ha cambiado nada. Actualiza primero SyncVault y después restáurala.',
  'restore.invalidSource':
    'Esta carpeta no contiene ninguna copia de SyncVault (syncvault.db), o es una carpeta compartida de red. No se ha cambiado nada. Elige la carpeta que creó «Exportar a una carpeta …» o una copia de la lista.',
  'restore.manifestMismatch':
    'La copia está dañada o se ha modificado: su suma de comprobación ya no coincide. No se ha cambiado nada. Elige otra copia.',
  'serviceError.portInUse':
    'El puerto 7432 lo usa otro programa u otra instancia de SyncVault. Cierra el otro programa y vuelve a iniciar SyncVault.',
  'serviceError.otherSession':
    'SyncVault ya se está ejecutando en este PC en la sesión de otro usuario. Solo un usuario con sesión iniciada puede usar SyncVault a la vez. Cierra la sesión del otro usuario – o configura el servicio de Windows: así las copias funcionan sin importar quién haya iniciado sesión.',
  'serviceError.serviceCheckTimeout':
    'Windows no respondió si el servicio de SyncVault está configurado. Por seguridad no se inició un servicio propio. Vuelve a iniciar SyncVault – si el mensaje sigue, reinicia el PC.',
  'serviceError.dbCorrupt':
    'La base de datos de SyncVault está dañada. No se ejecuta ninguna sincronización hasta que se sustituya. El archivo se conserva sin cambios. Restaura una copia de la configuración.',
  'serviceError.dbUnavailable':
    'La base de datos de SyncVault no se puede abrir en este momento: otro programa (por ejemplo, un antivirus o un software de copias) la está usando, o la carpeta {folder} no está disponible. El archivo no está dañado y se conserva sin cambios. Vuelve a iniciar SyncVault en unos minutos. Si el mensaje persiste, comprueba los permisos de acceso a esa carpeta.',
  'serviceError.dbDiskFull':
    'La unidad con la carpeta {folder} está llena. La base de datos de SyncVault se conserva sin cambios. Libera espacio en esa unidad y vuelve a iniciar SyncVault.',
  'serviceError.dbReadonly':
    'SyncVault no puede modificar la base de datos de la carpeta {folder} (solo lectura o faltan permisos). El archivo se conserva sin cambios. Comprueba los permisos de escritura de esa carpeta y vuelve a iniciar SyncVault.',
  'serviceError.dbIo':
    'Se produjo un error de la unidad al leer o escribir la base de datos de la carpeta {folder}. El archivo se conserva sin cambios. Comprueba la unidad y vuelve a iniciar SyncVault.',
  'serviceError.dbTooNew':
    'La base de datos de SyncVault procede de una versión más reciente de SyncVault (versión de base de datos {found}, esta versión conoce hasta la {supported}). No se ha cambiado nada. Vuelve a instalar la versión más reciente de SyncVault.',
  'dbRecovery.title': 'SyncVault – Base de datos dañada',
  'dbRecovery.message':
    'La base de datos de SyncVault está dañada. No se ejecuta ninguna sincronización hasta que se sustituya.',
  'dbRecovery.detail':
    'SyncVault puede restaurar la última copia de la configuración del {date}, con los trabajos y ajustes de entonces. El archivo dañado no se elimina: se guarda al lado.',
  'dbRecovery.restore': 'Restaurar copia',
  'dbRecovery.later': 'Ahora no',
  'dbRecovery.trackingLost':
    'La base de datos anterior no se podía leer: los archivos de copia creados después del {date} no aparecen en la lista y ya no se limpian automáticamente. Revise la carpeta de destino de sus copias.',
  'dbRecovery.done':
    'Se ha restaurado la copia del {date}. SyncVault vuelve a funcionar: revisa brevemente tus trabajos.',
  'dbRecovery.failed':
    'No se pudo restaurar la copia. No se ha eliminado nada.\n\n{error}\n\nDetalles: {logPath}',
  'common.ok': 'Aceptar',
  'tray.statusServiceUnreachable': 'Servicio no accesible – no se ejecutan copias',
  'tray.statusNeedsPairing': 'Sin vincular con el servicio – abre SyncVault',
  'tray.statusStartFailed': 'Servicio no iniciado – no se ejecutan copias',
  'renderer.failedMessage': 'No se pudo mostrar la ventana de SyncVault.',
  'renderer.failedDetail':
    'Se recargó varias veces sin éxito. Las copias de seguridad siguen en segundo plano. Puedes cargarla una vez más o salir de SyncVault e iniciarlo de nuevo.\n\nDetalles: {logPath}',
  'renderer.unresponsiveMessage': 'La ventana de SyncVault no responde.',
  'renderer.unresponsiveDetail':
    'Las copias de seguridad siguen en segundo plano. Puedes esperar o recargar la ventana.',
  'renderer.reload': 'Recargar ventana',
  'renderer.wait': 'Esperar',
  'renderer.quit': 'Salir de SyncVault',
};

export const MAIN_STRINGS: Readonly<Record<MainLocale, StringTable>> = {
  de: DE,
  en: EN,
  it: IT,
  fr: FR,
  es: ES,
};

export function isMainLocale(value: string): value is MainLocale {
  return (MAIN_LOCALES as readonly string[]).includes(value);
}

/**
 * Pick the main-process language: the persisted `language` setting when it
 * is supported, else the OS locale's language part, else German (the app
 * default, same as the renderer).
 */
export function resolveMainLocale(
  setting: string | null | undefined,
  systemLocale: string,
): MainLocale {
  if (setting && isMainLocale(setting)) return setting;
  const base = systemLocale.toLowerCase().split(/[-_]/)[0] ?? '';
  return isMainLocale(base) ? base : 'de';
}

/**
 * Review 2026-11-12 #54: the language of the main process. The embedded
 * server's setting first (embedded mode); without one — service mode, or the
 * DB is closed — the language this user chose (startup-prefs), then the OS.
 */
export function mainLocaleFor(
  embeddedSetting: string | null | undefined,
  userLanguage: string | null | undefined,
  systemLocale: string,
): MainLocale {
  const chosen = [embeddedSetting, userLanguage].find(
    (v): v is MainLocale => typeof v === 'string' && isMainLocale(v),
  );
  return resolveMainLocale(chosen, systemLocale);
}

let localeProvider: () => MainLocale = () => 'de';

/** Install the function that answers "which language right now?". */
export function setMainLocaleProvider(provider: () => MainLocale): void {
  localeProvider = provider;
}

function currentLocale(): MainLocale {
  try {
    return localeProvider();
  } catch {
    // e.g. the settings DB is closed during shutdown / restore
    return 'de';
  }
}

/** Translate a main-process string, replacing `{name}` placeholders. */
export function mt(key: MainStringKey, vars: Record<string, string | number> = {}): string {
  const template = MAIN_STRINGS[currentLocale()][key];
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in vars ? String(vars[name]) : match,
  );
}
