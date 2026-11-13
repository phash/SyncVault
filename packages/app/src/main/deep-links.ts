import { app } from 'electron';
import path from 'node:path';
import { isPortableBuild } from './portable.js';

const PROTOCOL = 'syncvault';

/**
 * Register this executable for syncvault:// links.
 *
 * Review 2026-11-12 #126: never from the portable build — its executable
 * lives in a temp folder deleted on exit, so the registry would point at
 * nothing afterwards. And an existing registration of this very executable
 * is not rewritten on every start.
 */
export function setupDeepLinks(): void {
  if (isPortableBuild()) return;
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      const scriptPath = process.argv[1];
      if (scriptPath) {
        const args = [path.resolve(scriptPath)];
        if (!app.isDefaultProtocolClient(PROTOCOL, process.execPath, args)) {
          app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, args);
        }
      }
    }
  } else if (!app.isDefaultProtocolClient(PROTOCOL)) {
    app.setAsDefaultProtocolClient(PROTOCOL);
  }
}

export function handleDeepLink(url: string): { action: string; params: URLSearchParams } | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== `${PROTOCOL}:`) {
      return null;
    }

    return {
      action: parsed.hostname + parsed.pathname,
      params: parsed.searchParams,
    };
  } catch {
    return null;
  }
}

/** What the renderer receives for a deep link. */
export interface DeepLinkPayload {
  action: string;
  params: Record<string, string>;
}

export function toDeepLinkPayload(url: string): DeepLinkPayload | null {
  const parsed = handleDeepLink(url);
  return parsed === null
    ? null
    : { action: parsed.action, params: Object.fromEntries(parsed.params.entries()) };
}

// A link can arrive before the renderer listens (cold start: React attaches
// its listener in an effect, after `did-finish-load`) or before a window
// exists at all (macOS `open-url`). A pushed message is simply dropped then,
// so the link is kept here until the renderer fetches it — exactly once.
let pendingDeepLink: DeepLinkPayload | null = null;

export function setPendingDeepLink(payload: DeepLinkPayload): void {
  pendingDeepLink = payload;
}

export function consumePendingDeepLink(): DeepLinkPayload | null {
  const payload = pendingDeepLink;
  pendingDeepLink = null;
  return payload;
}
