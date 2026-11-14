// ---------------------------------------------------------------------------
// SyncVault — the built renderer enforces the strict CSP (review 2026-11-12 #42)
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROD_CSP, prodCspPlugin, withProdCsp } from './csp.js';

const APP_DIR = path.resolve(__dirname, '..', '..');
const INDEX_HTML = readFileSync(path.join(APP_DIR, 'index.html'), 'utf8');

function metaCsp(html: string): string | undefined {
  return /http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html)?.[1];
}

function directive(csp: string, name: string): string {
  return (
    csp
      .split(';')
      .map((d) => d.trim())
      .find((d) => d.startsWith(`${name} `)) ?? ''
  );
}

describe('production CSP of the file:// renderer', () => {
  it('the build turns the dev meta of index.html into PROD_CSP', () => {
    const built = prodCspPlugin().transformIndexHtml(INDEX_HTML);
    expect(metaCsp(built)).toBe(PROD_CSP);
  });

  it('allows no inline or eval script, no <style> element and no localhost', () => {
    for (const name of ['script-src', 'style-src']) {
      expect(directive(PROD_CSP, name)).not.toMatch(/unsafe-inline|unsafe-eval/);
    }
    expect(PROD_CSP).not.toMatch(/localhost/);
    expect(directive(PROD_CSP, 'object-src')).toBe("object-src 'none'");
  });

  it('runs only for the production build, so the dev server keeps HMR', () => {
    expect(prodCspPlugin().apply).toBe('build');
  });

  it('refuses a template without the CSP meta instead of shipping none', () => {
    expect(() => withProdCsp('<html><head></head></html>')).toThrow(/Content-Security-Policy/);
  });

  it('vite.config.ts registers the plugin', () => {
    const config = readFileSync(path.join(APP_DIR, 'vite.config.ts'), 'utf8');
    expect(config).toMatch(/prodCspPlugin\(\)/);
  });

  it('electron-main takes both header policies from this module', () => {
    const main = readFileSync(path.join(APP_DIR, 'src/main/electron-main.ts'), 'utf8');
    expect(main).not.toMatch(/"default-src/);
    expect(main).toMatch(/PROD_CSP/);
    expect(main).toMatch(/DEV_CSP/);
  });
});
