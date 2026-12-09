// ---------------------------------------------------------------------------
// SyncVault — the reason of a run, in the mail's language (review 2026-11-12 #39)
// ---------------------------------------------------------------------------
// A run row carries a stable code beside its English diagnostic text. The app
// tells the code in the user's language (`step-log-codes.ts` → runReason.* /
// simpleJob.error.*); the mails printed the English text. The service does not
// load the renderer's locale files, so the sentences are copied here, word for
// word — `email-reasons.spec.ts` checks them against the locale files.
// ---------------------------------------------------------------------------

import type { EmailLanguage } from './email-strings.js';

/** Codes a mailed run can carry, mapped to the sentence the app shows. */
export const EMAIL_REASONS: Record<EmailLanguage, Readonly<Record<string, string>>> = {
  de: {
    RUN_PARTIAL: 'Einige Dateien wurden nicht gesichert. Welche, steht im Ausführungslog.',
    RUN_FILE_ERRORS:
      'Einige Dateien konnten nicht kopiert werden. Welche, steht im Ausführungslog.',
    RUN_SCAN_ERRORS:
      'Einige Ordner oder Dateien konnten nicht gelesen werden und wurden übersprungen. Details stehen im Ausführungslog.',
    RUN_CONFLICTS:
      'Einige Dateien wurden auf beiden Seiten geändert und nicht angefasst. Bitte im Ausführungslog nachsehen und selbst entscheiden.',
    RUN_WITHHELD_DELETES:
      'Der Quellordner war leer, deshalb wurde im Ziel nichts gelöscht. Prüfen Sie, ob das Laufwerk der Quelle verbunden ist.',
    RUN_NOTHING_DONE:
      'Keine einzige Datei konnte verarbeitet werden. Prüfen Sie, ob das Ziel erreichbar und beschreibbar ist und noch Platz hat.',
    RUN_DESTINATION_UNREACHABLE:
      'Das Ziel ist nicht erreichbar. Prüfen Sie, ob das Laufwerk oder die Freigabe verbunden ist.',
    RUN_SERVICE_STOPPED: 'Abgebrochen, weil SyncVault beendet wurde.',
    RUN_MISSED_SCHEDULE:
      'Geplanter Lauf verpasst: Der Computer war im Ruhezustand oder ausgelastet.',
    RUN_ALREADY_RUNNING: 'Übersprungen: Der vorherige Lauf war noch nicht fertig.',
    RUN_CANCELLED: 'Vom Benutzer abgebrochen.',
    RUN_PAUSE_LIFTED:
      'Die Pause endete nach 24 Stunden von selbst; der Job lief danach wieder automatisch.',
    RUN_TIMESTAMPS_NOT_KEPT:
      'Die Dateien wurden kopiert, aber das Ziel übernimmt keine Änderungszeiten. Deshalb werden sie bei jedem Lauf erneut kopiert. Prüfen Sie die Einstellungen der Freigabe bzw. wie das Laufwerk eingebunden ist.',
    WATCH_ON_NETWORK_SHARE:
      'Läuft nie automatisch: Ordner auf einer Netzwerkfreigabe können nicht auf Änderungen überwacht werden. Bitte den Job auf einen Zeitplan umstellen.',
    'root-unreachable':
      'Das Laufwerk antwortet nicht — es wurde nichts gesichert. Bitte prüfen, ob das Netzlaufwerk verbunden und das Gerät eingeschaltet ist, und die Sicherung dann erneut starten.',
    SOURCE_NOT_FOUND:
      'Der Quellordner ist nicht verfügbar oder nicht lesbar — es wurde nichts gesichert. Bitte prüfen, ob das Laufwerk verbunden ist, der Ordner noch existiert und die Zugriffsrechte stimmen.',
    SOURCE_UNREADABLE:
      'Der Quellordner ist nicht verfügbar oder nicht lesbar — es wurde nichts gesichert. Bitte prüfen, ob das Laufwerk verbunden ist, der Ordner noch existiert und die Zugriffsrechte stimmen.',
    SOURCE_NOT_A_DIRECTORY:
      'Der Quellordner ist nicht verfügbar oder nicht lesbar — es wurde nichts gesichert. Bitte prüfen, ob das Laufwerk verbunden ist, der Ordner noch existiert und die Zugriffsrechte stimmen.',
    BACKUP_WRITE_FAILED:
      'Eine Datei konnte nicht in die Sicherung geschrieben werden — es wurde nichts eingetragen. Bitte freien Speicherplatz und die Schreibrechte am Zielordner prüfen und den Lauf erneut starten.',
    BACKUP_INCOMPLETE_SOURCES:
      'Ein Schritt, der diese Sicherung beliefert, ist fehlgeschlagen — es wurde nichts geschrieben. Eine Sicherung, in der eine ganze Quelle fehlt, ist keine Sicherung. Bitte den fehlgeschlagenen Schritt beheben und den Lauf erneut starten.',
    BACKUP_VERIFY_MISMATCH:
      'Die Sicherung ist am Ziel nicht unverändert angekommen: Die Prüfsumme der Datei auf dem Ziel stimmt nicht mit dem gebauten Archiv überein. Es wurde nichts eingetragen, ältere Sicherungen sind unverändert. Bitte das Ziellaufwerk bzw. die Netzwerkfreigabe prüfen und den Lauf erneut starten.',
    SEVENZIP_NOT_FOUND:
      '7-Zip wurde nicht gefunden. Bitte 7-Zip installieren oder für diese Sicherung das Format ZIP wählen.',
    BACKUP_ALL_FILES_UNREADABLE:
      'Es wurden Dateien gefunden, aber keine davon konnte gelesen werden — es wurde nichts gesichert. Bitte die Zugriffsrechte auf den Quellordner prüfen.',
    BACKUP_LEDGER_WRITE_FAILED:
      'Die Sicherung wurde geschrieben, konnte aber nicht in der Sicherungsliste eingetragen werden. Sie erscheint nicht im Verlauf, und die Aufbewahrung kann sie weder zählen noch entfernen. Bitte freien Speicherplatz prüfen und den Lauf erneut starten.',
    'nested-sync-roots':
      'Quelle und Ziel liegen ineinander. Bitte im Job zwei getrennte Ordner wählen.',
  },
  en: {
    RUN_PARTIAL: 'Some files were not backed up. The run log lists which.',
    RUN_FILE_ERRORS: 'Some files could not be copied. The run log lists which.',
    RUN_SCAN_ERRORS:
      'Some folders or files could not be read and were skipped. The run log has the details.',
    RUN_CONFLICTS:
      'Some files were changed on both sides and left untouched. Please check the run log and decide yourself.',
    RUN_WITHHELD_DELETES:
      'The source folder was empty, so nothing was deleted at the destination. Please check that the source drive is connected.',
    RUN_NOTHING_DONE:
      'Not a single file could be processed. Please check that the destination is reachable, writable and has free space.',
    RUN_DESTINATION_UNREACHABLE:
      'The destination cannot be reached. Please check that the drive or share is connected.',
    RUN_SERVICE_STOPPED: 'Cancelled because SyncVault was closed.',
    RUN_MISSED_SCHEDULE: 'Scheduled run missed: the computer was asleep or busy.',
    RUN_ALREADY_RUNNING: 'Skipped: the previous run had not finished yet.',
    RUN_CANCELLED: 'Stopped by the user.',
    RUN_PAUSE_LIFTED:
      'The pause ended by itself after 24 hours; the job then ran automatically again.',
    RUN_TIMESTAMPS_NOT_KEPT:
      "The files were copied, but the destination does not keep modification times, so they are copied again on every run. Check the share's settings or how the drive is mounted.",
    WATCH_ON_NETWORK_SHARE:
      'Never runs automatically: folders on a network share cannot be watched for changes. Please switch the job to a schedule.',
    'root-unreachable':
      'The drive is not responding — nothing was backed up. Check that the network drive is connected and the device is switched on, then start the backup again.',
    SOURCE_NOT_FOUND:
      'The source folder is unavailable or cannot be read — nothing was backed up. Check that the drive is connected, the folder still exists and the access permissions are right.',
    SOURCE_UNREADABLE:
      'The source folder is unavailable or cannot be read — nothing was backed up. Check that the drive is connected, the folder still exists and the access permissions are right.',
    SOURCE_NOT_A_DIRECTORY:
      'The source folder is unavailable or cannot be read — nothing was backed up. Check that the drive is connected, the folder still exists and the access permissions are right.',
    BACKUP_WRITE_FAILED:
      'A file could not be written into the backup — nothing was recorded. Please check free space and write permissions on the destination folder, then start the run again.',
    BACKUP_INCOMPLETE_SOURCES:
      'A step feeding this backup failed — nothing was written. A backup that is missing a whole source is not a backup. Fix the failing step and start the run again.',
    BACKUP_VERIFY_MISMATCH:
      'The backup did not arrive at the destination unchanged: the checksum of the file on the destination does not match the archive that was built. Nothing was recorded and older backups are untouched. Please check the destination drive or network share, then start the run again.',
    SEVENZIP_NOT_FOUND:
      '7-Zip was not found. Please install 7-Zip, or choose the ZIP format for this backup.',
    BACKUP_ALL_FILES_UNREADABLE:
      "Files were found, but none of them could be read — nothing was backed up. Please check the source folder's access permissions.",
    BACKUP_LEDGER_WRITE_FAILED:
      'The backup was written but could not be recorded in the backup list. It will not appear in the history, and retention can neither count nor remove it. Check free disk space and start the run again.',
    'nested-sync-roots':
      'Source and destination lie inside each other. Please choose two separate folders for the job.',
  },
  it: {
    RUN_PARTIAL: "Alcuni file non sono stati salvati. Il registro dell'esecuzione indica quali.",
    RUN_FILE_ERRORS: 'Alcuni file non sono stati copiati. Il log di esecuzione indica quali.',
    RUN_SCAN_ERRORS:
      'Alcune cartelle o file non sono stati letti e sono stati saltati. I dettagli sono nel log di esecuzione.',
    RUN_CONFLICTS:
      'Alcuni file sono stati modificati su entrambi i lati e non sono stati toccati. Controlla il log di esecuzione e decidi tu.',
    RUN_WITHHELD_DELETES:
      'La cartella di origine era vuota, quindi nella destinazione non è stato eliminato nulla. Verifica che l’unità di origine sia collegata.',
    RUN_NOTHING_DONE:
      'Nessun file è stato elaborato. Verifica che la destinazione sia raggiungibile, scrivibile e abbia spazio libero.',
    RUN_DESTINATION_UNREACHABLE:
      'La destinazione non è raggiungibile. Verifica che l’unità o la condivisione sia collegata.',
    RUN_SERVICE_STOPPED: 'Annullato perché SyncVault è stato chiuso.',
    RUN_MISSED_SCHEDULE: 'Esecuzione pianificata persa: il computer era in sospensione o occupato.',
    RUN_ALREADY_RUNNING: "Saltato: l'esecuzione precedente non era ancora terminata.",
    RUN_CANCELLED: "Interrotto dall'utente.",
    RUN_PAUSE_LIFTED:
      'La pausa è terminata da sola dopo 24 ore; poi il job è stato di nuovo eseguito automaticamente.',
    RUN_TIMESTAMPS_NOT_KEPT:
      "I file sono stati copiati, ma la destinazione non mantiene le date di modifica, quindi vengono copiati di nuovo a ogni esecuzione. Controlla le impostazioni della condivisione o come è montata l'unità.",
    WATCH_ON_NETWORK_SHARE:
      'Non viene mai eseguito automaticamente: le cartelle su una condivisione di rete non possono essere monitorate per le modifiche. Imposta il processo su una pianificazione.',
    'root-unreachable':
      'L’unità non risponde — non è stato eseguito alcun backup. Verifica che l’unità di rete sia collegata e che il dispositivo sia acceso, quindi avvia di nuovo il backup.',
    SOURCE_NOT_FOUND:
      'La cartella di origine non è disponibile o non è leggibile — non è stato eseguito alcun backup. Verifica che l’unità sia collegata, che la cartella esista ancora e che i permessi siano corretti.',
    SOURCE_UNREADABLE:
      'La cartella di origine non è disponibile o non è leggibile — non è stato eseguito alcun backup. Verifica che l’unità sia collegata, che la cartella esista ancora e che i permessi siano corretti.',
    SOURCE_NOT_A_DIRECTORY:
      'La cartella di origine non è disponibile o non è leggibile — non è stato eseguito alcun backup. Verifica che l’unità sia collegata, che la cartella esista ancora e che i permessi siano corretti.',
    BACKUP_WRITE_FAILED:
      'Non è stato possibile scrivere un file nel backup: non è stato registrato nulla. Controlla lo spazio libero e i permessi di scrittura sulla cartella di destinazione, poi riavvia l’esecuzione.',
    BACKUP_INCOMPLETE_SOURCES:
      "Un passaggio che alimenta questo backup non è riuscito: non è stato scritto nulla. Un backup a cui manca un'intera origine non è un backup. Correggi il passaggio non riuscito e avvia di nuovo l'esecuzione.",
    BACKUP_VERIFY_MISMATCH:
      'Il backup non è arrivato integro nella destinazione: il checksum del file nella destinazione non corrisponde all’archivio creato. Non è stato registrato nulla e i backup precedenti sono intatti. Controlla l’unità di destinazione o la condivisione di rete, poi riavvia l’esecuzione.',
    SEVENZIP_NOT_FOUND:
      '7-Zip non è stato trovato. Installa 7-Zip oppure scegli il formato ZIP per questo backup.',
    BACKUP_ALL_FILES_UNREADABLE:
      'Sono stati trovati dei file, ma nessuno di essi è risultato leggibile: non è stato eseguito alcun backup. Controlla i permessi di accesso alla cartella di origine.',
    BACKUP_LEDGER_WRITE_FAILED:
      "Il backup è stato scritto ma non è stato possibile registrarlo nell'elenco dei backup. Non comparirà nella cronologia e la conservazione non può né conteggiarlo né rimuoverlo. Controlla lo spazio libero su disco e avvia di nuovo l'esecuzione.",
    'nested-sync-roots':
      'Origine e destinazione sono una dentro l’altra. Scegli due cartelle separate per il processo.',
  },
  fr: {
    RUN_PARTIAL:
      "Certains fichiers n'ont pas été sauvegardés. Le journal de l'exécution indique lesquels.",
    RUN_FILE_ERRORS:
      'Certains fichiers n’ont pas pu être copiés. Le journal d’exécution indique lesquels.',
    RUN_SCAN_ERRORS:
      'Certains dossiers ou fichiers n’ont pas pu être lus et ont été ignorés. Le journal d’exécution donne les détails.',
    RUN_CONFLICTS:
      'Certains fichiers ont été modifiés des deux côtés et laissés tels quels. Consultez le journal d’exécution et décidez vous-même.',
    RUN_WITHHELD_DELETES:
      'Le dossier source était vide, rien n’a donc été supprimé dans la destination. Vérifiez que le lecteur source est connecté.',
    RUN_NOTHING_DONE:
      'Aucun fichier n’a pu être traité. Vérifiez que la destination est accessible, inscriptible et dispose d’espace libre.',
    RUN_DESTINATION_UNREACHABLE:
      'La destination est inaccessible. Vérifiez que le lecteur ou le partage est connecté.',
    RUN_SERVICE_STOPPED: 'Annulé parce que SyncVault a été fermé.',
    RUN_MISSED_SCHEDULE: "Exécution planifiée manquée : l'ordinateur était en veille ou occupé.",
    RUN_ALREADY_RUNNING: "Ignoré : l'exécution précédente n'était pas encore terminée.",
    RUN_CANCELLED: "Arrêté par l'utilisateur.",
    RUN_PAUSE_LIFTED:
      "La pause s'est terminée d'elle-même après 24 heures ; la tâche s'est ensuite exécutée automatiquement.",
    RUN_TIMESTAMPS_NOT_KEPT:
      'Les fichiers ont été copiés, mais la destination ne conserve pas les dates de modification : ils sont donc recopiés à chaque exécution. Vérifiez les paramètres du partage ou la façon dont le lecteur est monté.',
    WATCH_ON_NETWORK_SHARE:
      'Ne s’exécute jamais automatiquement : les dossiers d’un partage réseau ne peuvent pas être surveillés pour détecter les modifications. Passez la tâche à une planification.',
    'root-unreachable':
      'Le lecteur ne répond pas — rien n’a été sauvegardé. Vérifier que le lecteur réseau est connecté et que l’appareil est allumé, puis relancer la sauvegarde.',
    SOURCE_NOT_FOUND:
      'Le dossier source est indisponible ou illisible — rien n’a été sauvegardé. Vérifier que le lecteur est connecté, que le dossier existe toujours et que les droits d’accès sont corrects.',
    SOURCE_UNREADABLE:
      'Le dossier source est indisponible ou illisible — rien n’a été sauvegardé. Vérifier que le lecteur est connecté, que le dossier existe toujours et que les droits d’accès sont corrects.',
    SOURCE_NOT_A_DIRECTORY:
      'Le dossier source est indisponible ou illisible — rien n’a été sauvegardé. Vérifier que le lecteur est connecté, que le dossier existe toujours et que les droits d’accès sont corrects.',
    BACKUP_WRITE_FAILED:
      'Un fichier n’a pas pu être écrit dans la sauvegarde — rien n’a été enregistré. Vérifiez l’espace libre et les droits d’écriture sur le dossier de destination, puis relancez l’exécution.',
    BACKUP_INCOMPLETE_SOURCES:
      "Une étape qui alimente cette sauvegarde a échoué — rien n'a été écrit. Une sauvegarde à laquelle il manque une source entière n'est pas une sauvegarde. Corrigez l'étape en échec et relancez l'exécution.",
    BACKUP_VERIFY_MISMATCH:
      'La sauvegarde n’est pas arrivée intacte à destination : la somme de contrôle du fichier sur la destination ne correspond pas à l’archive créée. Rien n’a été enregistré et les sauvegardes précédentes sont intactes. Vérifiez le disque de destination ou le partage réseau, puis relancez l’exécution.',
    SEVENZIP_NOT_FOUND:
      '7-Zip est introuvable. Installez 7-Zip ou choisissez le format ZIP pour cette sauvegarde.',
    BACKUP_ALL_FILES_UNREADABLE:
      "Des fichiers ont été trouvés, mais aucun n'a pu être lu — aucune sauvegarde n'a été effectuée. Vérifiez les droits d'accès au dossier source.",
    BACKUP_LEDGER_WRITE_FAILED:
      "La sauvegarde a été écrite mais n'a pas pu être enregistrée dans la liste des sauvegardes. Elle n'apparaîtra pas dans l'historique et la rétention ne peut ni la compter ni la supprimer. Vérifiez l'espace disque libre et relancez l'exécution.",
    'nested-sync-roots':
      'La source et la destination sont imbriquées. Choisissez deux dossiers distincts pour la tâche.',
  },
  es: {
    RUN_PARTIAL: 'Algunos archivos no se copiaron. El registro de la ejecución indica cuáles.',
    RUN_FILE_ERRORS:
      'Algunos archivos no se pudieron copiar. El registro de ejecución indica cuáles.',
    RUN_SCAN_ERRORS:
      'Algunas carpetas o archivos no se pudieron leer y se omitieron. El registro de ejecución tiene los detalles.',
    RUN_CONFLICTS:
      'Algunos archivos se modificaron en ambos lados y no se tocaron. Revisa el registro de ejecución y decide tú.',
    RUN_WITHHELD_DELETES:
      'La carpeta de origen estaba vacía, así que no se eliminó nada en el destino. Comprueba que la unidad de origen esté conectada.',
    RUN_NOTHING_DONE:
      'No se pudo procesar ni un solo archivo. Comprueba que el destino sea accesible, se pueda escribir y tenga espacio libre.',
    RUN_DESTINATION_UNREACHABLE:
      'No se puede acceder al destino. Comprueba que la unidad o el recurso compartido esté conectado.',
    RUN_SERVICE_STOPPED: 'Cancelado porque SyncVault se cerró.',
    RUN_MISSED_SCHEDULE: 'Ejecución programada perdida: el equipo estaba en reposo u ocupado.',
    RUN_ALREADY_RUNNING: 'Omitido: la ejecución anterior aún no había terminado.',
    RUN_CANCELLED: 'Detenido por el usuario.',
    RUN_PAUSE_LIFTED:
      'La pausa terminó sola tras 24 horas; después, el trabajo volvió a ejecutarse automáticamente.',
    RUN_TIMESTAMPS_NOT_KEPT:
      'Los archivos se copiaron, pero el destino no conserva las fechas de modificación, por lo que se vuelven a copiar en cada ejecución. Revisa la configuración del recurso compartido o cómo está montada la unidad.',
    WATCH_ON_NETWORK_SHARE:
      'Nunca se ejecuta automáticamente: las carpetas de un recurso compartido de red no se pueden vigilar en busca de cambios. Cambia la tarea a una programación.',
    'root-unreachable':
      'La unidad no responde: no se ha copiado nada. Comprueba que la unidad de red está conectada y que el dispositivo está encendido, y vuelve a iniciar la copia.',
    SOURCE_NOT_FOUND:
      'La carpeta de origen no está disponible o no se puede leer: no se ha copiado nada. Comprueba que la unidad está conectada, que la carpeta sigue existiendo y que los permisos son correctos.',
    SOURCE_UNREADABLE:
      'La carpeta de origen no está disponible o no se puede leer: no se ha copiado nada. Comprueba que la unidad está conectada, que la carpeta sigue existiendo y que los permisos son correctos.',
    SOURCE_NOT_A_DIRECTORY:
      'La carpeta de origen no está disponible o no se puede leer: no se ha copiado nada. Comprueba que la unidad está conectada, que la carpeta sigue existiendo y que los permisos son correctos.',
    BACKUP_WRITE_FAILED:
      'No se pudo escribir un archivo en la copia de seguridad: no se registró nada. Comprueba el espacio libre y los permisos de escritura en la carpeta de destino y vuelve a iniciar la ejecución.',
    BACKUP_INCOMPLETE_SOURCES:
      'Un paso que alimenta esta copia de seguridad ha fallado: no se ha escrito nada. Una copia de seguridad a la que le falta una fuente entera no es una copia de seguridad. Corrige el paso fallido y vuelve a iniciar la ejecución.',
    BACKUP_VERIFY_MISMATCH:
      'La copia de seguridad no llegó intacta al destino: la suma de comprobación del archivo en el destino no coincide con el archivo creado. No se registró nada y las copias anteriores están intactas. Comprueba la unidad de destino o el recurso compartido de red y vuelve a iniciar la ejecución.',
    SEVENZIP_NOT_FOUND:
      'No se encontró 7-Zip. Instala 7-Zip o elige el formato ZIP para esta copia de seguridad.',
    BACKUP_ALL_FILES_UNREADABLE:
      'Se encontraron archivos, pero ninguno pudo leerse: no se realizó ninguna copia de seguridad. Comprueba los permisos de acceso de la carpeta de origen.',
    BACKUP_LEDGER_WRITE_FAILED:
      'La copia de seguridad se escribió pero no se pudo registrar en la lista de copias. No aparecerá en el historial y la retención no puede contarla ni eliminarla. Comprueba el espacio libre en disco y vuelve a iniciar la ejecución.',
    'nested-sync-roots':
      'El origen y el destino están uno dentro del otro. Elige dos carpetas separadas para la tarea.',
  },
};

/** The sentence for `code` in `lang`, or undefined for a code without one. */
export function emailReason(
  lang: EmailLanguage,
  code: string | null | undefined,
): string | undefined {
  if (code === null || code === undefined) return undefined;
  const table = EMAIL_REASONS[lang];
  return Object.prototype.hasOwnProperty.call(table, code) ? table[code] : undefined;
}
