// ---------------------------------------------------------------------------
// SyncVault — e-mail texts agree with their nouns
// ---------------------------------------------------------------------------
// Spanish: "Trabajo" is masculine, "Copia de seguridad" feminine. One
// masculine participle for both made every Sicherung mail's subject
// ungrammatical ("Copia de seguridad «Diario» completado").
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { EMAIL_TEXT, fill } from './email-strings.js';

describe('Spanish subjects of a Sicherung (workflow) mail', () => {
  const es = EMAIL_TEXT.es;
  const values = { host: 'PC1', noun: es.kinds.workflow.noun, name: 'Diario' };

  it.each(['subjectSuccess', 'subjectWarning', 'subjectFailed'] as const)(
    '%s carries no masculine participle',
    (key) => {
      expect(fill(es[key], values)).not.toMatch(/\b(completado|terminado|finalizado)\b/i);
    },
  );

  it.each(['titleSuccess', 'titleWarning'] as const)(
    '%s carries no masculine participle',
    (key) => {
      expect(es[key]).not.toMatch(/\b(completado|terminado|finalizado)\b/i);
    },
  );
});

// Review of fix run 4: French "Tâche" and "Sauvegarde" are feminine,
// "Workflow" masculine — a gendered participle ("terminée") fits only two of
// the three. The subjects follow the Spanish pattern: no participle at all.
describe('French subjects fit every kind of run', () => {
  const fr = EMAIL_TEXT.fr;

  it.each(['subjectSuccess', 'subjectWarning', 'subjectFailed'] as const)(
    '%s carries no gendered participle',
    (key) => {
      for (const kind of ['job', 'workflow', 'pipeline'] as const) {
        const text = fill(fr[key], { host: 'PC1', noun: fr.kinds[kind].noun, name: 'Quotidien' });
        expect(text).not.toMatch(/\b(terminée?s?|réussie?)\b/i);
        expect(text).toContain('Quotidien');
      }
    },
  );
});
