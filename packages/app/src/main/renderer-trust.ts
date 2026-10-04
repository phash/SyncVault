// ---------------------------------------------------------------------------
// SyncVault — "is this our own renderer?" (SEC-16)
// ---------------------------------------------------------------------------
// One answer used by two gates:
//   - `will-navigate` in electron-main: the window may only ever show the
//     app's own renderer document. `url.startsWith('file://')` let it be
//     navigated to ANY local or UNC file (`file://host/share/x.html`) while
//     keeping the preload bridge and its auth-token channel.
//   - every `ipcMain.handle` in ipc-handlers: the invoking frame must be that
//     same document, so an injected/navigated frame can't call the bridge.
// ---------------------------------------------------------------------------

import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The Vite dev server origin the renderer is served from in development. */
export const DEV_RENDERER_ORIGIN = 'http://localhost:5173';

export type RendererTrust =
  | { readonly kind: 'dev'; readonly origin: string }
  | { readonly kind: 'file'; readonly indexPath: string };

/** Build the trust anchor for this process. */
export function rendererTrustFor(isDev: boolean, indexHtmlPath: string): RendererTrust {
  return isDev
    ? { kind: 'dev', origin: DEV_RENDERER_ORIGIN }
    : { kind: 'file', indexPath: path.resolve(indexHtmlPath) };
}

function samePath(a: string, b: string): boolean {
  // Windows paths are case-insensitive; Chromium may report a different
  // drive-letter case than `path.resolve` produced.
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * True iff `url` is the app's own renderer document (hash and query ignored).
 * Production compares filesystem paths rather than URL strings so percent-
 * encoding differences between Chromium and `pathToFileURL` can't cause a
 * false refusal; a non-empty host (UNC share) is always refused.
 */
export function isTrustedRendererUrl(url: string | undefined, trust: RendererTrust): boolean {
  if (!url) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (trust.kind === 'dev') return parsed.origin === trust.origin;

  if (parsed.protocol !== 'file:' || parsed.host !== '') return false;
  parsed.hash = '';
  parsed.search = '';
  let filePath: string;
  try {
    filePath = fileURLToPath(parsed);
  } catch {
    return false;
  }
  return samePath(path.resolve(filePath), trust.indexPath);
}

/** Minimal shape of an IPC event we need — keeps the helper unit-testable. */
export interface IpcSenderLike {
  readonly senderFrame?: { readonly url: string } | null;
}

/** True iff the IPC event comes from the app's own renderer document. */
export function isTrustedSender(event: IpcSenderLike | undefined, trust: RendererTrust): boolean {
  const frame = event?.senderFrame;
  if (!frame) return false;
  return isTrustedRendererUrl(frame.url, trust);
}
