// ---------------------------------------------------------------------------
// SyncVault — the page toast stays in view (review 2026-11-12 #55)
// ---------------------------------------------------------------------------
// A failed "Start" on the Dashboard or the Jobs page was announced in a toast
// at the very top of the scrolling page — thousands of pixels above the
// button the user had just clicked. jsdom has no layout, so the contract is
// asserted on the stylesheet: the wrapper sticks to the top of the viewport.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseCssRules, selectorsOf } from '../test-utils/css-rules.js';

const components = parseCssRules(readFileSync(path.join(__dirname, 'components.css'), 'utf8'));

describe('.sv-page-toast', () => {
  it('sticks to the top of the scrolling page', () => {
    const rule = components.find((r) => selectorsOf(r).includes('.sv-page-toast'));
    expect(rule?.declarations.get('position')).toBe('sticky');
    expect(rule?.declarations.get('top')).toBeDefined();
    expect(rule?.declarations.get('z-index')).toBeDefined();
  });
});
