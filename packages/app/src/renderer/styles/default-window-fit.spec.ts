// ---------------------------------------------------------------------------
// SyncVault — Verlauf table and Settings tabs fit the default 1200x800 window
// ---------------------------------------------------------------------------
// 0.10.7 added "Ø Geschwindigkeit" and the review added "Dauer". With the
// generic 16 px cell padding the nine columns needed 935 px in a 910 px
// card: the table scrolled sideways and cut the log button column off. The
// run table keeps 12 px on each side of a cell, which (measured in the
// Electron window) brings it back to 910 px. The Settings tab strip had the
// same problem: the German labels needed 938 px of 912 and the last tab
// ("Info") sat half outside a strip whose scrollbar is hidden. 12 px per
// side frees 64 px there. jsdom does no layout, so this spec pins the CSS;
// e2e/tests/04-screenshots.spec.ts measures both in the Electron window.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { declarationFor, parseCssRules } from '../test-utils/css-rules.js';

const rules = parseCssRules(readFileSync(path.join(__dirname, 'components.css'), 'utf8'));

describe('Verlauf run table layout', () => {
  it.each(['.sv-table--runs .sv-table__th', '.sv-table--runs .sv-table__td'])(
    '%s keeps 12 px of padding on each side',
    (selector) => {
      expect(declarationFor(rules, selector, 'padding-inline')).toBe('var(--sv-space-3)');
    },
  );
});

describe('tab strip layout', () => {
  it('keeps 12 px on each side of a tab label', () => {
    expect(declarationFor(rules, '.sv-tabs__tab', 'padding')).toBe(
      'var(--sv-space-2) var(--sv-space-3)',
    );
  });
});
