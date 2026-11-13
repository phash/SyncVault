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
  selectorsOf,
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

// Review 2026-11-12 #45: a second `.sv-btn--danger` rule further down
// (white on #ef4444, 3.76:1) overrode the token-based one, and in the light
// theme its white text stayed on the hover tint (about 1.1:1).
describe('danger button', () => {
  const topLevel = (selector: string) =>
    componentRules.filter((r) => r.atRules.length === 0 && selectorsOf(r).includes(selector));
  const last = (selector: string, property: string): string | undefined =>
    topLevel(selector)
      .map((r) => r.declarations.get(property))
      .filter((v): v is string => v !== undefined)
      .at(-1);

  it('has exactly one top-level rule, and hover is only styled while enabled', () => {
    expect(topLevel('.sv-btn--danger')).toHaveLength(1);
    expect(topLevel('.sv-btn--danger:hover')).toHaveLength(0);
  });

  describe.each(THEMES)('%s theme', (theme) => {
    const tokens = themeTokens(tokenRules, theme);
    const hex = (name: string): Rgb => parseHexColor(resolveVar(`var(${name})`, tokens));
    const color = last('.sv-btn--danger', 'color');

    it.each(['--sv-surface-card', '--sv-surface-elevated', '--sv-surface-base'])(
      'label reaches 4.5:1 at rest and on hover over %s',
      (surface) => {
        if (color === undefined) throw new Error('.sv-btn--danger declares no color');
        const text = parseHexColor(resolveVar(color, tokens));
        const rest = last('.sv-btn--danger', 'background') ?? 'transparent';
        const restBg =
          rest === 'transparent' ? hex(surface) : over(resolveVar(rest, tokens), hex(surface));
        expect(contrastRatio(text, restBg)).toBeGreaterThanOrEqual(4.5);
        const hover = last('.sv-btn--danger:hover:not(:disabled)', 'background');
        if (hover === undefined) throw new Error('no hover background');
        const hoverBg = over(resolveVar(hover, tokens), hex(surface));
        const hoverText = last('.sv-btn--danger:hover:not(:disabled)', 'color') ?? color;
        expect(
          contrastRatio(parseHexColor(resolveVar(hoverText, tokens)), hoverBg),
        ).toBeGreaterThanOrEqual(4.5);
      },
    );
  });
});

// Review 2026-11-12 #44: the dark accent #7c3aed is a fill colour (white text
// on it is fine), but as TEXT it reached only 2.84:1 on a dark card — the
// active Settings tab, „Läuft“, the about links, the active filter. Text in
// the accent hue uses --sv-accent-text. The titlebar logo is a logo glyph on
// the always-dark titlebar, not text.
describe('accent-coloured text', () => {
  const ACCENT_TEXT_EXEMPT = new Set(['.sv-titlebar__logo']);
  const accentText = componentRules
    .filter((r) => !r.atRules.some((a) => a.includes('forced-colors')))
    .filter((r) => !selectorsOf(r).every((s) => ACCENT_TEXT_EXEMPT.has(s)))
    .filter((r) => /^var\(--sv-accent(-text)?\s*[,)]/.test(r.declarations.get('color') ?? ''));

  it('found the accent-coloured text rules', () => {
    expect(accentText.length).toBeGreaterThan(5);
  });

  describe.each(THEMES)('%s theme', (theme) => {
    const tokens = themeTokens(tokenRules, theme);
    const hex = (name: string): Rgb => parseHexColor(resolveVar(`var(${name})`, tokens));

    it.each(SURFACES)('reaches 4.5:1 on %s', (surface) => {
      const failing = accentText
        .map((r) => ({
          selector: r.selector,
          ratio: contrastRatio(
            parseHexColor(resolveVar(r.declarations.get('color') ?? '', tokens)),
            hex(surface),
          ),
        }))
        .filter((x) => x.ratio < 4.5);
      expect(failing).toEqual([]);
    });
  });
});

// Review 2026-11-12 #46: the sidebar's service status („Dienst läuft“), the
// collapse label and the version string were white at 40 % alpha (version
// also at opacity 0.6): 3.7:1 and about 2:1 on the sidebar gradient.
describe('sidebar muted text', () => {
  const withAlpha = (value: string, factor: number): string => {
    const m = value.trim().match(RGBA);
    if (m === null) {
      if (factor === 1) return value;
      const [r, g, b] = parseHexColor(value);
      return `rgba(${r}, ${g}, ${b}, ${factor})`;
    }
    return `rgba(${m[1]}, ${m[2]}, ${m[3]}, ${Number(m[4]) * factor})`;
  };

  describe.each(THEMES)('%s theme', (theme) => {
    const tokens = themeTokens(tokenRules, theme);
    const sidebarBg = declarationFor(componentRules, '.sv-sidebar', 'background') ?? '';
    const stops = [
      ...(resolveVar(sidebarBg, tokens).match(/#[0-9a-f]{3,6}\b/gi) ?? []),
      resolveVar('var(--sv-surface-sidebar)', tokens),
    ];

    it.each(['.sv-sidebar__status-text', '.sv-sidebar__version-text', '.sv-sidebar__toggle'])(
      '%s reaches 4.5:1 on every sidebar colour stop',
      (selector) => {
        const color = declarationFor(componentRules, selector, 'color');
        if (color === undefined) throw new Error(`${selector} declares no color`);
        const opacity = Number(declarationFor(componentRules, selector, 'opacity') ?? '1');
        const background = declarationFor(componentRules, selector, 'background');
        expect(stops.length).toBeGreaterThan(1);
        for (const stop of stops) {
          const sidebar = parseHexColor(stop);
          const behind =
            background === undefined ? sidebar : over(resolveVar(background, tokens), sidebar);
          const text = over(withAlpha(resolveVar(color, tokens), opacity), behind);
          expect(contrastRatio(text, behind), `${selector} on ${stop}`).toBeGreaterThanOrEqual(4.5);
        }
      },
    );
  });
});
