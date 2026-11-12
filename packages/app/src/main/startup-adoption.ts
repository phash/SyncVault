// ---------------------------------------------------------------------------
// SyncVault — what a start does with whatever holds port 7432
// ---------------------------------------------------------------------------
// Pure decisions, kept apart from electron-main so they can be tested.
//
// Two ways lead here: the Windows Service is registered (M14: the app never
// starts its own server then), or it is not and the app's own `listen` failed
// with EADDRINUSE. Only in the first case is "nothing answers" a state worth
// waiting for — the service may still be starting. In the second, a program
// that is not SyncVault holds the port, and nothing will ever come up there.
// ---------------------------------------------------------------------------

import type { ServiceLinkState } from './auth-state.js';
import type { MainStringKey } from './main-i18n.js';
import type { ServiceLink } from './service-pairing.js';

export type StartupAdoption = 'ready' | 'wait-for-service' | 'port-in-use';

export function startupResultFor(
  linkState: ServiceLinkState,
  serviceRegistered: boolean,
): StartupAdoption {
  if (linkState === 'paired') return 'ready';
  if (linkState === 'foreign') return 'port-in-use';
  // `/health` answered as a service (started by hand, or registered).
  if (linkState === 'needs-pairing') return 'wait-for-service';
  if (linkState === 'unreachable') return serviceRegistered ? 'wait-for-service' : 'port-in-use';
  // 'embedded' is never the result of a connect attempt.
  return 'ready';
}

/**
 * The text for a start that failed because the port is taken. Only another
 * app instance gets the "other user's session" wording; a listener that
 * failed the identity challenge is never described more kindly than that.
 */
export function startFailureKeyFor(link: ServiceLink): MainStringKey {
  return link.state === 'foreign' && link.reason === 'app-instance'
    ? 'serviceError.otherSession'
    : 'serviceError.portInUse';
}
