// ---------------------------------------------------------------------------
// SyncVault — the config snapshot before an update (review 2026-11-12 #150)
// ---------------------------------------------------------------------------
// Settings › Sicherung promises a snapshot before every update. In Windows
// Service mode there is no embedded server in this process: the snapshot
// returned without a word. Now the service is asked for it (with the token
// released only to a verified listener), and a snapshot that cannot be made
// THROWS, so the auto-updater reports `update:backup-failed` — the update
// itself still proceeds (existing policy).
// ---------------------------------------------------------------------------

/** How long the service may take for the snapshot (hot copy + scrub). */
const SERVICE_SNAPSHOT_TIMEOUT_MS = 120_000;

export interface PreUpdateSnapshotDeps {
  /** The embedded server's snapshot, or null in service mode. */
  embedded: ((targetVersion: string | undefined) => Promise<void>) | null;
  /** currentServiceToken: null unless the listener is verified. */
  serviceToken: () => Promise<string | null>;
  baseUrl: string;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

export async function takePreUpdateSnapshot(
  deps: PreUpdateSnapshotDeps,
  targetVersion: string | undefined,
): Promise<void> {
  if (deps.embedded !== null) {
    await deps.embedded(targetVersion);
    return;
  }
  const token = await deps.serviceToken();
  if (token === null) throw new Error('The SyncVault service is not reachable for the snapshot');
  const doFetch = deps.fetch ?? fetch;
  const res = await doFetch(`${deps.baseUrl}/api/backup`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      reason: 'pre-update',
      ...(targetVersion === undefined ? {} : { targetVersion }),
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(SERVICE_SNAPSHOT_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`The service could not take the snapshot (HTTP ${res.status})`);
}
