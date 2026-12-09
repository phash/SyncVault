// ---------------------------------------------------------------------------
// SyncVault — network shares in the UI (WP10 10c)
// ---------------------------------------------------------------------------
// Text keys for what the service answers about a share, and the share root of
// a folder path. The service decides everything; this only names it.
// ---------------------------------------------------------------------------

import type { NetworkShareTestResult } from '../hooks/useServiceApi.js';
import { ServiceApiError } from '../hooks/useServiceApi.js';

/** `\\server\share` of a UNC folder path (`\\server\share\sub`), else null. */
export function shareRootOf(path: string): string | null {
  const m = /^\\\\([^\\/]+)\\([^\\/]+)/.exec(path.trim());
  if (m === null) return null;
  const [, server, share] = m;
  if (server === '.' || server === '?') return null;
  return `\\\\${server}\\${share}`;
}

/**
 * The text key of a test answer. Review A7: `ok` over a connection that was
 * there already (`already-connected-not-verified`) did not check the password.
 */
export function shareTestKey(result: NetworkShareTestResult, detail?: string): string {
  switch (result) {
    case 'ok':
      return detail === 'already-connected-not-verified'
        ? 'settings.shares.result.okNotVerified'
        : 'settings.shares.result.ok';
    case 'already-connected':
      return 'settings.shares.result.alreadyConnected';
    case 'auth-failed':
      return 'settings.shares.result.authFailed';
    case 'unreachable':
      return 'settings.shares.result.unreachable';
    case 'read-only':
      return 'settings.shares.result.readOnly';
    case 'secret-unreadable':
    case 'credentials-missing':
      return 'settings.shares.result.passwordAgain';
  }
}

/** True for a test answer the user should act on (shown as an alert). */
export function isShareTestProblem(result: NetworkShareTestResult): boolean {
  return result !== 'ok';
}

/**
 * The text key of a refused share request; `fallback` for anything without
 * a known code. `max` is filled for a full allowlist.
 */
export function shareErrorKey(err: unknown, fallback: string): { key: string; max?: number } {
  if (!(err instanceof ServiceApiError)) return { key: fallback };
  if (err.status === 429) return { key: 'settings.shares.error.rateLimited' };
  switch (err.code) {
    case 'credentials-required':
      return { key: 'settings.shares.error.credentialsRequired' };
    case 'loopback-share':
      return { key: 'settings.shares.result.thisComputer' };
    case 'share-unresolvable':
      return { key: 'settings.shares.result.unresolvable' };
    case 'invalid-share-root':
      return { key: 'settings.shares.error.invalidRoot' };
    case 'share-exists':
      return { key: 'settings.shares.error.exists' };
    case 'share-duplicate':
      return { key: 'settings.shares.error.duplicate' };
    case 'share-identity-unresolved':
      return { key: 'settings.shares.error.identityUnresolved' };
    case 'platform-unsupported':
      return { key: 'settings.shares.platformNote' };
    case 'secret-protect-failed':
    case 'secret-protect-unavailable':
      return { key: 'settings.shares.error.passwordStore' };
    case 'too-many-roots': {
      const max = err.body?.['max'];
      return typeof max === 'number'
        ? { key: 'settings.shares.error.full', max }
        : { key: 'settings.shares.error.full' };
    }
    default:
      return { key: fallback };
  }
}

/** The names of the jobs / Sicherungen a 409 `share-in-use` lists. */
export function shareUsedBy(err: unknown): string[] | null {
  if (!(err instanceof ServiceApiError) || err.code !== 'share-in-use') return null;
  const used = err.body?.['usedBy'];
  if (!Array.isArray(used)) return [];
  return used
    .map((entry: unknown) =>
      typeof entry === 'object' && entry !== null && 'name' in entry ? String(entry.name) : '',
    )
    .filter((name) => name !== '');
}
