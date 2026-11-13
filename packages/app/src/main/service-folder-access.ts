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

/** Workflow steps that change files in the folder a `source` step read. */
const SOURCE_WRITING_STEPS = new Set(['move', 'delete', 'delete-condition']);

/**
 * Review 2026-11-12 #149: folders that every job and Sicherung only READS —
 * the source of a one-way job and the folder of a workflow `source` step
 * (unless that workflow moves or deletes what it collected).
 * Keyed lower-case. A folder that is also written somewhere (a destination,
 * a two-way job) is not in the set: the write requirement wins.
 */
export function readOnlyFolders(
  jobs: readonly unknown[],
  workflows: readonly unknown[],
  folders: readonly string[],
): Set<string> {
  const readCount = new Map<string, number>();
  const count = (p: unknown): void => {
    if (typeof p !== 'string') return;
    const key = p.toLowerCase();
    readCount.set(key, (readCount.get(key) ?? 0) + 1);
  };
  for (const job of jobs) {
    const j = record(job);
    if (j['type'] === 'sync-two') continue;
    count(record(j['source'])['path']);
  }
  for (const workflow of workflows) {
    const steps = record(workflow)['steps'];
    if (!Array.isArray(steps)) continue;
    // move / delete / delete-condition unlink the collected files IN their
    // source folder: such a workflow's sources need write access.
    if (steps.some((step) => SOURCE_WRITING_STEPS.has(String(record(step)['type'])))) continue;
    for (const step of steps) {
      const st = record(step);
      if (st['type'] !== 'source') continue;
      const config = record(st['config']);
      count(config['path']);
      count(config['localPath']);
    }
  }
  const total = new Map<string, number>();
  for (const f of folders) total.set(f.toLowerCase(), (total.get(f.toLowerCase()) ?? 0) + 1);
  const out = new Set<string>();
  for (const [key, n] of total) if ((readCount.get(key) ?? 0) >= n) out.add(key);
  return out;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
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
  const jobRows = dataArray(await deps.getJson('/api/jobs'));
  const workflowRows = dataArray(await deps.getJson('/api/workflows'));
  const jobs = jobRows.map((j) => JSON.stringify(j));
  const workflows = workflowRows.map((w) => JSON.stringify(w));
  const all = deps.collectFolders({ jobs, workflows, allowedRoots: null });
  const readOnly = readOnlyFolders(jobRows, workflowRows, all);
  const folders = dedupeFolders(all);
  const unreachable: string[] = [];
  for (const folder of folders) {
    if (deps.shouldContinue?.() === false) break;
    const check = await deps.checkAccess(folder);
    if (check?.access !== 'no-access') continue;
    // #149: a folder that is only read needs only read access.
    if (readOnly.has(folder.toLowerCase()) && check.readable === true) continue;
    unreachable.push(folder);
  }
  return unreachable;
}
