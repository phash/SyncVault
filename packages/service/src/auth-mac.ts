// ---------------------------------------------------------------------------
// SyncVault — the HMAC identity proof (SEC-10), without any server module
// ---------------------------------------------------------------------------
// Split out of auth.ts (review 2026-11-12 #20) so the light client entry
// (`@syncvault/service/client`) does not load fastify-plugin for it.
// ---------------------------------------------------------------------------

import crypto from 'node:crypto';

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function macFromHash(hash: string, nonce: string): string {
  return crypto.createHmac('sha256', hash).update(nonce, 'utf8').digest('hex');
}

/**
 * The identity proof a client checks BEFORE it sends its token (SEC-10).
 *
 * Keyed with the HASH of the token, which is all the service stores for a
 * paired client — so the service can answer for every client, and a process
 * squatting on port 7432 while the service is stopped cannot answer for any.
 */
export function challengeMac(token: string, nonce: string): string {
  return macFromHash(sha256Hex(token), nonce);
}
