// ---------------------------------------------------------------------------
// SyncVault — which network shares THIS process has connected (WP10 10c)
// ---------------------------------------------------------------------------
// Any filesystem call on `\\server\share\…` (a realpath, a stat, a watcher)
// opens an SMB session. Without a mapping of our own in this logon session,
// Windows authenticates that session as the PROCESS identity — in service
// mode the COMPUTER account (NTLM). On a domain controller that is machine
// account NTLM coercion towards any server a paired client names, the start
// of a relay attack against the domain.
//
// The rule: no filesystem call on a UNC path before a credentialed
// `New-SmbMapping` for its share succeeded in this process. The service's
// share connector marks a share here when its connect succeeded and unmarks
// it before it removes the mapping; the path policy, the root prober, the
// start-up temp sweep and the watchers ask before they touch a share.
//
// Pure bookkeeping — no I/O. Keys are `parseUncPath`'s (server and share
// lower-cased).
// ---------------------------------------------------------------------------

import { parseUncPath } from './unc-path.js';

export interface UncConnectionGate {
  /** True when `p` lies on a share this process connected (and still holds). */
  isConnected(p: string): boolean;
  /** `uncRoot` is connected with credentials from now on. */
  markConnected(uncRoot: string): void;
  /** `uncRoot` is no longer ours to touch (called BEFORE the mapping goes). */
  markDisconnected(uncRoot: string): void;
}

function keyOf(p: string): string | undefined {
  const parsed = parseUncPath(p);
  return parsed.ok ? parsed.value.key : undefined;
}

export function createUncConnectionGate(): UncConnectionGate {
  const connected = new Set<string>();
  return {
    isConnected(p): boolean {
      const key = keyOf(p);
      return key !== undefined && connected.has(key);
    },
    markConnected(uncRoot): void {
      const key = keyOf(uncRoot);
      if (key !== undefined) connected.add(key);
    },
    markDisconnected(uncRoot): void {
      const key = keyOf(uncRoot);
      if (key !== undefined) connected.delete(key);
    },
  };
}

/** The one gate of this process. */
export const uncConnections: UncConnectionGate = createUncConnectionGate();

/** True when `p` names something that is not a network path (`\\…` or `//…`). */
function isNetworkSpelling(p: string): boolean {
  return p.startsWith('\\\\') || p.startsWith('//');
}

/**
 * May this process touch `p` on the filesystem? Always for a local path;
 * for a network path only when its share is connected (`gate`).
 */
export function uncAccessPermitted(p: string, gate: UncConnectionGate = uncConnections): boolean {
  return !isNetworkSpelling(p) || gate.isConnected(p);
}
