// ---------------------------------------------------------------------------
// SyncVault — hand out the service token only to a verified listener
// ---------------------------------------------------------------------------
// SEC-10 follow-up (service-mode review 2026-10-03): the challenge ran once,
// at startup. After the service restarts (update, winsw restart after a
// crash, `net stop`) the renderer's requests and the WebSocket kept sending
// the client token to whatever was on port 7432 by then. The token is now
// released only while the listener is verified, and every lost connection
// makes it unverified again.
// ---------------------------------------------------------------------------

import type { IdentityVerdict } from '@syncvault/service';

export interface PairedClientRef {
  clientId: string;
  token: string;
}

let paired: PairedClientRef | null = null;
let verified = false;

/** Remember the client token, verified by the connect that produced it. */
export function setPairedClient(client: PairedClientRef | null): void {
  paired = client;
  verified = client !== null;
}

/** The listener may have changed (connection lost): verify before reuse. */
export function markServiceIdentityUnverified(): void {
  verified = false;
}

export type VerifyFn = (clientId: string, token: string) => Promise<IdentityVerdict>;

/**
 * The client token if the listener is (re-)verified, `null` otherwise.
 * `undefined` when no paired client exists — the caller falls back to the
 * embedded server's own token.
 */
export async function verifiedServiceToken(verify: VerifyFn): Promise<string | null | undefined> {
  if (paired === null) return undefined;
  if (verified) return paired.token;
  const verdict = await verify(paired.clientId, paired.token);
  if (verdict !== 'verified') return null;
  verified = true;
  return paired.token;
}
