// ---------------------------------------------------------------------------
// SyncVault — no native browser dialogs in the renderer (review 2026-11-12 #35)
// ---------------------------------------------------------------------------
// window.confirm looked unlike every other SyncVault question, returned the
// focus nowhere, and on Windows Electron could leave the form's text fields
// without a caret after "Abbrechen" — right after the user chose to stay.
// Playwright dismisses a native dialog on its own, so no e2e test saw it.
// Every question goes through ConfirmDialog. ESLint refuses the call too
// (`no-restricted-properties` / `no-restricted-globals` for the renderer).
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

function sources(dir: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'locales') continue;
      out.push(...sources(full));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(spec|test|stories)\.tsx?$/.test(entry.name)) {
      out.push([path.relative(__dirname, full), readFileSync(full, 'utf8')]);
    }
  }
  return out;
}

/** `window.confirm(`, `globalThis.alert(` or a bare `prompt(` — not `api.confirm(`. */
const NATIVE_DIALOG = /(?:\bwindow\.|\bglobalThis\.|(?<![.\w$]))(?:confirm|alert|prompt)\s*\(/;

function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

describe('renderer questions', () => {
  it('never call window.confirm, alert or prompt', () => {
    const offenders = sources(__dirname)
      .filter(([, text]) => NATIVE_DIALOG.test(withoutComments(text)))
      .map(([file]) => file);
    expect(offenders).toEqual([]);
  });

  it('the guard itself catches the forms it is meant to', () => {
    for (const call of ['window.confirm(q)', 'confirm(q)', 'window.alert("x")', ' prompt (x)']) {
      expect(NATIVE_DIALOG.test(call), call).toBe(true);
    }
    for (const call of ['onConfirm()', 'api.confirm(x)', 'handleAlert(x)', 'role="alert"']) {
      expect(NATIVE_DIALOG.test(call), call).toBe(false);
    }
  });
});
