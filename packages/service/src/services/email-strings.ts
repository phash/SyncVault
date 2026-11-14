// ---------------------------------------------------------------------------
// SyncVault — texts of the notification mails (review 2026-11-12 #63)
// ---------------------------------------------------------------------------
// The mails were English only, called every Sicherung a "sync job" and
// named no computer. They now follow the UI language the user chose (the
// `language` setting the app stores; German, the default UI language, when
// it is missing or unknown). A small table of its own: the service does not
// load the renderer's i18n bundle.
//
// Placeholders are `{name}`. Values that end up in HTML are escaped by the
// caller BEFORE `fill` — the table itself contains trusted markup only.
// ---------------------------------------------------------------------------

export const EMAIL_LANGUAGES = ['de', 'en', 'it', 'fr', 'es'] as const;
export type EmailLanguage = (typeof EMAIL_LANGUAGES)[number];

/**
 * What finished: a job (copy, mirror, two-way), a workflow that writes a
 * backup (a Sicherung), or any other workflow (review 2026-11-12 #130: a
 * source → move workflow is not a Sicherung — the app calls it "Workflow").
 */
export type RunKind = 'job' | 'workflow' | 'pipeline';

/** The settings key the app stores the UI language under. */
export const LANGUAGE_SETTING_KEY = 'language';

/**
 * Review 2026-11-12 #54 (owner decision): the language of the mails, one
 * for the whole service. In service mode every paired user has their own UI
 * language; before it is set, the mails follow `language` as before.
 */
export const EMAIL_LANGUAGE_SETTING_KEY = 'email_language';

function isEmailLanguage(value: string): value is EmailLanguage {
  return (EMAIL_LANGUAGES as readonly string[]).includes(value);
}

/** `de-DE` → `de`; anything unknown → `de`. */
export function emailLanguage(stored: string | null | undefined): EmailLanguage {
  const base = (stored ?? '').trim().toLowerCase().split(/[-_]/)[0] ?? '';
  return isEmailLanguage(base) ? base : 'de';
}

interface KindTexts {
  /** The noun in the subject, e.g. "Sicherung". */
  noun: string;
  /** Sentences with `{name}` (escaped, already wrapped in <strong>). */
  success: string;
  warning: string;
  failed: string;
}

export interface EmailTexts {
  kinds: Record<RunKind, KindTexts>;
  /** `{host}`, `{noun}`, `{name}`. */
  subjectSuccess: string;
  subjectWarning: string;
  subjectFailed: string;
  titleSuccess: string;
  titleWarning: string;
  titleFailed: string;
  computer: string;
  status: string;
  statusSuccess: string;
  statusWarning: string;
  statusFailed: string;
  reason: string;
  error: string;
  scanned: string;
  copied: string;
  deleted: string;
  skipped: string;
  duration: string;
  finishedAt: string;
  /** Where the details are. */
  runLogHint: string;
  /** `{jobId}`, `{runId}` — a small line for support, not a table row. */
  ids: string;
  footer: string;
  testSubject: string;
  testTitle: string;
  testLine1: string;
  testLine2: string;
  sentAt: string;
  /** #39: a failed run without a message — `{n}` errors. */
  errorCount: string;
}

export const EMAIL_TEXT: Record<EmailLanguage, EmailTexts> = {
  de: {
    kinds: {
      job: {
        noun: 'Job',
        success: 'Der Job {name} wurde erfolgreich abgeschlossen.',
        warning: 'Der Job {name} ist beendet, konnte aber nicht alles verarbeiten.',
        failed: 'Der Job {name} ist fehlgeschlagen.',
      },
      workflow: {
        noun: 'Sicherung',
        success: 'Die Sicherung {name} wurde erfolgreich abgeschlossen.',
        warning: 'Die Sicherung {name} ist beendet, konnte aber nicht alles verarbeiten.',
        failed: 'Die Sicherung {name} ist fehlgeschlagen.',
      },
      pipeline: {
        noun: 'Workflow',
        success: 'Der Workflow {name} wurde erfolgreich abgeschlossen.',
        warning: 'Der Workflow {name} ist beendet, konnte aber nicht alles verarbeiten.',
        failed: 'Der Workflow {name} ist fehlgeschlagen.',
      },
    },
    subjectSuccess: '[SyncVault] {host}: {noun} „{name}“ abgeschlossen',
    subjectWarning: '[SyncVault] {host}: {noun} „{name}“ mit Warnungen beendet',
    subjectFailed: '[SyncVault] {host}: {noun} „{name}“ fehlgeschlagen',
    titleSuccess: 'Erfolgreich abgeschlossen',
    titleWarning: 'Mit Warnungen beendet',
    titleFailed: 'Fehlgeschlagen',
    computer: 'Computer',
    status: 'Ergebnis',
    statusSuccess: 'Erfolgreich',
    statusWarning: 'Warnung',
    statusFailed: 'Fehlgeschlagen',
    reason: 'Grund',
    error: 'Fehler',
    scanned: 'Gefunden',
    copied: 'Kopiert',
    deleted: 'Gelöscht',
    skipped: 'Übersprungen',
    duration: 'Dauer',
    finishedAt: 'Beendet',
    runLogHint: 'Einzelheiten stehen im Verlauf von SyncVault auf diesem Computer.',
    ids: 'Job-ID {jobId} · Lauf-ID {runId}',
    footer: 'SyncVault — Sicherung &amp; Synchronisation',
    testSubject: '[SyncVault] Test-E-Mail von {host}',
    testTitle: 'Test-E-Mail',
    testLine1: 'Dies ist eine Test-E-Mail von <strong>SyncVault</strong>.',
    testLine2: 'Wenn Sie diese E-Mail erhalten, funktionieren die SMTP-Einstellungen.',
    sentAt: 'Gesendet',
    errorCount: '{n} Fehler',
  },
  en: {
    kinds: {
      job: {
        noun: 'Job',
        success: 'The job {name} completed successfully.',
        warning: 'The job {name} finished, but not everything could be processed.',
        failed: 'The job {name} has failed.',
      },
      workflow: {
        noun: 'Backup',
        success: 'The backup {name} completed successfully.',
        warning: 'The backup {name} finished, but not everything could be processed.',
        failed: 'The backup {name} has failed.',
      },
      pipeline: {
        noun: 'Workflow',
        success: 'The workflow {name} completed successfully.',
        warning: 'The workflow {name} finished, but not everything could be processed.',
        failed: 'The workflow {name} has failed.',
      },
    },
    subjectSuccess: '[SyncVault] {host}: {noun} "{name}" completed',
    subjectWarning: '[SyncVault] {host}: {noun} "{name}" finished with warnings',
    subjectFailed: '[SyncVault] {host}: {noun} "{name}" failed',
    titleSuccess: 'Completed',
    titleWarning: 'Finished with warnings',
    titleFailed: 'Failed',
    computer: 'Computer',
    status: 'Result',
    statusSuccess: 'Success',
    statusWarning: 'Warning',
    statusFailed: 'Failed',
    reason: 'Reason',
    error: 'Error',
    scanned: 'Found',
    copied: 'Copied',
    deleted: 'Deleted',
    skipped: 'Skipped',
    duration: 'Duration',
    finishedAt: 'Finished',
    runLogHint: 'The details are in the SyncVault history on this computer.',
    ids: 'Job ID {jobId} · Run ID {runId}',
    footer: 'SyncVault — Backup &amp; Sync',
    testSubject: '[SyncVault] Test email from {host}',
    testTitle: 'Test email',
    testLine1: 'This is a test email from <strong>SyncVault</strong>.',
    testLine2: 'If you received this email, your SMTP settings work.',
    sentAt: 'Sent',
    errorCount: '{n} error(s)',
  },
  it: {
    kinds: {
      job: {
        noun: 'Job',
        success: 'Il job {name} è stato completato correttamente.',
        warning: 'Il job {name} è terminato, ma non è stato possibile elaborare tutto.',
        failed: 'Il job {name} non è riuscito.',
      },
      workflow: {
        noun: 'Backup',
        success: 'Il backup {name} è stato completato correttamente.',
        warning: 'Il backup {name} è terminato, ma non è stato possibile elaborare tutto.',
        failed: 'Il backup {name} non è riuscito.',
      },
      pipeline: {
        noun: 'Workflow',
        success: 'Il workflow {name} è stato completato correttamente.',
        warning: 'Il workflow {name} è terminato, ma non è stato possibile elaborare tutto.',
        failed: 'Il workflow {name} non è riuscito.',
      },
    },
    subjectSuccess: '[SyncVault] {host}: {noun} «{name}» completato',
    subjectWarning: '[SyncVault] {host}: {noun} «{name}» terminato con avvisi',
    subjectFailed: '[SyncVault] {host}: {noun} «{name}» non riuscito',
    titleSuccess: 'Completato',
    titleWarning: 'Terminato con avvisi',
    titleFailed: 'Non riuscito',
    computer: 'Computer',
    status: 'Esito',
    statusSuccess: 'Riuscito',
    statusWarning: 'Avviso',
    statusFailed: 'Non riuscito',
    reason: 'Motivo',
    error: 'Errore',
    scanned: 'Trovati',
    copied: 'Copiati',
    deleted: 'Eliminati',
    skipped: 'Saltati',
    duration: 'Durata',
    finishedAt: 'Terminato',
    runLogHint: 'I dettagli sono nella cronologia di SyncVault su questo computer.',
    ids: 'ID job {jobId} · ID esecuzione {runId}',
    footer: 'SyncVault — Backup e sincronizzazione',
    testSubject: '[SyncVault] E-mail di prova da {host}',
    testTitle: 'E-mail di prova',
    testLine1: 'Questa è un’e-mail di prova di <strong>SyncVault</strong>.',
    testLine2: 'Se la ricevi, le impostazioni SMTP funzionano.',
    sentAt: 'Inviata',
    errorCount: '{n} errori',
  },
  fr: {
    kinds: {
      job: {
        noun: 'Tâche',
        success: 'La tâche {name} s’est terminée avec succès.',
        warning: 'La tâche {name} est terminée, mais tout n’a pas pu être traité.',
        failed: 'La tâche {name} a échoué.',
      },
      workflow: {
        noun: 'Sauvegarde',
        success: 'La sauvegarde {name} s’est terminée avec succès.',
        warning: 'La sauvegarde {name} est terminée, mais tout n’a pas pu être traité.',
        failed: 'La sauvegarde {name} a échoué.',
      },
      pipeline: {
        noun: 'Workflow',
        success: 'Le workflow {name} s’est terminé avec succès.',
        warning: 'Le workflow {name} est terminé, mais tout n’a pas pu être traité.',
        failed: 'Le workflow {name} a échoué.',
      },
    },
    // No participle: "Tâche"/"Sauvegarde" are feminine, "Workflow" masculine.
    subjectSuccess: '[SyncVault] {host} : {noun} « {name} » : succès',
    subjectWarning: '[SyncVault] {host} : {noun} « {name} » : avec des avertissements',
    subjectFailed: '[SyncVault] {host} : {noun} « {name} » : échec',
    titleSuccess: 'Terminée',
    titleWarning: 'Terminée avec des avertissements',
    titleFailed: 'Échec',
    computer: 'Ordinateur',
    status: 'Résultat',
    statusSuccess: 'Réussie',
    statusWarning: 'Avertissement',
    statusFailed: 'Échec',
    reason: 'Motif',
    error: 'Erreur',
    scanned: 'Trouvés',
    copied: 'Copiés',
    deleted: 'Supprimés',
    skipped: 'Ignorés',
    duration: 'Durée',
    finishedAt: 'Terminée le',
    runLogHint: 'Les détails figurent dans l’historique de SyncVault sur cet ordinateur.',
    ids: 'ID de tâche {jobId} · ID d’exécution {runId}',
    footer: 'SyncVault — Sauvegarde et synchronisation',
    testSubject: '[SyncVault] E-mail de test de {host}',
    testTitle: 'E-mail de test',
    testLine1: 'Ceci est un e-mail de test de <strong>SyncVault</strong>.',
    testLine2: 'Si vous le recevez, les paramètres SMTP fonctionnent.',
    sentAt: 'Envoyé le',
    errorCount: '{n} erreur(s)',
  },
  es: {
    kinds: {
      job: {
        noun: 'Trabajo',
        success: 'El trabajo {name} se completó correctamente.',
        warning: 'El trabajo {name} terminó, pero no se pudo procesar todo.',
        failed: 'El trabajo {name} ha fallado.',
      },
      workflow: {
        noun: 'Copia de seguridad',
        success: 'La copia de seguridad {name} se completó correctamente.',
        warning: 'La copia de seguridad {name} terminó, pero no se pudo procesar todo.',
        failed: 'La copia de seguridad {name} ha fallado.',
      },
      pipeline: {
        noun: 'Workflow',
        success: 'El workflow {name} se completó correctamente.',
        warning: 'El workflow {name} terminó, pero no se pudo procesar todo.',
        failed: 'El workflow {name} ha fallado.',
      },
    },
    // No participle: "Trabajo" is masculine, "Copia de seguridad" feminine.
    subjectSuccess: '[SyncVault] {host}: {noun} «{name}»: sin errores',
    subjectWarning: '[SyncVault] {host}: {noun} «{name}»: con advertencias',
    subjectFailed: '[SyncVault] {host}: {noun} «{name}»: con error',
    titleSuccess: 'Sin errores',
    titleWarning: 'Con advertencias',
    titleFailed: 'Error',
    computer: 'Equipo',
    status: 'Resultado',
    statusSuccess: 'Correcto',
    statusWarning: 'Advertencia',
    statusFailed: 'Error',
    reason: 'Motivo',
    error: 'Error',
    scanned: 'Encontrados',
    copied: 'Copiados',
    deleted: 'Eliminados',
    skipped: 'Omitidos',
    duration: 'Duración',
    finishedAt: 'Finalizado',
    runLogHint: 'Los detalles están en el historial de SyncVault en este equipo.',
    ids: 'ID de trabajo {jobId} · ID de ejecución {runId}',
    footer: 'SyncVault — Copia de seguridad y sincronización',
    testSubject: '[SyncVault] Correo de prueba de {host}',
    testTitle: 'Correo de prueba',
    testLine1: 'Este es un correo de prueba de <strong>SyncVault</strong>.',
    testLine2: 'Si lo recibes, la configuración SMTP funciona.',
    sentAt: 'Enviado',
    errorCount: '{n} error(es)',
  },
};

/** Replaces every `{key}` with `values[key]`; unknown placeholders stay. */
export function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => values[key] ?? match);
}

const TIME_FORMATS = new Map<EmailLanguage, Intl.DateTimeFormat>();

/** "13.11.2026, 02:03:12 MEZ": the service's local time, with its zone. */
export function formatMailTime(lang: EmailLanguage, epochMs: number): string {
  let format = TIME_FORMATS.get(lang);
  if (!format) {
    format = new Intl.DateTimeFormat(lang, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZoneName: 'short',
    });
    TIME_FORMATS.set(lang, format);
  }
  return format.format(epochMs);
}

const COUNT_FORMATS = new Map<EmailLanguage, Intl.NumberFormat>();

/** Review 2026-11-12 #130: "48.213" / "48,213" — a count in the mail's language. */
export function formatMailCount(lang: EmailLanguage, n: number): string {
  let format = COUNT_FORMATS.get(lang);
  if (!format) {
    format = new Intl.NumberFormat(lang);
    COUNT_FORMATS.set(lang, format);
  }
  return format.format(n);
}

/** "45 s", "5 min 3 s", "2 h 5 min" — units shared by every shipped language. */
export function formatMailDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const total = Math.round(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return minutes > 0 ? `${hours} h ${minutes} min` : `${hours} h`;
  if (minutes > 0) return seconds > 0 ? `${minutes} min ${seconds} s` : `${minutes} min`;
  return `${seconds} s`;
}
