// ---------------------------------------------------------------------------
// SyncVault — text contrast of the live log, the run summary and the live card
// ---------------------------------------------------------------------------
// 0.10.4 §B.1. The live log measured 1.07:1 in the light theme (#111827 on
// #0d1117): it took the PAGE's text colour onto a dark console background.
// Owner decision 2026-10-11: the log stays a dark console in BOTH themes,
// with its own fixed colours. This spec reads tokens.css + components.css,
// resolves every `var()` the way the browser does for each theme, and
// computes the WCAG ratio of each text/background pair — ≥ 4.5:1 (AA, normal
// text) or it fails. A colour that cannot be resolved fails too.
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

/** [what the user reads, the rule colouring the text, the rule painting the surface behind it] */
const PAIRS: Array<[string, string, string]> = [
  ['log message', '.sv-live-log__msg', '.sv-live-log'],
  ['log time', '.sv-live-log__time', '.sv-live-log'],
  ['log warning', '.sv-live-log__entry--warn .sv-live-log__msg', '.sv-live-log'],
  ['log error', '.sv-live-log__entry--error .sv-live-log__msg', '.sv-live-log'],
  ['log explanation', '.sv-live-log__explain', '.sv-live-log'],
  ['empty log', '.sv-live-log__empty', '.sv-live-log'],
  ['summary title', '.sv-run-summary__title', '.sv-run-summary'],
  ['summary label', '.sv-run-summary__grid dt', '.sv-run-summary'],
  ['summary value', '.sv-run-summary__grid dd', '.sv-run-summary'],
  ['summary success', '.sv-run-summary__grid .sv-run-summary--success', '.sv-run-summary'],
  ['summary warning', '.sv-run-summary__grid .sv-run-summary--warning', '.sv-run-summary'],
  ['summary cancelled', '.sv-run-summary__grid .sv-run-summary--cancelled', '.sv-run-summary'],
  ['summary error', '.sv-run-summary__grid .sv-run-summary--error', '.sv-run-summary'], // B.2: the live status of a running Sicherung sits on the CARD surface,
  // which does follow the theme.
  ['live step line', '.sv-wf-live__line', '.sv-job-card'],
  ['live stats', '.sv-wf-live__stats', '.sv-job-card'],
  ['live heartbeat', '.sv-wf-live__heartbeat', '.sv-job-card'],
  ['live speed', '.sv-transfer', '.sv-job-card'],
  ['live stall', '.sv-transfer--stalled', '.sv-job-card'],
  ['live phase', '.sv-wf-live__phase', '.sv-job-card'],
  ['finished phases', '.sv-wf-live__phases', '.sv-job-card'],
];

/** The ten names components.css used without any definition before 0.10.4. */
const MISSING_BEFORE_0_10_4 = [
  '--sv-bg-inset',
  '--sv-text',
  '--sv-radius',
  '--sv-surface-hover',
  '--sv-color-accent',
  '--sv-color-accent-alpha',
  '--sv-color-success',
  '--sv-color-error',
  '--sv-font-sans',
  '--sv-font-sm',
] as const;

function declared(selector: string, property: string): string {
  const value = declarationFor(componentRules, selector, property);
  if (value === undefined) throw new Error(`${selector} declares no ${property}`);
  return value;
}

describe('the contrast calculator', () => {
  it('matches the WCAG reference values', () => {
    expect(contrastRatio(parseHexColor('#000'), parseHexColor('#fff'))).toBeCloseTo(21, 5);
    // The defect this spec exists for: light-theme text on the console background.
    expect(contrastRatio(parseHexColor('#111827'), parseHexColor('#0d1117'))).toBeCloseTo(1.07, 2);
  });
});

describe.each(THEMES)('text contrast — %s theme', (theme) => {
  const tokens = themeTokens(tokenRules, theme);

  it.each(PAIRS)('%s reaches 4.5:1', (_label, textSelector, surfaceSelector) => {
    const text = parseHexColor(resolveVar(declared(textSelector, 'color'), tokens));
    const surface = parseHexColor(resolveVar(declared(surfaceSelector, 'background'), tokens));
    expect(contrastRatio(text, surface)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(MISSING_BEFORE_0_10_4)('defines %s', (name) => {
    expect(resolveVar(`var(${name})`, tokens)).not.toBe('');
  });
});

describe('the console is the same in both themes', () => {
  it('the light theme overrides no --sv-console-* token', () => {
    const dark = themeTokens(tokenRules, 'dark');
    const light = themeTokens(tokenRules, 'light');
    const consoleTokens = [...dark.keys()].filter((name) => name.startsWith('--sv-console-'));
    expect(consoleTokens.length).toBeGreaterThan(0);
    for (const name of consoleTokens) expect(light.get(name), name).toBe(dark.get(name));
  });
});
