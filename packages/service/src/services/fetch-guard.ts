// ---------------------------------------------------------------------------
// SyncVault — fetch() response guard
// ---------------------------------------------------------------------------
// Extracts the `if (!res.ok) { [read body;] throw }` boilerplate that was
// duplicated across the AI/Ollama HTTP clients (CLEAN-03). One place that
// optionally reads the body once (best-effort) and throws a typed
// `AiProviderError` carrying the upstream status.
//
// The exact thrown message is supplied by the caller via `buildMessage` so
// each call site keeps its current, client-visible string byte-for-byte — the
// goal is to dedup the mechanics (ok-check, single body read, typed throw),
// not to homogenise the wording (which would change responses some routes
// already surface to clients).
// ---------------------------------------------------------------------------

import { AiProviderError } from '../service-errors.js';

export interface AssertFetchOkOptions {
  /**
   * Builds the thrown error message. Receives the upstream HTTP status and,
   * when `readBody` is true, the (best-effort) response body text. Keeping the
   * message a caller responsibility preserves each site's exact wording.
   */
  buildMessage: (status: number, body?: string) => string;
  /**
   * When true, read the response body once (best-effort) and pass it to
   * `buildMessage`. When false (default), the body is not read and `buildMessage`
   * receives only the status.
   */
  readBody?: boolean;
  /** Fallback body text when the read fails (only used when `readBody` is true). */
  bodyFallback?: string;
}

/**
 * Throws an {@link AiProviderError} when `res.ok` is false, reading the body at
 * most once. No-op for OK responses (returns the same `res` for chaining).
 */
/**
 * What the guard reads of a response — the built-in fetch's `Response` and
 * undici's own (#39) both fit.
 */
export interface FetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}

export async function assertFetchOk<R extends FetchResponseLike>(
  res: R,
  opts: AssertFetchOkOptions,
): Promise<R> {
  if (res.ok) return res;

  const { buildMessage, readBody = false, bodyFallback = 'API error' } = opts;

  if (readBody) {
    const text = await res.text().catch(() => bodyFallback);
    throw new AiProviderError(buildMessage(res.status, text), res.status);
  }

  throw new AiProviderError(buildMessage(res.status), res.status);
}
