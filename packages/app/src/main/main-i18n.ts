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
  'tray.statusError': 'Fehler',
  'tray.quit': 'Beenden',
  'tray.tooltip': 'SyncVault – {status}',
  'serviceError.title': 'SyncVault – Service-Fehler',
  'serviceError.body':
    'Der eingebettete Service konnte nicht gestartet werden.\n\n{error}\n\nDetails: {logPath}',
  'common.unknownError': 'Unbekannter Fehler',
  'common.cancel': 'Abbrechen',
  'confirm.quitTitle': 'SyncVault beenden?',
  'confirm.quitMessage': '{count} Synchronisierung(en) laufen gerade.',
  'confirm.quitDetail':
    'Beim Beenden werden laufende Synchronisierungen nach der aktuellen Datei abgebrochen. Nicht kopierte Dateien werden beim nächsten Lauf übertragen.',
  'confirm.quitAction': 'Trotzdem beenden',
  'confirm.installTitle': 'Update jetzt installieren?',
  'confirm.installMessage': '{count} Synchronisierung(en) laufen gerade.',
  'confirm.installDetail':
    'Für die Installation wird SyncVault beendet. Laufende Synchronisierungen werden nach der aktuellen Datei abgebrochen.',
  'confirm.installAction': 'Trotzdem installieren',
  'restore.jobsRunning':
    'Die Wiederherstellung wurde nicht gestartet, weil noch {count} Synchronisierung(en) laufen. Warte, bis sie fertig sind, oder brich sie ab.',
  'restore.serviceMode':
    'SyncVault läuft als Windows-Dienst. Die Wiederherstellung hier würde nur die ungenutzte Datenbank dieser App ändern, nicht die des Dienstes. Stelle die Sicherung als Administrator mit „syncvault restore <Sicherung> --service“ wieder her, während der Dienst gestoppt ist.',
  'serviceError.portInUse':
    'Port 7432 wird von einem anderen Programm oder einer anderen SyncVault-Instanz belegt. Beende das andere Programm und starte SyncVault neu.',
} as const;

export type MainStringKey = keyof typeof DE;
type StringTable = Record<MainStringKey, string>;

const EN: StringTable = {
  'tray.showHide': 'Show / Hide',
  'tray.status': 'Status: {status}',
  'tray.statusIdle': 'Idle',
  'tray.statusRunning': 'Syncing…',
  'tray.statusError': 'Error',
  'tray.quit': 'Quit',
  'tray.tooltip': 'SyncVault – {status}',
  'serviceError.title': 'SyncVault – Service error',
  'serviceError.body':
    'The embedded service could not be started.\n\n{error}\n\nDetails: {logPath}',
  'common.unknownError': 'Unknown error',
  'common.cancel': 'Cancel',
  'confirm.quitTitle': 'Quit SyncVault?',
  'confirm.quitMessage': '{count} sync(s) are running right now.',
  'confirm.quitDetail':
    'Quitting stops running syncs after the current file. Files not copied yet are transferred on the next run.',
  'confirm.quitAction': 'Quit anyway',
  'confirm.installTitle': 'Install the update now?',
  'confirm.installMessage': '{count} sync(s) are running right now.',
  'confirm.installDetail':
    'SyncVault quits to install the update. Running syncs are stopped after the current file.',
  'confirm.installAction': 'Install anyway',
  'restore.jobsRunning':
    'The restore was not started because {count} sync(s) are still running. Please wait for them to finish or cancel them.',
  'restore.serviceMode':
    'SyncVault runs as a Windows service. Restoring here would only change this app\'s unused database, not the service\'s. Restore the backup as an administrator with "syncvault restore <backup> --service" while the service is stopped.',
  'serviceError.portInUse':
    'Port 7432 is used by another program or another SyncVault instance. Close the other program and start SyncVault again.',
};

const IT: StringTable = {
  'tray.showHide': 'Mostra / Nascondi',
  'tray.status': 'Stato: {status}',
  'tray.statusIdle': 'Pronto',
  'tray.statusRunning': 'Sincronizzazione…',
  'tray.statusError': 'Errore',
  'tray.quit': 'Esci',
  'tray.tooltip': 'SyncVault – {status}',
  'serviceError.title': 'SyncVault – Errore del servizio',
  'serviceError.body':
    'Impossibile avviare il servizio integrato.\n\n{error}\n\nDettagli: {logPath}',
  'common.unknownError': 'Errore sconosciuto',
  'common.cancel': 'Annulla',
  'confirm.quitTitle': 'Uscire da SyncVault?',
  'confirm.quitMessage': '{count} sincronizzazione/i in corso.',
  'confirm.quitDetail':
    "Uscendo, le sincronizzazioni in corso vengono interrotte dopo il file attuale. I file non ancora copiati verranno trasferiti all'esecuzione successiva.",
  'confirm.quitAction': 'Esci comunque',
  'confirm.installTitle': "Installare ora l'aggiornamento?",
  'confirm.installMessage': '{count} sincronizzazione/i in corso.',
  'confirm.installDetail':
    "Per l'installazione SyncVault viene chiuso. Le sincronizzazioni in corso vengono interrotte dopo il file attuale.",
  'confirm.installAction': 'Installa comunque',
  'restore.jobsRunning':
    'Il ripristino non è stato avviato perché {count} sincronizzazione/i sono ancora in corso. Attendi che terminino o annullale.',
  'restore.serviceMode':
    'SyncVault è in esecuzione come servizio Windows. Il ripristino qui modificherebbe solo il database inutilizzato di questa app, non quello del servizio. Ripristina il backup come amministratore con "syncvault restore <backup> --service" mentre il servizio è arrestato.',
  'serviceError.portInUse':
    "La porta 7432 è usata da un altro programma o da un'altra istanza di SyncVault. Chiudi l'altro programma e riavvia SyncVault.",
};

const FR: StringTable = {
  'tray.showHide': 'Afficher / Masquer',
  'tray.status': 'État : {status}',
  'tray.statusIdle': 'Prêt',
  'tray.statusRunning': 'Synchronisation…',
  'tray.statusError': 'Erreur',
  'tray.quit': 'Quitter',
  'tray.tooltip': 'SyncVault – {status}',
  'serviceError.title': 'SyncVault – Erreur du service',
  'serviceError.body': "Le service intégré n'a pas pu démarrer.\n\n{error}\n\nDétails : {logPath}",
  'common.unknownError': 'Erreur inconnue',
  'common.cancel': 'Annuler',
  'confirm.quitTitle': 'Quitter SyncVault ?',
  'confirm.quitMessage': '{count} synchronisation(s) en cours.',
  'confirm.quitDetail':
    'En quittant, les synchronisations en cours sont arrêtées après le fichier actuel. Les fichiers non encore copiés seront transférés lors de la prochaine exécution.',
  'confirm.quitAction': 'Quitter quand même',
  'confirm.installTitle': 'Installer la mise à jour maintenant ?',
  'confirm.installMessage': '{count} synchronisation(s) en cours.',
  'confirm.installDetail':
    'SyncVault se ferme pour installer la mise à jour. Les synchronisations en cours sont arrêtées après le fichier actuel.',
  'confirm.installAction': 'Installer quand même',
  'restore.jobsRunning':
    "La restauration n'a pas été lancée car {count} synchronisation(s) sont encore en cours. Attendez qu'elles se terminent ou annulez-les.",
  'restore.serviceMode':
    "SyncVault s'exécute en tant que service Windows. Une restauration ici ne modifierait que la base de données inutilisée de cette application, pas celle du service. Restaurez la sauvegarde en tant qu'administrateur avec « syncvault restore <sauvegarde> --service » pendant que le service est arrêté.",
  'serviceError.portInUse':
    "Le port 7432 est utilisé par un autre programme ou une autre instance de SyncVault. Fermez l'autre programme et redémarrez SyncVault.",
};

const ES: StringTable = {
  'tray.showHide': 'Mostrar / Ocultar',
  'tray.status': 'Estado: {status}',
  'tray.statusIdle': 'Listo',
  'tray.statusRunning': 'Sincronizando…',
  'tray.statusError': 'Error',
  'tray.quit': 'Salir',
  'tray.tooltip': 'SyncVault – {status}',
  'serviceError.title': 'SyncVault – Error del servicio',
  'serviceError.body':
    'No se pudo iniciar el servicio integrado.\n\n{error}\n\nDetalles: {logPath}',
  'common.unknownError': 'Error desconocido',
  'common.cancel': 'Cancelar',
  'confirm.quitTitle': '¿Salir de SyncVault?',
  'confirm.quitMessage': 'Hay {count} sincronización(es) en curso.',
  'confirm.quitDetail':
    'Al salir, las sincronizaciones en curso se detienen tras el archivo actual. Los archivos aún no copiados se transferirán en la próxima ejecución.',
  'confirm.quitAction': 'Salir de todos modos',
  'confirm.installTitle': '¿Instalar la actualización ahora?',
  'confirm.installMessage': 'Hay {count} sincronización(es) en curso.',
  'confirm.installDetail':
    'SyncVault se cierra para instalar la actualización. Las sincronizaciones en curso se detienen tras el archivo actual.',
  'confirm.installAction': 'Instalar de todos modos',
  'restore.jobsRunning':
    'La restauración no se inició porque todavía hay {count} sincronización(es) en curso. Espera a que terminen o cancélalas.',
  'restore.serviceMode':
    'SyncVault se ejecuta como servicio de Windows. Restaurar aquí solo cambiaría la base de datos sin uso de esta aplicación, no la del servicio. Restaura la copia como administrador con "syncvault restore <backup> --service" mientras el servicio está detenido.',
  'serviceError.portInUse':
    'El puerto 7432 lo usa otro programa u otra instancia de SyncVault. Cierra el otro programa y vuelve a iniciar SyncVault.',
};

export const MAIN_STRINGS: Readonly<Record<MainLocale, StringTable>> = {
  de: DE,
  en: EN,
  it: IT,
  fr: FR,
  es: ES,
};

function isMainLocale(value: string): value is MainLocale {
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
