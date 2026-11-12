// ---------------------------------------------------------------------------
// SyncVault — keep trying to reach the Windows Service (H-2 / F2)
// ---------------------------------------------------------------------------
// The app adopted the service exactly once, at startup. Autostart at logon
// regularly starts the app BEFORE the service is listening: the link stayed
// `unreachable` — and every request unauthenticated — until the user
// restarted the app. Likewise `needs-pairing` never noticed a pairing an
// administrator completed from the command line.
//
// While the link is `unreachable` or `needs-pairing` this retries the connect
// with a capped back-off; the caller applies each result (link state, paired
// client), which in turn tells the renderer (`service:link-changed`). A
// result that arrives after something else settled the link (a pairing from
// the UI) is dropped.
// ---------------------------------------------------------------------------

import type { ServiceLinkState } from './auth-state.js';
import type { ServiceLink } from './service-pairing.js';

/** Waits between attempts; the last one repeats. */
export const LINK_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000, 30_000];

/**
 * Longest one attempt may take. Every step of the connect is bounded on its
 * own; this cap is the backstop, so a dependency that never settles cannot
 * stop the retries for the rest of the session.
 */
export const LINK_CONNECT_CAP_MS = 60_000;

const RETRY_STATES: ReadonlySet<ServiceLinkState> = new Set(['unreachable', 'needs-pairing']);

export interface LinkSupervisorDeps {
  connect: () => Promise<ServiceLink>;
  /** Make `link` the app's link (state, paired client, folder scan). */
  apply: (link: ServiceLink) => void;
  currentState: () => ServiceLinkState;
  delaysMs?: readonly number[];
}

export interface LinkSupervisor {
  /** Start retrying if the current link is not usable (idempotent). */
  watch: () => void;
  stop: () => void;
}

export function createLinkSupervisor(deps: LinkSupervisorDeps): LinkSupervisor {
  const delays = deps.delaysMs ?? LINK_RETRY_DELAYS_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let attempt = 0;
  let stopped = false;

  const schedule = (): void => {
    if (stopped || timer !== null || inFlight) return;
    const delay = delays[Math.min(attempt, delays.length - 1)] ?? 30_000;
    attempt++;
    timer = setTimeout(() => {
      timer = null;
      void tick();
    }, delay);
    // Never keep the process alive on its own (quit, e2e teardown).
    (timer as { unref?: () => void }).unref?.();
  };

  const tick = async (): Promise<void> => {
    if (stopped || !RETRY_STATES.has(deps.currentState())) return;
    inFlight = true;
    let link: ServiceLink;
    let cap: ReturnType<typeof setTimeout> | undefined;
    try {
      link = await Promise.race([
        deps.connect(),
        new Promise<ServiceLink>((resolve) => {
          cap = setTimeout(() => resolve({ state: 'unreachable' }), LINK_CONNECT_CAP_MS);
          (cap as { unref?: () => void }).unref?.();
        }),
      ]);
    } catch {
      link = { state: 'unreachable' };
    } finally {
      clearTimeout(cap);
      inFlight = false;
    }
    if (stopped || !RETRY_STATES.has(deps.currentState())) return;
    deps.apply(link);
    if (RETRY_STATES.has(link.state)) schedule();
    else attempt = 0;
  };

  return {
    watch: (): void => {
      if (RETRY_STATES.has(deps.currentState())) schedule();
    },
    stop: (): void => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
