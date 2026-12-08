// ---------------------------------------------------------------------------
// SyncVault — ask the drives before the path policy (review 2026-11-12 #0)
// ---------------------------------------------------------------------------
// `resolveSafePath` dereferences with `realpathSync` and stays the security
// boundary. In the desktop app the routes run in the Electron main process:
// one such call against a mapped NAS drive that is asleep or switched off
// froze the window, the tray and every IPC call — on every folder check
// (400 ms after each pause while typing), every grant and every save.
//
// The routes therefore ask the drives on the thread pool first (the engine's
// `probePolicyDrives`) and answer "this drive does not reply" instead of
// touching one that is silent. Nothing here decides what is allowed: an
// allowed folder on a silent drive is only left out, which narrows the
// allowlist (fails closed), exactly as the engine does before a run.
// ---------------------------------------------------------------------------

import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { STEP_PATH_FIELDS, ROOT_UNREACHABLE_CODE, parseUncPath } from '@syncvault/core';
import type { RootProbeResult } from '@syncvault/core';

/** How long a route waits for a drive before it answers without it. */
export const ROUTE_DRIVE_PROBE_TIMEOUT_MS = 5_000;

/**
 * Whether the policy would touch the filesystem for `p` at all. A device
 * spelling is refused structurally before any fs call, and a relative path is
 * refused by the schemas — neither is a drive worth asking. A plain UNC path
 * (WP10) is dereferenced on Windows when its share is allowlisted, so its
 * share is asked like a drive there; the prober contacts a share only when
 * the allowlist names it. POSIX refuses UNC without any I/O.
 */
function probeable(p: string): boolean {
  if (p.startsWith('\\\\')) return process.platform === 'win32' && parseUncPath(p).ok;
  return p !== '' && !p.startsWith('//') && (path.isAbsolute(p) || path.win32.isAbsolute(p));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The path of a raw `{ type: 'local', path }` location, if it is one. */
function localPathOf(location: unknown): string | undefined {
  if (!isRecord(location) || location['type'] !== 'local') return undefined;
  const p = location['path'];
  return typeof p === 'string' ? p : undefined;
}

/**
 * The local source / destination paths of a RAW job body, read before the
 * schema parse (whose refine already calls the policy). Defensive: anything
 * that is not shaped like a local location is skipped — the parse refuses it.
 */
export function rawJobLocalPaths(
  body: unknown,
): Array<{ field: 'source' | 'destination'; path: string }> {
  if (!isRecord(body)) return [];
  const out: Array<{ field: 'source' | 'destination'; path: string }> = [];
  for (const field of ['source', 'destination'] as const) {
    const p = localPathOf(body[field]);
    if (p !== undefined && probeable(p)) out.push({ field, path: p });
  }
  return out;
}

/** `STEP_PATH_FIELDS`, looked up by a step type read from an untrusted body. */
const PATH_FIELDS: Readonly<Record<string, readonly string[]>> = STEP_PATH_FIELDS;

/** The local paths of a RAW workflow body's steps (`STEP_PATH_FIELDS`). */
export function rawWorkflowLocalPaths(body: unknown): string[] {
  if (!isRecord(body) || !Array.isArray(body['steps'])) return [];
  const out = new Set<string>();
  for (const step of body['steps']) {
    if (!isRecord(step) || typeof step['type'] !== 'string' || !isRecord(step['config'])) continue;
    const type = step['type'];
    const fields = Object.hasOwn(PATH_FIELDS, type) ? PATH_FIELDS[type] : undefined;
    for (const field of fields ?? []) {
      const p = step['config'][field];
      if (typeof p === 'string' && probeable(p)) out.add(p);
    }
  }
  return [...out];
}

/**
 * Ask the drives of `paths` (required) and of `optional` (the stored
 * allowlist) before any policy call. Paths the policy never canonicalises are
 * left out.
 */
export function probePolicyDrives(
  app: FastifyInstance,
  paths: readonly string[],
  optional: readonly string[] = [],
): Promise<RootProbeResult> {
  return app.syncEngine.probePolicyDrives(
    paths.filter(probeable),
    optional.filter(probeable),
    ROUTE_DRIVE_PROBE_TIMEOUT_MS,
  );
}

/** Whether `p` is a path the policy would canonicalise on a drive that did not reply. */
export function onSilentDrive(drives: RootProbeResult, p: string): boolean {
  return probeable(p) && !drives.isReachable(p);
}

/** The 409 body for a save whose folder lies on a drive that does not reply. */
export function rootUnreachableBody(
  what: 'job' | 'workflow' | 'folder',
  field?: string,
): { error: string; code: string; field?: string } {
  return {
    error:
      what === 'folder'
        ? 'The drive of this folder does not answer'
        : `A drive of this ${what} does not answer`,
    code: ROOT_UNREACHABLE_CODE,
    ...(field === undefined ? {} : { field }),
  };
}
