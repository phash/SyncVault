// ---------------------------------------------------------------------------
// SyncVault — no file-change trigger on a network share (review C1/D1)
// ---------------------------------------------------------------------------
// The scheduler never puts a watcher on `\\server\share` (or on a local link
// onto one): it would hold an SMB session open as the process identity —
// the computer account in service mode (WP10 10c). Saving such a trigger
// used to succeed and the job then simply never ran. The routes refuse it
// instead, from the raw body (a UNC spelling needs no I/O; a local link is
// checked with the policy's link walk, after the drive probe — asynchronous,
// review N1).
//
// Only when the request touches the triggers or the folders: a stored legacy
// entry must stay editable (rename, disable). The scheduler records such an
// entry once per start as a failed run (`WATCH_ON_NETWORK_SHARE`).
// ---------------------------------------------------------------------------

import { hasFileEventTrigger, networkWatchRoot, sourceStepPath } from '@syncvault/core';

/** API code of the refusal (the run row's code is `WATCH_ON_NETWORK_SHARE`). */
export const WATCH_ON_NETWORK_SHARE_API_CODE = 'watch-on-network-share';

export interface WatchOnShareRefusal {
  error: string;
  code: typeof WATCH_ON_NETWORK_SHARE_API_CODE;
  field: 'triggers';
}

const REFUSAL: WatchOnShareRefusal = {
  error:
    'A file-change trigger cannot watch a folder on a network share — ' +
    'use a schedule instead (e.g. every night at 01:00: "0 1 * * *")',
  code: WATCH_ON_NETWORK_SHARE_API_CODE,
  field: 'triggers',
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function triggersOf(v: unknown): { type: string }[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.filter(isRecord).map((t) => ({ type: typeof t['type'] === 'string' ? t['type'] : '' }));
}

function localPathOf(location: unknown): string | undefined {
  if (!isRecord(location) || location['type'] !== 'local') return undefined;
  const p = location['path'];
  return typeof p === 'string' && p.trim() !== '' ? p : undefined;
}

/**
 * A job body (POST: `existing` undefined; PUT: merged with the stored job).
 * Undefined when the request is fine or touches neither triggers nor source.
 */
export async function jobWatchOnShareRefusal(
  body: unknown,
  existing?: { source: unknown; triggers: unknown },
): Promise<WatchOnShareRefusal | undefined> {
  const raw = isRecord(body) ? body : {};
  if (existing !== undefined && !('triggers' in raw) && !('source' in raw)) return undefined;
  const triggers = triggersOf('triggers' in raw ? raw['triggers'] : existing?.triggers);
  if (!hasFileEventTrigger(triggers)) return undefined;
  const source = localPathOf('source' in raw ? raw['source'] : existing?.source);
  if (source === undefined) return undefined;
  return (await networkWatchRoot([source])) === undefined ? undefined : REFUSAL;
}

/** Round 4, U3: every source key the executor reads (`sourceStepPath`). */
function sourcePathsOf(steps: unknown): string[] {
  if (!Array.isArray(steps)) return [];
  return steps
    .filter(isRecord)
    .filter((s) => s['type'] === 'source' && isRecord(s['config']))
    .map((s) => sourceStepPath(s['config'] as Record<string, unknown>))
    .filter((p) => p.trim() !== '');
}

/**
 * A workflow body (POST: `existing` undefined; PATCH: merged with the stored
 * workflow). Every source step's folder is a watched root.
 */
export async function workflowWatchOnShareRefusal(
  body: unknown,
  existing?: { steps: unknown; triggers: unknown },
): Promise<WatchOnShareRefusal | undefined> {
  const raw = isRecord(body) ? body : {};
  if (existing !== undefined && !('triggers' in raw) && !('steps' in raw)) return undefined;
  const triggers = triggersOf('triggers' in raw ? raw['triggers'] : existing?.triggers);
  if (!hasFileEventTrigger(triggers)) return undefined;
  const roots = sourcePathsOf('steps' in raw ? raw['steps'] : existing?.steps);
  return (await networkWatchRoot(roots)) === undefined ? undefined : REFUSAL;
}
