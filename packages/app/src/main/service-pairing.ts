// ---------------------------------------------------------------------------
// SyncVault — connect the desktop app to a running Windows Service
// ---------------------------------------------------------------------------
// SVC-6 / SEC-10 (review 2026-10-03). When the Windows Service owns port
// 7432, the app's embedded server cannot start, and the app used to "adopt"
// whatever answered /health without ever getting a token: every API call was
// a 401. Worse, a process squatting on the port while the service was
// stopped got adopted the same way.
//
// Now the app talks to the service only with its OWN client token, obtained
// once through an administrator-approved `syncvault service pair` (see
// packages/service/src/pairing.ts), kept encrypted with Electron safeStorage
// (DPAPI), and used only after the listener has proven it is the service.
// ---------------------------------------------------------------------------

import type { IdentityVerdict, PairingRecord } from '@syncvault/service/client';

export type ForeignReason = 'app-instance' | 'identity-mismatch';

/** What the app knows about the server on port 7432. */
export type ServiceLink =
  | { state: 'paired'; clientId: string; token: string }
  /** The service runs, this user has no (valid) client token yet. */
  | { state: 'needs-pairing' }
  /**
   * Something answers that is not a service we can trust: another app
   * instance (its own database — usually another Windows user's session), or
   * a listener that failed the challenge. The reason only picks the text the
   * user reads; neither ever gets a token.
   */
  | { state: 'foreign'; reason: ForeignReason }
  | { state: 'unreachable' };

export interface StoredClient {
  clientId: string;
  token: string;
}

export interface PairingDeps {
  fetch: typeof fetch;
  verify: (baseUrl: string, clientId: string, token: string) => Promise<IdentityVerdict>;
  parseRecord: (raw: string) => PairingRecord | null;
  readStoredClient: () => Promise<StoredClient | null>;
  storeClient: (client: StoredClient) => Promise<void>;
  forgetStoredClient: () => Promise<void>;
  currentUserSid: () => Promise<string | null>;
  /** Raw hand-over file content for `sid`, or null when there is none. */
  readHandover: (sid: string) => Promise<string | null>;
  deleteHandover: (sid: string) => Promise<void>;
  /** Run `syncvault service pair` elevated (UAC); resolves with its exit code. */
  runElevatedPair: (sid: string) => Promise<number>;
}

/** How long `/health` may take before the listener counts as unreachable. */
export const HEALTH_PROBE_TIMEOUT_MS = 5_000;

interface HealthAnswer {
  mode: string;
  /** `serviceAccount` from /health; null when absent. */
  serviceAccount: string | null;
}

/** /health, or null when it cannot be read. */
async function readHealth(baseUrl: string, deps: PairingDeps): Promise<HealthAnswer | null> {
  // Bounded, body read included: a listener that accepts and never answers
  // otherwise holds the whole start. No credential ever goes to /health.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), HEALTH_PROBE_TIMEOUT_MS);
  try {
    const res = await deps.fetch(`${baseUrl}/health`, { redirect: 'error', signal: abort.signal });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    const record =
      body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    const mode = record['mode'];
    const account = record['serviceAccount'];
    return {
      mode: typeof mode === 'string' ? mode : 'app',
      serviceAccount: typeof account === 'string' ? account : null,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Work out whether — and with which token — the app may use the service.
 * Never returns a token that failed the identity challenge.
 */
export async function connectToRunningService(
  baseUrl: string,
  deps: PairingDeps,
): Promise<ServiceLink> {
  const health = await readHealth(baseUrl, deps);
  if (health === null) return { state: 'unreachable' };
  // Another desktop app instance (e.g. a second user session) serves its own
  // database: adopting it would show and run the wrong jobs.
  if (health.mode !== 'service') return { state: 'foreign', reason: 'app-instance' };
  // Fix run 5: as LocalSystem the service refuses every client token (401
  // harden-first). The notice then offers "Jetzt härten"; the supervisor
  // keeps retrying, and the stored token (or hand-over) is used again once
  // the service runs as the virtual account. Nothing is read or thrown away.
  if (health.serviceAccount === 'localsystem') return { state: 'needs-pairing' };

  const stored = await deps.readStoredClient();
  if (stored !== null) {
    const verdict = await deps.verify(baseUrl, stored.clientId, stored.token);
    if (verdict === 'verified') {
      return { state: 'paired', clientId: stored.clientId, token: stored.token };
    }
    if (verdict === 'mismatch') return { state: 'foreign', reason: 'identity-mismatch' };
    if (verdict === 'unreachable') return { state: 'unreachable' };
    // unknown-client: revoked by an administrator — or a squatter answering
    // 404 to make us throw a good token away. Keep it; a fresh hand-over
    // below replaces it, and otherwise the next start tries it again.
  }

  const sid = await deps.currentUserSid();
  if (sid === null) return { state: 'needs-pairing' };
  const raw = await deps.readHandover(sid);
  if (raw === null) return { state: 'needs-pairing' };
  const record = deps.parseRecord(raw);
  if (record === null) return { state: 'needs-pairing' };
  const verdict = await deps.verify(baseUrl, record.clientId, record.token);
  if (verdict !== 'verified')
    return verdict === 'mismatch'
      ? { state: 'foreign', reason: 'identity-mismatch' }
      : { state: 'needs-pairing' };
  await deps.storeClient({ clientId: record.clientId, token: record.token });
  // The plaintext hand-over has done its job; the encrypted copy is ours.
  await deps.deleteHandover(sid);
  return { state: 'paired', clientId: record.clientId, token: record.token };
}

/** Thrown when the elevated pairing did not complete (UAC declined, …). */
export class PairingFailedError extends Error {
  constructor(readonly exitCode: number) {
    super(`Pairing did not complete (exit code ${exitCode})`);
    this.name = 'PairingFailedError';
  }
}

/**
 * Exit code of `syncvault service pair` when the service still runs as
 * LocalSystem (review 2026-11-12 #1) — also what the app reports without
 * asking for consent when /health already says so.
 */
export const PAIR_HARDEN_FIRST_EXIT = 7;

/**
 * Exit code of `syncvault service pair` when %ProgramData%\SyncVault-pairing
 * belongs to another user (review 2026-11-12 #163).
 */
export const PAIR_DIR_FOREIGN_EXIT = 6;

/** Ask for an administrator's consent, pair, and connect. */
export async function pairWithService(baseUrl: string, deps: PairingDeps): Promise<ServiceLink> {
  const sid = await deps.currentUserSid();
  if (sid === null) throw new PairingFailedError(-1);
  // A convenience only — the CLI and the service refuse on their own. A
  // listener we have not verified can at most save the user a UAC prompt.
  if ((await readHealth(baseUrl, deps))?.serviceAccount === 'localsystem') {
    throw new PairingFailedError(PAIR_HARDEN_FIRST_EXIT);
  }
  const exitCode = await deps.runElevatedPair(sid);
  if (exitCode !== 0) throw new PairingFailedError(exitCode);
  return connectToRunningService(baseUrl, deps);
}

/** SYSTEM and BUILTIN\Administrators — the only owners a hand-over may have. */
const HANDOVER_OWNERS: ReadonlySet<string> = new Set(['S-1-5-18', 'S-1-5-32-544']);

export interface HandoverReadDeps {
  /**
   * Owner SID and content of `file` from ONE open handle (never an owner
   * check followed by a second read by path — that could be raced); null
   * when it cannot be read.
   */
  readOwnedFile: (file: string) => Promise<{ owner: string; content: string } | null>;
}

/**
 * The hand-over file's content — only when SYSTEM or Administrators own it.
 *
 * `%ProgramData%` lets every user create folders, so a standard user can
 * create `SyncVault-pairing` before the first `service pair` and plant a
 * record of their own there: the app would then "pair" with a client token
 * that user controls. The elevated pairing writes the file as Administrators
 * (and refuses a directory anyone else owns), so the owner tells the two apart.
 * Null — "no hand-over" — on any doubt.
 */
export async function readAdminOwnedHandover(
  file: string,
  deps: HandoverReadDeps,
): Promise<string | null> {
  try {
    const read = await deps.readOwnedFile(file);
    if (read === null || !HANDOVER_OWNERS.has(read.owner)) return null;
    return read.content;
  } catch {
    return null;
  }
}

/** `whoami /user /fo csv /nh` → `"desktop\\name","S-1-5-21-…"` → the SID. */
export function parseWhoamiSid(output: string): string | null {
  // Local/AD (S-1-5-21-…) and Microsoft Entra ID (S-1-12-1-…) accounts.
  const match = /"(S-1-5-21-\d+-\d+-\d+-\d+|S-1-12-1-\d+-\d+-\d+-\d+)"/.exec(output);
  return match?.[1] ?? null;
}
