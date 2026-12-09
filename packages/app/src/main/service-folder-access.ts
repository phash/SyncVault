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

export interface FolderAccessCheck {
  access: string | null;
  readable?: boolean;
}

/** The right the service account needs on a folder (field feedback 2026-12 #8). */
export type FolderRight = 'read' | 'modify';

/**
 * `folderRights` + `rightFor` from @syncvault/service — the ONE role table
 * (service `folder-rights.ts`), shared with `service grant` and `service
 * reconfigure`: given the jobs and workflows as the API returns them, the
 * right each folder needs. Read only when every use only reads it (review
 * 2026-11-12 #149); Modify for a folder no job names.
 */
export type RightOf = (sources: {
  jobs: readonly unknown[];
  workflows: readonly unknown[];
}) => (folder: string) => FolderRight;

/**
 * The right to grant per folder, from the service's current jobs and
 * workflows. Without an answer from the service every folder gets Modify —
 * unsure means Modify (a backup that cannot write is a failed backup).
 */
export async function grantRights(deps: {
  getJson: (path: string) => Promise<unknown>;
  rightOf: RightOf;
}): Promise<(folder: string) => FolderRight> {
  const jobs = await deps.getJson('/api/jobs');
  const workflows = await deps.getJson('/api/workflows');
  if (jobs === null || workflows === null) return () => 'modify';
  // Round 3, T2: switched-on entries only, like the CLI's `readFolderRights`.
  return deps.rightOf({
    jobs: switchedOnRows(dataArray(jobs)),
    workflows: switchedOnRows(dataArray(workflows)),
  });
}

/** One folder the app asks the service account access to (review B1). */
export interface GrantRequest {
  path: string;
  /** The folder notice needs write access there (a destination). */
  needsWrite: boolean;
}

/**
 * Review B1: the right to grant per folder — the larger of the folder's role
 * in the service's jobs and the right its notice needs. A photo or
 * config-backup destination is no job folder, so the role table alone said
 * RX for it and the next copy failed.
 */
export function grantRightOf(
  requests: readonly GrantRequest[],
  roleOf: (folder: string) => FolderRight,
): (folder: string) => FolderRight {
  const writes = new Set(requests.filter((r) => r.needsWrite).map((r) => r.path.toLowerCase()));
  return (folder) => (writes.has(folder.toLowerCase()) ? 'modify' : roleOf(folder));
}

/**
 * The elevated `syncvault service grant` calls for the folders this user
 * could not grant as their owner: `--modify` for those that need write
 * access, the role from the service database for the rest. Usually one call
 * (one UAC prompt) — a notice grants one folder at a time.
 */
export function elevatedGrantCalls(
  remaining: readonly string[],
  requests: readonly GrantRequest[],
): string[][] {
  const right = grantRightOf(requests, () => 'read');
  const modify = remaining.filter((f) => right(f) === 'modify');
  const byRole = remaining.filter((f) => right(f) !== 'modify');
  const calls: string[][] = [];
  if (modify.length > 0) calls.push(['service', 'grant', '--modify', ...modify]);
  if (byRole.length > 0) calls.push(['service', 'grant', ...byRole]);
  return calls;
}

export interface RegrantDeps {
  /** GET a JSON API path with the client token; null on failure. */
  getJson: (path: string) => Promise<unknown>;
  /**
   * POST the allowed-roots check for one folder: its `access` verdict and
   * (#149) whether the service can read it; null when there is no answer.
   */
  checkAccess: (folder: string) => Promise<FolderAccessCheck | null>;
  collectFolders: (sources: {
    jobs: readonly string[];
    workflows: readonly string[];
    allowedRoots: string | null;
  }) => string[];
  /**
   * Review 2026-11-12 #26: false once the scan must stop — the token is
   * withheld because the listener is no longer verified. Checked before
   * every folder; what was found so far is returned.
   */
  shouldContinue?: () => boolean;
  /** The shared role table (see {@link RightOf}). */
  rightOf: RightOf;
}

/**
 * F11: one entry per folder. Windows paths are case-insensitive, and two jobs
 * on the same folder listed it twice (duplicate React keys, two checkboxes
 * for one grant). The first spelling wins.
 */
export function dedupeFolders(folders: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const folder of folders) {
    const key = folder.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(folder);
  }
  return out;
}

/**
 * Round 3, T2: the switched-on rows only (`isSwitchedOn` of the service — the
 * same rule; this module loads nothing from it). A switched-off entry, e.g. an
 * unconfirmed one from a foreign database, is neither offered for a grant nor
 * counted for another folder's right. One switched on later is listed by the
 * check the Jobs page asks for after switching it on (`service:recheck-folders`).
 */
export function switchedOnRows(rows: readonly unknown[]): unknown[] {
  return rows.filter(
    (row) =>
      !(row !== null && typeof row === 'object' && 'enabled' in row && row.enabled === false),
  );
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
 * After the app connects to the service: the folders existing jobs and
 * workflows use that the service cannot reach. Only LISTED — never granted
 * here. Jobs are written through the API by any paired client, so granting
 * them silently would let another user make this user's app open THIS
 * user's folders to the service (a confused deputy, security review
 * 2026-10-03). The app shows the list and grants only what the user
 * confirms.
 */
export async function findUnreachableJobFolders(deps: RegrantDeps): Promise<string[]> {
  const jobRows = switchedOnRows(dataArray(await deps.getJson('/api/jobs')));
  const workflowRows = switchedOnRows(dataArray(await deps.getJson('/api/workflows')));
  const jobs = jobRows.map((j) => JSON.stringify(j));
  const workflows = workflowRows.map((w) => JSON.stringify(w));
  const all = deps.collectFolders({ jobs, workflows, allowedRoots: null });
  const rightOf = deps.rightOf({ jobs: jobRows, workflows: workflowRows });
  const folders = dedupeFolders(all);
  const unreachable: string[] = [];
  for (const folder of folders) {
    if (deps.shouldContinue?.() === false) break;
    const check = await deps.checkAccess(folder);
    if (check?.access !== 'no-access') continue;
    // #149: a folder that is only read needs only read access.
    if (rightOf(folder) === 'read' && check.readable === true) continue;
    unreachable.push(folder);
  }
  return unreachable;
}
