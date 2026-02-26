import { app } from 'electron';
import path from 'node:path';

const PROTOCOL = 'syncvault';

export function setupDeepLinks(): void {
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      const scriptPath = process.argv[1];
      if (scriptPath) {
        app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [
          path.resolve(scriptPath),
        ]);
      }
    }
  } else {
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
