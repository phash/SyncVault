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
