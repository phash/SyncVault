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
//     is probed as `C:\` — the probe never follows it. The policy call after
//     it walks the link first and refuses it without a realpath (WP10 10d,
//     review A1); callers that touch such a folder before the policy ask
//     `linkLeadsOntoShare` first (review P1).
// The POSIX case would need the configured folder itself probed (an async
// stat of the path), which is not done yet.
// ---------------------------------------------------------------------------

import { stat as fsStat } from 'node:fs/promises';
import nodePath from 'node:path';
import { SyncVaultError } from './errors.js';
import { uncConnections } from './unc-connections.js';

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

/**
 * Review 2026-11-12 #87: what a probe needs besides the run's own folders.
 * `optional` are paths the run may use but does not depend on — today the
 * configured allowlist. A volume that appears ONLY there gets the short
 * `optionalTimeoutMs`; one that does not answer in time only narrows what is
 * allowed, as before. A volume in both sets is required.
 */
export interface RootProbeRequest {
  optional?: readonly string[];
  /**
   * Review 2026-11-12 #185: an upper bound for this request's wait, below the
   * prober's own timeout (never above it). A SystemShutdown job asks with a
   * few seconds, so the quit deadline is left for the sync itself.
   */
  timeoutMs?: number;
}

export type RootProber = (
  paths: readonly string[],
  request?: RootProbeRequest,
) => Promise<RootProbeResult>;

export interface RootProberOptions {
  timeoutMs?: number;
  /** #87: the wait for a volume only optional paths are on. */
  optionalTimeoutMs?: number;
  /**
   * #86: the pause before asking a volume again whose root failed at once
   * (ENOENT / UNKNOWN while the network is still coming up after resume).
   */
  retryIntervalMs?: number;
  /** #87: how long a silent optional volume is answered from memory. */
  optionalNegativeCacheMs?: number;
  stat?: (p: string) => Promise<unknown>;
  pathApi?: PathApi;
  /**
   * Review 2026-11-12 #0 (routes): any reply counts as an answer, an error
   * included, and nothing is asked again. For callers that only need to know
   * whether the synchronous policy call would BLOCK: a root that fails at
   * once (an unplugged USB drive) fails the realpath at once too. Only a
   * root that does not reply in time is reported.
   */
  anyReply?: boolean;
  /**
   * WP10 10c: true when the share a UNC volume root lies on is connected
   * with credentials in this process. Default: the process gate
   * (`unc-connections.ts`).
   */
  uncConnected?: (p: string) => boolean;
}

/** #87: short — an allowlisted folder no step uses must not hold a run up. */
export const DEFAULT_OPTIONAL_PROBE_TIMEOUT_MS = 2_000;
/** #86: between two requests to a volume whose root failed at once. */
export const DEFAULT_ROOT_PROBE_RETRY_MS = 2_000;
/** #87: repeated watcher triggers do not wait for the same dead NAS again. */
export const DEFAULT_OPTIONAL_NEGATIVE_CACHE_MS = 60_000;

/** Codes of a volume that answered — just not with "yes". */
const ANSWERED_CODES = new Set(['EACCES', 'EPERM']);

function errorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

interface VolumeRequest {
  answer: Promise<boolean>;
  /** Asking stops here; a later caller with a longer budget extends it. */
  deadline: number;
}

export function createRootProber(options: RootProberOptions = {}): RootProber {
  const timeoutMs = options.timeoutMs ?? DEFAULT_ROOT_PROBE_TIMEOUT_MS;
  const optionalTimeoutMs = Math.min(
    options.optionalTimeoutMs ?? DEFAULT_OPTIONAL_PROBE_TIMEOUT_MS,
    timeoutMs,
  );
  const retryIntervalMs = options.retryIntervalMs ?? DEFAULT_ROOT_PROBE_RETRY_MS;
  const negativeCacheMs = options.optionalNegativeCacheMs ?? DEFAULT_OPTIONAL_NEGATIVE_CACHE_MS;
  const stat = options.stat ?? fsStat;
  const pathApi = options.pathApi ?? nodePath;
  const anyReply = options.anyReply === true;
  const uncConnected =
    options.uncConnected ?? ((p: string): boolean => uncConnections.isConnected(p));

  // One request per volume at a time. A drive that never answers keeps ONE
  // thread-pool thread busy, however many runs ask about it meanwhile.
  const inFlight = new Map<string, VolumeRequest>();
  // #87: optional volumes that did not answer, until when that is believed.
  const silentUntil = new Map<string, number>();

  const pause = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
    });

  // #86: a root that fails at once is asked again until the deadline — a
  // drive that is still reconnecting must not end the run as an Error. A
  // root that hangs is bounded by the caller's own timer (askWithTimeout).
  const askUntilDeadline = async (root: string, request: VolumeRequest): Promise<boolean> => {
    for (;;) {
      try {
        await stat(root);
        return true;
      } catch (err) {
        if (anyReply || ANSWERED_CODES.has(errorCode(err) ?? '')) return true;
      }
      const left = request.deadline - Date.now();
      if (left <= 0) return false;
      await pause(Math.min(retryIntervalMs, left));
      if (request.deadline - Date.now() <= 0) return false;
    }
  };

  const ask = (root: string, budgetMs: number): Promise<boolean> => {
    const deadline = Date.now() + budgetMs;
    const running = inFlight.get(root);
    if (running) {
      running.deadline = Math.max(running.deadline, deadline);
      return running.answer;
    }
    const request: VolumeRequest = { answer: Promise.resolve(false), deadline };
    request.answer = askUntilDeadline(root, request).finally(() => {
      inFlight.delete(root);
    });
    inFlight.set(root, request);
    return request.answer;
  };

  const askWithTimeout = (root: string, budgetMs: number): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), budgetMs);
      timer.unref?.();
      void ask(root, budgetMs).then((answered) => {
        clearTimeout(timer);
        resolve(answered);
      });
    });

  const askVolume = async (root: string, required: boolean, cap: number): Promise<boolean> => {
    if (!required && (silentUntil.get(root) ?? 0) > Date.now()) return false;
    const answered = await askWithTimeout(
      root,
      Math.min(required ? timeoutMs : optionalTimeoutMs, cap),
    );
    if (answered) silentUntil.delete(root);
    else if (!required) silentUntil.set(root, Date.now() + negativeCacheMs);
    return answered;
  };

  const rootsOf = (paths: readonly string[]): string[] => [
    ...new Set(paths.filter((p) => p !== '').map((p) => volumeRootOf(p, pathApi))),
  ];

  return async (paths, request) => {
    // WP10 / SEC-7: a share volume (`\\server\share\`) is asked only when
    // the allowlist names it — a registered share — AND (10c) this process
    // has connected it with its credentials. Any other is left out (counts
    // as reachable): the policy refuses it without I/O, and a run connects
    // first (the connect itself is the reachability check). Asking before
    // that would authenticate the computer account at the server.
    const askable = (root: string): boolean => !isShareVolume(root) || uncConnected(root);
    const optionalRoots = rootsOf(request?.optional ?? []).filter(askable);
    const listedShares = new Set(optionalRoots.filter(isShareVolume));
    const required = new Set(
      rootsOf(paths).filter((root) => !isShareVolume(root) || listedShares.has(root)),
    );
    const roots = [...new Set([...required, ...optionalRoots])];
    const cap = request?.timeoutMs ?? Number.POSITIVE_INFINITY;
    const answers = await Promise.all(
      roots.map((root) => askVolume(root, required.has(root), cap)),
    );
    const unreachable = roots.filter((_, i) => answers[i] !== true);
    const dead = new Set(unreachable);
    return {
      unreachable,
      isReachable: (p) => dead.size === 0 || !dead.has(volumeRootOf(p, pathApi)),
    };
  };
}

/** A UNC volume root as `volumeRootOf` gives it (`\\SERVER\SHARE\`). */
function isShareVolume(root: string): boolean {
  return root.startsWith('\\\\');
}

/** The process-wide prober (real `fs.promises.stat`, shared in-flight map). */
export const probeRoots: RootProber = createRootProber();

/**
 * Review 2026-11-12 #0: the prober the HTTP routes ask before they call the
 * synchronous policy (folder check, allowlist grant, job / Sicherung save) —
 * in the desktop app those run on the Electron main thread. Only a drive
 * that does not reply in time is reported (`anyReply`).
 */
export const probePolicyRoots: RootProber = createRootProber({ anyReply: true });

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
  request?: RootProbeRequest,
): Promise<RootProbeResult | undefined> {
  if (signal === undefined) return prober(paths, request);
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const onAbort = (): void => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    prober(paths, request).then(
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
