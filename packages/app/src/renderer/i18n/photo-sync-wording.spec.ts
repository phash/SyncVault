// ---------------------------------------------------------------------------
// SyncVault — Photo-Sync says "copy", because it copies (review 2026-11-12 #181)
// ---------------------------------------------------------------------------
// /photo-sync/execute copies every photo and never touches the original. The
// hint, the tab label and the help text used to say the photos are MOVED, so
// a user expected an empty source folder and found two copies of everything.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import de from './locales/de.json';
import en from './locales/en.json';
import es from './locales/es.json';
import fr from './locales/fr.json';
import itLocale from './locales/it.json';

const MOVE_WORDS = /verschieb|verschoben|\bmove|spost|déplac|mov(er|imiento)/i;

const LOCALES = [
  ['de', de, /kopi/i],
  ['en', en, /cop(y|ie)/i],
  ['it', itLocale, /copi/i],
  ['fr', fr, /copi/i],
  ['es', es, /copi/i],
] as const;

describe('Photo-Sync wording (#181)', () => {
  for (const [code, locale, copyWord] of LOCALES) {
    it(`${code}: never says the photos are moved, and says they are copied`, () => {
      const texts = [
        locale.photoSync.destDirHint,
        locale.photoSync.tab.moves,
        locale.help.body.photoSync.p2,
      ];
      for (const text of texts) expect(text).not.toMatch(MOVE_WORDS);
      expect(locale.photoSync.destDirHint).toMatch(copyWord);
      expect(locale.photoSync.tab.moves).toMatch(copyWord);
      expect(locale.help.body.photoSync.p2).toMatch(copyWord);
    });
  }

  it('the shipped manual does not call the planned copies "Verschiebungen"', () => {
    // Vitest injects `__dirname`; `import.meta.url` is not a file URL here.
    const manual = readFileSync(
      path.resolve(__dirname, '..', '..', '..', 'docs', 'manual', 'index.html'),
      'utf8',
    );
    const section = manual.slice(manual.indexOf('Foto-Sync liest EXIF'));
    expect(section.slice(0, 800)).not.toMatch(/Verschiebungen|optionales Zielverzeichnis/);
  });
});

// The raw service error often has no trailing period: "{{error}} Bereits
// kopierte …" ran two sentences together. And an unreadable FOLDER is one
// entry in the failed list — "1 Foto(s)" undercounted a whole skipped folder.
describe('Photo-Sync stop and failure notices', () => {
  const FOLDER = [/Ordner/, /folder/i, /cartell/i, /dossier/i, /carpeta/i] as const;
  LOCALES.forEach(([code, locale], i) => {
    it(`${code}: the error is set off from the next sentence; folders are named`, () => {
      expect(locale.photoSync.executeStopped).not.toMatch(/\{\{error\}\}\s+\p{Lu}/u);
      expect(locale.photoSync.failedNotice).toMatch(FOLDER[i] ?? /$^/);
    });
  });
});
