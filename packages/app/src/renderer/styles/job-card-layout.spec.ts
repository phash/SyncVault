// ---------------------------------------------------------------------------
// SyncVault — job card header keeps the job name readable (review 2026-11-12 #9)
// ---------------------------------------------------------------------------
// The card header is one flex row: [glyph · name · status word] [actions].
// #64 gave the actions words and `max-width: 70%; flex-shrink: 0`, so on a
// ~445 px card (two columns at the default 1200x800 window) the name was
// left with one letter — „D…“ — and with nothing at all next to
// „Fehlgeschlagen“. jsdom does no layout, so this spec pins the CSS contract
// that prevents it; e2e/tests/33-job-card-layout.spec.ts measures it.
//   - the header wraps, so the actions move below the name instead of
//     squeezing it;
//   - the status+name block keeps a real minimum width;
//   - the actions have no width cap of their own and may shrink.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { declarationFor, parseCssRules } from '../test-utils/css-rules.js';

const rules = parseCssRules(readFileSync(path.join(__dirname, 'components.css'), 'utf8'));
const get = (selector: string, property: string): string | undefined =>
  declarationFor(rules, selector, property);

/** `10rem` / `160px` → px at the 16px root size; anything else → 0. */
function toPx(value: string | undefined): number {
  const m = (value ?? '').trim().match(/^([\d.]+)(rem|px)$/);
  if (m === null) return 0;
  return Number(m[1]) * (m[2] === 'rem' ? 16 : 1);
}

describe('job card header layout', () => {
  it('wraps, so the actions can move below the name', () => {
    expect(get('.sv-job-card__header', 'flex-wrap')).toBe('wrap');
  });

  it('keeps the status + name block at least 10rem wide', () => {
    expect(toPx(get('.sv-job-card__toggle', 'min-width'))).toBeGreaterThanOrEqual(160);
  });

  it('gives the actions no width cap and lets them shrink', () => {
    expect(get('.sv-job-card__actions', 'max-width')).toBeUndefined();
    expect(get('.sv-job-card__actions', 'flex-shrink')).toBeUndefined();
    expect(get('.sv-job-card__actions', 'flex')).toBe('0 1 auto');
    expect(get('.sv-job-card__actions', 'flex-wrap')).toBe('wrap');
  });

  it('lets the name shrink inside the block (ellipsis, never zero by construction)', () => {
    expect(get('.sv-job-card__name', 'min-width')).toBe('0');
    expect(get('.sv-job-card__name', 'text-overflow')).toBe('ellipsis');
  });
});
