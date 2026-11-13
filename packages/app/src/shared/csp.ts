// ---------------------------------------------------------------------------
// SyncVault — the renderer's Content-Security-Policy (review 2026-11-12 #42)
// ---------------------------------------------------------------------------
// The packaged renderer is a file:// document. Electron's
// `webRequest.onHeadersReceived` never adds a response header to it, so the
// ONLY policy that document gets is the <meta> in index.html. That meta has
// to stay loose for `vite serve` (HMR creates <style> elements and needs
// inline script), so the production build rewrites it to PROD_CSP
// (`prodCspPlugin`, wired in vite.config.ts). The header in electron-main
// stays as a second layer for http loads (dev server).
//
// H-1: port 7432 only through 127.0.0.1, never `localhost`.
// ---------------------------------------------------------------------------

const SERVICE_SOURCES = 'ws://127.0.0.1:7432 http://127.0.0.1:7432';

/** What the built, packaged renderer enforces. */
export const PROD_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; " +
  `connect-src 'self' ${SERVICE_SOURCES}; object-src 'none'; base-uri 'none'; form-action 'none'`;

/**
 * Dev server only: Vite's HMR client injects <style> elements (style-src
 * 'unsafe-inline') and uses eval for module reloads.
 */
export const DEV_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; " +
  "style-src 'self' 'unsafe-inline'; style-src-attr 'unsafe-inline'; " +
  `connect-src 'self' ${SERVICE_SOURCES} ws://localhost:5173 http://localhost:5173`;

const META_CSP = /(<meta\s+http-equiv="Content-Security-Policy"\s+content=")[^"]*(")/;

/** index.html with its CSP meta set to PROD_CSP. Throws when there is none. */
export function withProdCsp(html: string): string {
  if (!META_CSP.test(html)) {
    throw new Error('index.html has no Content-Security-Policy meta tag to make strict');
  }
  return html.replace(META_CSP, `$1${PROD_CSP}$2`);
}

/** Vite plugin: the production build ships PROD_CSP in its index.html. */
export function prodCspPlugin(): {
  name: string;
  apply: 'build';
  transformIndexHtml: (html: string) => string;
} {
  return { name: 'syncvault-prod-csp', apply: 'build', transformIndexHtml: withProdCsp };
}
