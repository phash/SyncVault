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

import type { IdentityVerdict } from '@syncvault/service/client';

export interface PairedClientRef {
  clientId: string;
  token: string;
}

let paired: PairedClientRef | null = null;
/** When the listener last proved itself; 0 = not verified. */
let verifiedAt = 0;
/**
 * L-1: bumped by every lost connection and every client change. A verdict
 * that arrives for an older generation describes a listener (or a token) that
 * is gone: it neither releases a token nor marks anything verified.
 */
let generation = 0;
/** H-3: the one challenge in flight, shared by every caller of its generation. */
let inflight: { generation: number; promise: Promise<string | null> } | null = null;

/**
 * How long one verification is trusted. A lost WebSocket connection resets
 * it at once, but a request can race that close event — so it also simply
 * expires. Verification and use are still two steps (an HMAC challenge
 * cannot pin a TCP listener); the window is kept short.
 */
export const VERIFICATION_TTL_MS = 15_000;

/** Remember the client token, verified by the connect that produced it. */
export function setPairedClient(client: PairedClientRef | null, now = Date.now()): void {
  generation++;
  inflight = null;
  paired = client;
  verifiedAt = client === null ? 0 : now;
}

/** The listener may have changed (connection lost): verify before reuse. */
export function markServiceIdentityUnverified(): void {
  generation++;
  inflight = null;
  verifiedAt = 0;
}

export type VerifyFn = (clientId: string, token: string) => Promise<IdentityVerdict>;

/**
 * The client token if the listener is (re-)verified, `null` otherwise.
 * `undefined` when no paired client exists — the caller falls back to the
 * embedded server's own token.
 */
export async function verifiedServiceToken(
  verify: VerifyFn,
  now: () => number = Date.now,
): Promise<string | null | undefined> {
  if (paired === null) return undefined;
  if (verifiedAt !== 0 && now() - verifiedAt < VERIFICATION_TTL_MS) return paired.token;
  if (inflight !== null && inflight.generation === generation) return inflight.promise;

  const client = paired;
  const gen = generation;
  const promise = (async (): Promise<string | null> => {
    let verdict: IdentityVerdict;
    try {
      verdict = await verify(client.clientId, client.token);
    } catch {
      verdict = 'unreachable';
    }
    // L-1: the connection dropped or the client changed meanwhile.
    if (gen !== generation) return null;
    if (verdict === 'verified') {
      verifiedAt = now();
      return client.token;
    }
    // Every other verdict withholds the token — `unreachable` included. A
    // grace period here was fail-open (security review 2026-10-04): while the
    // service restarts, any local process can bind 127.0.0.1:7432 and answer
    // the challenge with 429. Flooding is handled where it belongs: the
    // service rate-limits challenges per client, and callers share one
    // verification in flight.
    verifiedAt = 0;
    return null;
  })();
  inflight = { generation: gen, promise };
  try {
    return await promise;
  } finally {
    if (inflight?.promise === promise) inflight = null;
  }
}
