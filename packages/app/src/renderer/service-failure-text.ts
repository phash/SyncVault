// ---------------------------------------------------------------------------
// SyncVault — text for the fatal "service failed to start" screen (APP-29)
// ---------------------------------------------------------------------------
// This screen replaces the whole UI, possibly before i18next has loaded the
// user's lazy locale chunk (or when the service — which stores the language
// setting — is exactly what failed). So it carries its own tiny table and
// picks a language from the candidates it is given: the active i18next
// language first, then `navigator.language`, then German.
// ---------------------------------------------------------------------------

export interface ServiceFailureText {
  title: string;
  hint: string;
  unknownError: string;
}

type Lang = 'de' | 'en' | 'it' | 'fr' | 'es';

export const SERVICE_FAILURE_TEXT: Readonly<Record<Lang, ServiceFailureText>> = {
  de: {
    title: 'SyncVault konnte den Service nicht starten',
    hint: 'Bitte starten Sie SyncVault neu. Details stehen in service-error.log im SyncVault-Datenordner.',
    unknownError: 'Unbekannter Fehler',
  },
  en: {
    title: 'SyncVault could not start its service',
    hint: 'Please restart SyncVault. Details are in service-error.log in the SyncVault data folder.',
    unknownError: 'Unknown error',
  },
  it: {
    title: 'SyncVault non è riuscito ad avviare il servizio',
    hint: 'Riavvia SyncVault. I dettagli si trovano in service-error.log nella cartella dati di SyncVault.',
    unknownError: 'Errore sconosciuto',
  },
  fr: {
    title: "SyncVault n'a pas pu démarrer son service",
    hint: 'Veuillez redémarrer SyncVault. Les détails se trouvent dans service-error.log, dans le dossier de données de SyncVault.',
    unknownError: 'Erreur inconnue',
  },
  es: {
    title: 'SyncVault no pudo iniciar su servicio',
    hint: 'Reinicia SyncVault. Encontrarás los detalles en service-error.log, en la carpeta de datos de SyncVault.',
    unknownError: 'Error desconocido',
  },
};

function toLang(candidate: string | undefined): Lang | null {
  if (!candidate) return null;
  const base = candidate.toLowerCase().split(/[-_]/)[0];
  return base === 'de' || base === 'en' || base === 'it' || base === 'fr' || base === 'es'
    ? base
    : null;
}

/** Text in the first supported language among `candidates`, else German. */
export function serviceFailureText(
  candidates: ReadonlyArray<string | undefined>,
): ServiceFailureText {
  for (const c of candidates) {
    const lang = toLang(c);
    if (lang) return SERVICE_FAILURE_TEXT[lang];
  }
  return SERVICE_FAILURE_TEXT.de;
}
