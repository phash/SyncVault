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
