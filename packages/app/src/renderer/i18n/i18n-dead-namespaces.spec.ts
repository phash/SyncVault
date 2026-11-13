// ---------------------------------------------------------------------------
// SyncVault — no dead locale namespaces (review 2026-11-12 (3) #125)
// ---------------------------------------------------------------------------
// The removed workflow wizard left its `wizard.*` strings in all five
// locales — one of them promised AES-256 encryption the product does not
// have — and translators kept maintaining them. Every top-level namespace of
// the reference locale must be named somewhere in the app's own sources
// (renderer and main process, specs not counted).
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import de from './locales/de.json';

const SRC_ROOT = path.resolve(__dirname, '..', '..');

function sourceText(dir: string): string {
  let out = '';
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'locales' || entry.name === 'node_modules') continue;
      out += sourceText(full);
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.spec\.tsx?$/.test(entry.name)) {
      out += readFileSync(full, 'utf8');
    }
  }
  return out;
}

describe('locale namespaces', () => {
  const text = sourceText(SRC_ROOT);

  it('every top-level namespace is used by the app', () => {
    const unused = Object.keys(de).filter((ns) => !new RegExp(`['"\`]${ns}[.:]`).test(text));
    expect(unused).toEqual([]);
  });

  it('no string promises encryption the product does not have', () => {
    expect(JSON.stringify(de)).not.toMatch(/AES-?256/);
  });
});
