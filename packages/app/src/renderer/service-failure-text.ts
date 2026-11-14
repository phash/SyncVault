// ---------------------------------------------------------------------------
// SyncVault — text for the fatal "service failed to start" screen (APP-29)
// ---------------------------------------------------------------------------
// This screen replaces the whole UI (service-failure-screen.ts), possibly before i18next has loaded the
// user's lazy locale chunk (or when the service — which stores the language
// setting — is exactly what failed). So it carries its own tiny table and
// picks a language from the candidates it is given: the active i18next
// language first, then `navigator.language`, then German.
// ---------------------------------------------------------------------------

export interface ServiceFailureText {
  title: string;
  hint: string;
  unknownError: string;
  /** Button: quit and start SyncVault again. */
  restart: string;
  /** Button: close the window (the frameless window has no other control). */
  close: string;
  /** Shown while a start is still running after a long time (slow-start.ts). */
  slowStart: string;
  /** Appended to it; `{step}` is the start phase (for a support request). */
  slowStartStep: string;
}

type Lang = 'de' | 'en' | 'it' | 'fr' | 'es';

export const SERVICE_FAILURE_TEXT: Readonly<Record<Lang, ServiceFailureText>> = {
  de: {
    title: 'SyncVault konnte den Hintergrunddienst nicht starten',
    hint: 'Bitte starten Sie SyncVault neu. Details stehen in service-error.log im SyncVault-Datenordner.',
    unknownError: 'Unbekannter Fehler',
    restart: 'SyncVault neu starten',
    close: 'Fenster schließen',
    slowStart:
      'Der Start dauert länger als erwartet. SyncVault versucht es weiter – bitte noch einen Moment Geduld. Bleibt das so, starten Sie SyncVault neu.',
    slowStartStep: '(Schritt: {step})',
  },
  en: {
    title: 'SyncVault could not start its service',
    hint: 'Please restart SyncVault. Details are in service-error.log in the SyncVault data folder.',
    unknownError: 'Unknown error',
    restart: 'Restart SyncVault',
    close: 'Close window',
    slowStart:
      'Starting is taking longer than expected. SyncVault keeps trying – please wait a moment. If this stays, restart SyncVault.',
    slowStartStep: '(Step: {step})',
  },
  it: {
    title: 'SyncVault non è riuscito ad avviare il servizio',
    hint: 'Riavvia SyncVault. I dettagli si trovano in service-error.log nella cartella dati di SyncVault.',
    unknownError: 'Errore sconosciuto',
    restart: 'Riavvia SyncVault',
    close: 'Chiudi finestra',
    slowStart:
      "L'avvio richiede più tempo del previsto. SyncVault continua a provare – attendi ancora un momento. Se non cambia, riavvia SyncVault.",
    slowStartStep: '(Passaggio: {step})',
  },
  fr: {
    title: "SyncVault n'a pas pu démarrer son service",
    hint: 'Veuillez redémarrer SyncVault. Les détails se trouvent dans service-error.log, dans le dossier de données de SyncVault.',
    unknownError: 'Erreur inconnue',
    restart: 'Redémarrer SyncVault',
    close: 'Fermer la fenêtre',
    slowStart:
      'Le démarrage prend plus de temps que prévu. SyncVault continue d’essayer – patientez encore un instant. Si rien ne change, redémarrez SyncVault.',
    slowStartStep: '(Étape : {step})',
  },
  es: {
    title: 'SyncVault no pudo iniciar su servicio',
    hint: 'Reinicia SyncVault. Encontrarás los detalles en service-error.log, en la carpeta de datos de SyncVault.',
    unknownError: 'Error desconocido',
    restart: 'Reiniciar SyncVault',
    close: 'Cerrar ventana',
    slowStart:
      'El inicio tarda más de lo esperado. SyncVault sigue intentándolo – espera un momento. Si no cambia, reinicia SyncVault.',
    slowStartStep: '(Paso: {step})',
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
