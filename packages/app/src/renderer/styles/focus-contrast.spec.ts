// ---------------------------------------------------------------------------
// SyncVault — focus ring contrast (review 2026-11-12 #70)
// ---------------------------------------------------------------------------
// The focus ring is a 2px outline 2px away from the control, so it sits on
// the surface behind the control and needs 3:1 against it (WCAG 1.4.11).
// The dark theme's #7c3aed reached only 2.6–2.84:1 on cards and modals, and
// the sidebar and titlebar stay dark in the light theme too — there the ring
// reached 2.75:1. This spec resolves the tokens per theme and computes it.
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
} from '../test-utils/css-rules.js';

const tokenRules = parseCssRules(readFileSync(path.join(__dirname, 'tokens.css'), 'utf8'));
const componentRules = parseCssRules(readFileSync(path.join(__dirname, 'components.css'), 'utf8'));

const THEMES = ['dark', 'light'] as const;

/** Opaque surfaces a focusable control can sit on in the content area. */
const CONTENT_SURFACES = [
  '--sv-surface-window',
  '--sv-surface-base',
  '--sv-surface-card',
  '--sv-surface-card-hover',
  '--sv-surface-elevated',
  '--sv-surface-muted',
  '--sv-surface-sunken',
] as const;

/** Areas that stay dark in both themes and set their own focus colour. */
const DARK_AREAS = ['.sv-sidebar', '.sv-titlebar'] as const;

describe.each(THEMES)('focus ring contrast — %s theme', (theme) => {
  const tokens = themeTokens(tokenRules, theme);
  const ring = parseHexColor(resolveVar('var(--sv-border-focus)', tokens));

  it.each(CONTENT_SURFACES)('reaches 3:1 on %s', (surface) => {
    const behind = parseHexColor(resolveVar(`var(${surface})`, tokens));
    expect(contrastRatio(ring, behind)).toBeGreaterThanOrEqual(3);
  });

  it.each(DARK_AREAS)('reaches 3:1 inside %s', (selector) => {
    const local = declarationFor(componentRules, selector, '--sv-border-focus');
    const areaRing = parseHexColor(resolveVar(local ?? 'var(--sv-border-focus)', tokens));
    const background = declarationFor(componentRules, selector, 'background');
    if (background === undefined) throw new Error(`${selector} declares no background`);
    // A gradient background is checked at every colour stop.
    const stops = resolveVar(background, tokens).match(/#[0-9a-f]{3,6}\b/gi) ?? [];
    expect(stops.length).toBeGreaterThan(0);
    for (const stop of stops) {
      expect(contrastRatio(areaRing, parseHexColor(stop)), stop).toBeGreaterThanOrEqual(3);
    }
  });
});

// Review 2026-11-12 #44: #70 fixed the token, but components kept their own
// focus rules with the dark accent (#7c3aed, 2.84–3.09:1 on cards), and two
// pipeline inputs removed the ring entirely and only tinted a 1px border.
describe('component focus rules', () => {
  const focusRules = componentRules.filter(
    (r) => r.selector.includes(':focus') && !r.atRules.some((a) => a.includes('forced-colors')),
  );

  it('found the focus rules to check', () => {
    expect(focusRules.length).toBeGreaterThan(5);
  });

  it('never draw a focus ring in the plain accent colour', () => {
    const offenders = focusRules
      .filter((r) =>
        ['outline', 'outline-color', 'box-shadow'].some((p) =>
          /var\(--sv-accent\s*[,)]/.test(r.declarations.get(p) ?? ''),
        ),
      )
      .map((r) => r.selector);
    expect(offenders).toEqual([]);
  });

  it('never remove the outline without a --sv-border-focus ring in its place', () => {
    const offenders = focusRules
      .filter((r) => /^(none|0)$/.test(r.declarations.get('outline') ?? ''))
      .filter((r) => !(r.declarations.get('box-shadow') ?? '').includes('--sv-border-focus'))
      .map((r) => r.selector);
    expect(offenders).toEqual([]);
  });
});
