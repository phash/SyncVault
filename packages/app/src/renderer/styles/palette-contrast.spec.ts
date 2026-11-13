// ---------------------------------------------------------------------------
// SyncVault — text on the pipeline palette and the help / schedule boxes
// (review 2026-11-12 (3) #75)
// ---------------------------------------------------------------------------
// `--sv-surface-sidebar` stays dark in BOTH themes (the app sidebar is dark),
// but the node palette, the help table of contents, the help figure caption
// and the schedule summary painted it behind the THEME's text colours: in
// the light theme dark text on a dark panel, about 1.1:1. Each text/surface
// pair must reach 4.5:1 in both themes.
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

/** [what the user reads, the rule colouring the text, the rule painting the surface behind it] */
const PAIRS: Array<[string, string, string]> = [
  ['palette title', '.sv-node-sidebar__title', '.sv-node-sidebar'],
  ['palette hint', '.sv-node-sidebar__hint', '.sv-node-sidebar'],
  ['palette group title', '.sv-node-sidebar__group-title', '.sv-node-sidebar'],
  ['palette item', '.sv-node-sidebar__item', '.sv-node-sidebar'],
  ['help contents link', '.sv-help-toc__link', '.sv-help-toc'],
  ['help figure caption', '.sv-help-figure figcaption', '.sv-help-figure figcaption'],
  ['schedule summary', '.sv-schedule-picker__summary', '.sv-schedule-picker__summary'],
];

function declared(selector: string, property: string): string {
  const value = declarationFor(componentRules, selector, property);
  if (value === undefined) throw new Error(`${selector} declares no ${property}`);
  return value;
}

describe.each(['dark', 'light'] as const)('palette and box contrast — %s theme', (theme) => {
  const tokens = themeTokens(tokenRules, theme);

  it.each(PAIRS)('%s reaches 4.5:1', (_label, textSelector, surfaceSelector) => {
    const text = parseHexColor(resolveVar(declared(textSelector, 'color'), tokens));
    const surface = parseHexColor(resolveVar(declared(surfaceSelector, 'background'), tokens));
    expect(contrastRatio(text, surface)).toBeGreaterThanOrEqual(4.5);
  });
});
