// ---------------------------------------------------------------------------
// SyncVault — is the drive behind a folder answering?
//
// `resolveSafePath` is synchronous (`fs.realpathSync.native`) and stays that
// way: the dereference is the security boundary. In the desktop app the engine
// runs in the Electron main process, so one such call against a mapped network
// drive that is asleep or gone blocks the whole app — window, tray, every IPC
// call — until the redirector gives up, once per path segment.
//
// The probe asks the VOLUME ROOT on the thread pool first. A drive that
// answers there will not block the policy call that follows; a drive that
// does not is reported, and the caller ends its run loudly instead of
// touching it. The probe decides nothing about what is allowed.
//
// Limits — what the probe does NOT cover, because it asks the volume root:
//   - POSIX (the Linux AppImage / deb): every path's volume root is `/`, which
//     always answers. A hung NFS / CIFS mount below it (`/mnt/nas/...`) still
//     reaches the synchronous realpath.
//   - Windows: a job folder that is a local junction or symlink onto a share
//     is probed as `C:\`; the realpath then follows the link to the share.
// Both would need the configured folder itself probed (an async stat of the
// path), which is not done yet.
// ---------------------------------------------------------------------------

import { stat as fsStat } from 'node:fs/promises';
import nodePath from 'node:path';
import { SyncVaultError } from './errors.js';

/** Stable code in run and step errors for a drive that does not answer. */
export const ROOT_UNREACHABLE_CODE = 'root-unreachable';

/**
 * How long a volume may take to answer. Generous on purpose: the wait costs
 * nothing (it is off the main thread), and a NAS whose disks have to spin up
 * for the nightly backup must not be written off after a few seconds.
 */
export const DEFAULT_ROOT_PROBE_TIMEOUT_MS = 30_000;

export class RootUnreachableError extends SyncVaultError {
  constructor(public readonly volumeRoot: string) {
    super(`Drive not reachable: ${volumeRoot} (${ROOT_UNREACHABLE_CODE})`, ROOT_UNREACHABLE_CODE, {
      volumeRoot,
    });
    this.name = 'RootUnreachableError';
  }
}

type PathApi = Pick<typeof nodePath, 'parse' | 'resolve' | 'sep'>;

/**
 * The volume a path lives on: `M:\` for `M:\backup\2026`, `/` on POSIX.
 * Drive letters are upper-cased so `m:\` and `M:\` are one volume.
 */
export function volumeRootOf(p: string, pathApi: PathApi = nodePath): string {
  const root = pathApi.parse(pathApi.resolve(p)).root;
  return pathApi.sep === '\\' ? root.toUpperCase() : root;
}

export interface RootProbeResult {
  /** Volume roots that did not answer, e.g. `['M:\\']`. */
  unreachable: string[];
  /** False when `p` lies on a volume that did not answer. */
  isReachable(p: string): boolean;
}

export type RootProber = (paths: readonly string[]) => Promise<RootProbeResult>;

export interface RootProberOptions {
  timeoutMs?: number;
  stat?: (p: string) => Promise<unknown>;
  pathApi?: PathApi;
}

/** Codes of a volume that answered — just not with "yes". */
const ANSWERED_CODES = new Set(['EACCES', 'EPERM']);

function errorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

export function createRootProber(options: RootProberOptions = {}): RootProber {
  const timeoutMs = options.timeoutMs ?? DEFAULT_ROOT_PROBE_TIMEOUT_MS;
  const stat = options.stat ?? fsStat;
  const pathApi = options.pathApi ?? nodePath;

  // One request per volume at a time. A drive that never answers keeps ONE
  // thread-pool thread busy, however many runs ask about it meanwhile.
  const inFlight = new Map<string, Promise<boolean>>();

  const ask = (root: string): Promise<boolean> => {
    const running = inFlight.get(root);
    if (running) return running;
    const request = stat(root)
      .then(
        () => true,
        (err: unknown) => ANSWERED_CODES.has(errorCode(err) ?? ''),
      )
      .finally(() => {
        inFlight.delete(root);
      });
    inFlight.set(root, request);
    return request;
  };

  const askWithTimeout = (root: string): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
      void ask(root).then((answered) => {
        clearTimeout(timer);
        resolve(answered);
      });
    });

  return async (paths) => {
    const roots = [...new Set(paths.filter((p) => p !== '').map((p) => volumeRootOf(p, pathApi)))];
    const answers = await Promise.all(roots.map((root) => askWithTimeout(root)));
    const unreachable = roots.filter((_, i) => answers[i] !== true);
    const dead = new Set(unreachable);
    return {
      unreachable,
      isReachable: (p) => dead.size === 0 || !dead.has(volumeRootOf(p, pathApi)),
    };
  };
}

/** The process-wide prober (real `fs.promises.stat`, shared in-flight map). */
export const probeRoots: RootProber = createRootProber();

/**
 * Ask `prober`, but stop waiting when `signal` aborts: resolves `undefined`
 * then. A cancelled run must not sit out the probe timeout (up to 30 s) on a
 * silent drive — the in-flight request is shared per volume, so nothing leaks
 * by walking away from it.
 */
export function probeUnlessAborted(
  prober: RootProber,
  paths: readonly string[],
  signal?: AbortSignal,
): Promise<RootProbeResult | undefined> {
  if (signal === undefined) return prober(paths);
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const onAbort = (): void => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    prober(paths).then(
      (result) => {
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}
