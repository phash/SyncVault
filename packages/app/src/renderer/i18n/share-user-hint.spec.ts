// ---------------------------------------------------------------------------
// SyncVault — the share dialog says how a bare user name is used
// ---------------------------------------------------------------------------
// VM finding before 0.12.0: in the hardened service a bare NAS user name
// failed with Win32 1312, so the service connects it as `<server>\name`
// (`qualifiedShareUser`). The hint under the user field names both forms and
// what a bare name becomes, in every locale.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import de from './locales/de.json';
import en from './locales/en.json';
import it_ from './locales/it.json';
import fr from './locales/fr.json';
import es from './locales/es.json';

const LOCALES = { de, en, it: it_, fr, es };

describe('settings.shares.userHint (VM finding, 1312)', () => {
  it.each(Object.entries(LOCALES))(
    '%s names a bare and a qualified user and what a bare one becomes',
    (_l, tree) => {
      const hint = tree.settings.shares.userHint;
      expect(hint).toMatch(/\bbackup\b/);
      expect(hint).toContain('NAS\\backup');
      // "<server>\<name>" in the locale's words.
      expect(hint).toMatch(/\w+\\\w+\s*$/);
    },
  );
});
