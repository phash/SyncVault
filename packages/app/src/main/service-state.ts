// ---------------------------------------------------------------------------
// SyncVault — Embedded service readiness state
// ---------------------------------------------------------------------------
// A tiny module with no Electron side-effects that holds the service-startup
// promise. Both electron-main.ts (writer) and ipc-handlers.ts (reader) import
// from here to avoid a circular dependency between those two files.
// ---------------------------------------------------------------------------

let serviceReadyPromise: Promise<{ success: boolean; error?: string }> | null = null;

/**
 * Called once from electron-main.ts when startEmbeddedService() is invoked.
 * Must be called before the renderer has a chance to invoke service:waitReady.
 */
export function setServiceReadyPromise(p: Promise<{ success: boolean; error?: string }>): void {
  serviceReadyPromise = p;
}

/**
 * Returns the service-startup promise, or a resolved failure if it was never
 * set (which should not happen in normal operation).
 */
export function waitForService(): Promise<{ success: boolean; error?: string }> {
  return serviceReadyPromise ?? Promise.resolve({ success: false, error: 'not started' });
}

// ---------------------------------------------------------------------------
// Which start phase is running (startup breadcrumbs, see startup-timing.ts)
// ---------------------------------------------------------------------------

let startupPhaseProvider: () => string | null = () => null;

export function setStartupPhaseProvider(provider: () => string | null): void {
  startupPhaseProvider = provider;
}

/** The start phase running right now, or null. Never throws, never waits. */
export function getStartupPhase(): string | null {
  try {
    return startupPhaseProvider();
  } catch {
    return null;
  }
}
