// ---------------------------------------------------------------------------
// SyncVault — text contrast of the muted and status tokens (review 2026-11-12 #71)
// ---------------------------------------------------------------------------
// Muted text (timestamps, hints, the original path on the Undo page) and the
// status colours (badges such as „Überschreiben“, the activity feed's
// „Erfolgreich“ / „Warnung“) are normal-size text, so they need 4.5:1. The
// dark muted grey measured 3.34:1 on cards; the light status colours
// 2.9–4.28:1 on their own badge tint. Badge tints are translucent: they are
// blended over the surface the badge sits on before the ratio is computed.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  contrastRatio,
  declarationFor,
  parseCssRules,
  parseHexColor,
  resolveVar,
  themeTokens,
  type Rgb,
} from '../test-utils/css-rules.js';

const tokenRules = parseCssRules(readFileSync(path.join(__dirname, 'tokens.css'), 'utf8'));
const componentRules = parseCssRules(readFileSync(path.join(__dirname, 'components.css'), 'utf8'));

const THEMES = ['dark', 'light'] as const;
const STATUSES = ['success', 'warning', 'error', 'info'] as const;
const SURFACES = ['--sv-surface-card', '--sv-surface-base', '--sv-surface-sunken'] as const;

const RGBA = /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)$/;

/** A hex colour, or an rgba() tint composited over `behind`. */
function over(value: string, behind: Rgb): Rgb {
  const m = value.trim().match(RGBA);
  if (m === null) return parseHexColor(value);
  const alpha = Number(m[4]);
  const mix = (c: string | undefined, b: number): number =>
    Math.round(Number(c) * alpha + b * (1 - alpha));
  return [mix(m[1], behind[0]), mix(m[2], behind[1]), mix(m[3], behind[2])];
}

describe('the tint blend', () => {
  it('composites a translucent colour over its surface', () => {
    expect(over('rgba(0, 0, 0, 0.5)', [255, 255, 255])).toEqual([128, 128, 128]);
    expect(over('#123456', [0, 0, 0])).toEqual([0x12, 0x34, 0x56]);
  });
});

describe.each(THEMES)('token text contrast — %s theme', (theme) => {
  const tokens = themeTokens(tokenRules, theme);
  const hex = (name: string): Rgb => parseHexColor(resolveVar(`var(${name})`, tokens));

  it.each(SURFACES)('muted text reaches 4.5:1 on %s', (surface) => {
    expect(contrastRatio(hex('--sv-text-muted'), hex(surface))).toBeGreaterThanOrEqual(4.5);
  });

  describe.each(STATUSES)('status %s', (status) => {
    it.each(SURFACES)('reaches 4.5:1 as plain text on %s', (surface) => {
      expect(contrastRatio(hex(`--sv-status-${status}`), hex(surface))).toBeGreaterThanOrEqual(4.5);
    });

    it.each(SURFACES)('reaches 4.5:1 on its badge tint over %s', (surface) => {
      const tint = over(resolveVar(`var(--sv-status-${status}-bg)`, tokens), hex(surface));
      expect(contrastRatio(hex(`--sv-status-${status}`), tint)).toBeGreaterThanOrEqual(4.5);
    });
  });

  it.each([
    '.sv-badge--overwrite',
    '.sv-badge--delete',
    '.sv-badge--success',
    '.sv-badge--warning',
    '.sv-badge--info',
  ])('%s reaches 4.5:1 on a card', (selector) => {
    const color = declarationFor(componentRules, selector, 'color');
    const background = declarationFor(componentRules, selector, 'background');
    if (color === undefined || background === undefined) {
      throw new Error(`${selector} declares no color/background`);
    }
    const tint = over(resolveVar(background, tokens), hex('--sv-surface-card'));
    expect(contrastRatio(parseHexColor(resolveVar(color, tokens)), tint)).toBeGreaterThanOrEqual(
      4.5,
    );
  });

  it.each(['.sv-activity-feed__status--success', '.sv-activity-feed__status--warning'])(
    '%s reaches 4.5:1 on a card',
    (selector) => {
      const color = declarationFor(componentRules, selector, 'color');
      if (color === undefined) throw new Error(`${selector} declares no color`);
      expect(
        contrastRatio(parseHexColor(resolveVar(color, tokens)), hex('--sv-surface-card')),
      ).toBeGreaterThanOrEqual(4.5);
    },
  );
});
