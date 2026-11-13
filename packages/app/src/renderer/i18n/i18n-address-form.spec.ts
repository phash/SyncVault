// ---------------------------------------------------------------------------
// German texts address the user as "Sie" (review 2026-11-12 #99)
// ---------------------------------------------------------------------------
// The first-run path switched between "Sie" (empty states, settings) and
// "du" (job builder, pairing, AI assistant). The app speaks "Sie".

import { describe, it, expect } from 'vitest';
import de from './locales/de.json';
import itLocale from './locales/it.json';
import es from './locales/es.json';
import { MAIN_STRINGS } from '../../main/main-i18n';
import { SERVICE_FAILURE_TEXT } from '../service-failure-text';

function values(node: unknown, path = ''): Array<[string, string]> {
  if (typeof node === 'string') return [[path, node]];
  if (typeof node !== 'object' || node === null) return [];
  return Object.entries(node).flatMap(([k, v]) => values(v, path ? `${path}.${k}` : k));
}

const DU_FORM =
  /\b(du|dich|dir|dein|deine|deinen|deinem|deiner|deines)\b|\bBitte gib\b|\bversuche es\b|\bBeende\b|\bPrüfe\b|\bWähle\b|\bEntferne\b|\bErstelle\b/i;

// Review 2026-11-12 #174: imperatives of the error paths. Case-sensitive,
// so a first-person "wenn ich es manuell starte" is not one of them.
const DU_IMPERATIVE =
  /\bStarte\b|\bstarte (SyncVault|den|die|das)\b|\bMelde\b|\b[Rr]ichte (den|die|das)\b|\bWarte\b|\bbrich\b|\bStelle die\b|\bAktualisiere\b/;

function isDuForm(text: string): boolean {
  return DU_FORM.test(text) || DU_IMPERATIVE.test(text);
}

describe('German address form', () => {
  it('uses "Sie", never "du"', () => {
    const offenders = values(de)
      // `{{dir}}` and the like are placeholders, not words.
      .map(([key, text]) => [key, text.replace(/\{\{[^}]*\}\}/g, '')] as const)
      .filter(([, text]) => isDuForm(text))
      .map(([key]) => key);
    expect(offenders).toEqual([]);
  });

  // Review 2026-11-12 #174: the error paths — native message boxes of the
  // main process and the fatal start screen — still said "du".
  it.each([
    ['the main-process texts', MAIN_STRINGS.de],
    ['the service failure screen', SERVICE_FAILURE_TEXT.de],
  ])('%s use "Sie", never "du"', (_label, table) => {
    const offenders = values(table)
      .map(([key, text]) => [key, text.replace(/\{[^}]*\}/g, '')] as const)
      .filter(([, text]) => isDuForm(text))
      .map(([key]) => key);
    expect(offenders).toEqual([]);
  });
});

// Review 2026-11-12 #175: Italian and Spanish switched register inside one
// screen (a builder error in "tu", the run error next to it as an
// impersonal infinitive / "usted"). Both speak informally, as most of
// their texts already did.
function offenders(table: unknown, form: RegExp): string[] {
  return values(table)
    .map(([key, text]) => [key, text.replace(/\{\{[^}]*\}\}/g, '')] as const)
    .filter(([, text]) => form.test(text))
    .map(([key]) => key);
}

/** Infinitive used as an instruction: at the start of a sentence or after "quindi"/"e". */
const IT_INFINITIVE_IMPERATIVE =
  /(^|[.:!?—–]\s*|\(\s*)(Verificare|Aprire|Creare|Inserire|Fornire|Scegliere|Rimuovere|Chiudere|Controllare|Selezionare|Riprovare(?! non| di solito)|Attendere|Installare|Correggere|Indicare|Collegare|Avviare|Riavviare|Usare|Utilizzare|Impostare|Aggiungere|Concedere)\b|\b(quindi|poi|e) (avviare|riavviare|riprovare)\b/;

const ES_USTED =
  /\b(Compruebe|Seleccione|Introduzca|Elija|Elimine|Corrija|Revise|Espere|Inténtelo|vuelva|Cree|Abra|Inicie|Haga|Autorícela|Cámbiele|muévalo|cierre|Cierre|Conecte|Instale|Indique|Use|Utilice|Añada|Asegúrese|Configure|Reinicie|Pruebe|Escriba|Guarde|Introduce su|Pulse|Haga clic|Controle|instale|cree|corrija|cambie (?:la|a)|Corríjala|se entera)\b|\b(su|sus) (primer|primera|archivos|clave|entrada|equipo|datos|carpetas?|copias?|trabajos?|cuenta|contraseña|bandeja|navegador|sesión|ajustes|dispositivo|fotos)\b|\busted\b/;

describe('Italian and Spanish address form', () => {
  it('Italian says "tu", not the impersonal infinitive', () => {
    expect(offenders(itLocale, IT_INFINITIVE_IMPERATIVE)).toEqual([]);
  });

  it('Spanish says "tú", not "usted"', () => {
    expect(offenders(es, ES_USTED)).toEqual([]);
  });
});
