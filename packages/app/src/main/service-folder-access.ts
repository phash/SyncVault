// ---------------------------------------------------------------------------
// SyncVault — give the service account access to the user's own folders
// ---------------------------------------------------------------------------
// SEC-6: the Windows Service runs as NT SERVICE\syncvault.exe and reaches only
// folders it was granted. An ADMINISTRATOR's grant on a folder a standard
// user owns is not safe — that user can swap an ancestor for a junction
// between vetting and icacls — so the elevated CLI refuses those
// (`user-owned`). The owner grants them instead, with their own rights: the
// owner of a folder always holds WRITE_DAC, no UAC prompt, and no junction
// trick can give them anything beyond what they already own.
// ---------------------------------------------------------------------------

/** Spawns a tool; resolves with its exit code. */
export type RunTool = (file: string, args: string[]) => Promise<number>;

export interface FolderAccessDeps {
  icacls: string;
  run: RunTool;
  /** `grantServiceAccessArgs` from @syncvault/service. */
  grantArgs: (folder: string) => string[];
}

/**
 * Try to grant each folder as the current (unelevated) user. Returns the
 * folders that could NOT be granted that way — not owned by this user — for
 * the caller to hand to the elevated `syncvault service grant`.
 */
export async function grantAsOwner(
  folders: readonly string[],
  deps: FolderAccessDeps,
): Promise<string[]> {
  const remaining: string[] = [];
  for (const folder of folders) {
    const code = await deps.run(deps.icacls, deps.grantArgs(folder));
    if (code !== 0) remaining.push(folder);
  }
  return remaining;
}

export interface RegrantDeps extends FolderAccessDeps {
  /** GET a JSON API path with the client token; null on failure. */
  getJson: (path: string) => Promise<unknown>;
  /** POST the allowed-roots check for one folder; returns its `access`. */
  checkAccess: (folder: string) => Promise<string | null>;
  collectFolders: (sources: {
    jobs: readonly string[];
    workflows: readonly string[];
    allowedRoots: string | null;
  }) => string[];
}

function dataArray(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  if (
    body !== null &&
    typeof body === 'object' &&
    Array.isArray((body as { data?: unknown }).data)
  ) {
    return (body as { data: unknown[] }).data;
  }
  return [];
}

/**
 * After the app connects to the service: every folder an existing job or
 * workflow uses that the service cannot reach, but this user owns, is
 * granted silently. This is what keeps an update from LocalSystem to the
 * virtual account from turning the user's scheduled backups into
 * "access denied" — the installer may not grant user-owned folders itself.
 * Returns the folders that are still unreachable (for a notice).
 */
export async function regrantOwnedJobFolders(deps: RegrantDeps): Promise<string[]> {
  const jobs = dataArray(await deps.getJson('/api/jobs')).map((j) => JSON.stringify(j));
  const workflows = dataArray(await deps.getJson('/api/workflows')).map((w) => JSON.stringify(w));
  const folders = deps.collectFolders({ jobs, workflows, allowedRoots: null });
  const unreachable: string[] = [];
  for (const folder of folders) {
    if ((await deps.checkAccess(folder)) === 'no-access') unreachable.push(folder);
  }
  return unreachable.length === 0 ? [] : grantAsOwner(unreachable, deps);
}
