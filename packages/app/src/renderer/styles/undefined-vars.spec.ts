// ---------------------------------------------------------------------------
// SyncVault — no undefined custom properties (review 2026-11-12 #2)
// ---------------------------------------------------------------------------
// A `var(--x)` on a property nobody declares is invalid at computed-value
// time: a background becomes transparent, a padding 0, a colour the inherited
// one. That is how ConfirmDialog and the run-log modal lost their background
// (`--sv-bg-primary`), their padding (`--sv-space-md/lg`) and the warn/error
// row colours — every destructive confirmation was drawn as a see-through
// strip over the page. This spec fails on any such name, and pins the two
// dialog boxes to an opaque, themed surface.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseCssRules, resolveVar, selectorsOf, themeTokens } from '../test-utils/css-rules.js';

const read = (file: string): string => readFileSync(path.join(__dirname, file), 'utf8');
const SOURCES = {
  'tokens.css': read('tokens.css'),
  'global.css': read('global.css'),
  'components.css': read('components.css'),
};

const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');

const declared = new Set<string>();
for (const css of Object.values(SOURCES)) {
  for (const m of stripComments(css).matchAll(/(--sv-[\w-]+)\s*:/g)) {
    if (m[1] !== undefined) declared.add(m[1]);
  }
}

describe('custom properties', () => {
  it.each(Object.keys(SOURCES))('%s uses no undefined --sv-* name without a fallback', (file) => {
    const css = stripComments(SOURCES[file as keyof typeof SOURCES]);
    const undefinedNames = [...css.matchAll(/var\(\s*(--sv-[\w-]+)\s*([,)])/g)]
      .filter((m) => m[2] === ')' && m[1] !== undefined && !declared.has(m[1]))
      .map((m) => m[1]);
    expect([...new Set(undefinedNames)]).toEqual([]);
  });
});

describe('dialog boxes', () => {
  const componentRules = parseCssRules(SOURCES['components.css']);
  const tokenRules = parseCssRules(SOURCES['tokens.css']);
  const topLevel = (selector: string) =>
    componentRules.filter((r) => r.atRules.length === 0 && selectorsOf(r).includes(selector));

  it('.sv-confirm-dialog has one top-level rule and is not pinned to the window edge', () => {
    const rules = topLevel('.sv-confirm-dialog');
    expect(rules).toHaveLength(1);
    const declarations = rules[0]?.declarations;
    expect(declarations?.get('position')).toBeUndefined();
    expect(declarations?.get('inset')).toBeUndefined();
  });

  it.each(['.sv-confirm-dialog', '.sv-modal'])(
    '%s has an opaque background in both themes',
    (selector) => {
      const background = topLevel(selector)
        .map((r) => r.declarations.get('background'))
        .filter((v): v is string => v !== undefined)
        .at(-1);
      expect(background).toBeDefined();
      for (const theme of ['dark', 'light'] as const) {
        const value = resolveVar(background ?? '', themeTokens(tokenRules, theme));
        expect(value, `${selector} in ${theme}`).toMatch(/^#[0-9a-f]{3,6}$/i);
      }
    },
  );
});
