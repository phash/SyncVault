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
  /**
   * The body stream. A real Response always has the property (null for no
   * body); only hand-built test doubles leave it out — those are read via
   * `text()` and cut to the cap afterwards.
   */
  readonly body?: BodyStreamLike | null;
  readonly headers?: { get(name: string): string | null };
}

/** What a capped read needs of a body stream (built-in and undici@8 alike). */
export interface BodyStreamLike {
  getReader(): {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel(reason?: unknown): Promise<void>;
    releaseLock(): void;
  };
}

/**
 * Review 2026-11-12 #178: how much of an upstream error body goes into the
 * error message (and so into the log). A reverse proxy's multi-MB HTML page
 * used to go there whole, on every chat message and every test.
 */
export const ERROR_BODY_EXCERPT_BYTES = 4096;

/** A response longer than the caller allows. Ends up as the route's fixed 500. */
export const RESPONSE_TOO_LARGE_MESSAGE = 'Provider response too large';

interface CappedRead {
  text: string;
  truncated: boolean;
}

/**
 * Reads at most `maxBytes` of the body. On more, the stream is cancelled at
 * once and `truncated` is set — nothing beyond the cap is ever buffered.
 */
async function readUpTo(res: FetchResponseLike, maxBytes: number): Promise<CappedRead> {
  if (res.body === undefined) {
    // A test double without a stream (see FetchResponseLike.body).
    const text = await res.text();
    const bytes = new TextEncoder().encode(text);
    if (bytes.length <= maxBytes) return { text, truncated: false };
    return { text: new TextDecoder().decode(bytes.subarray(0, maxBytes)), truncated: true };
  }
  if (res.body === null) return { text: '', truncated: false };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (received + value.length > maxBytes) {
        text += decoder.decode(value.subarray(0, maxBytes - received), { stream: true });
        await reader.cancel().catch(() => undefined);
        return { text, truncated: true };
      }
      received += value.length;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return { text: text + decoder.decode(), truncated: false };
}

/**
 * The body as text, refused with an {@link AiProviderError} when it is longer
 * than `maxBytes` — by its declared Content-Length before anything is read,
 * else as soon as the stream passes the cap (#178).
 */
export async function readCappedText(res: FetchResponseLike, maxBytes: number): Promise<string> {
  const declared = Number(res.headers?.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    if (res.body) {
      const reader = res.body.getReader();
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    throw new AiProviderError(RESPONSE_TOO_LARGE_MESSAGE, 502);
  }
  const { text, truncated } = await readUpTo(res, maxBytes);
  if (truncated) throw new AiProviderError(RESPONSE_TOO_LARGE_MESSAGE, 502);
  return text;
}

export async function assertFetchOk<R extends FetchResponseLike>(
  res: R,
  opts: AssertFetchOkOptions,
): Promise<R> {
  if (res.ok) return res;

  const { buildMessage, readBody = false, bodyFallback = 'API error' } = opts;

  if (readBody) {
    // #178: only an excerpt — the message goes into the log.
    const text = await readUpTo(res, ERROR_BODY_EXCERPT_BYTES).then(
      (read) => (read.truncated ? `${read.text}…` : read.text),
      () => bodyFallback,
    );
    throw new AiProviderError(buildMessage(res.status, text), res.status);
  }

  throw new AiProviderError(buildMessage(res.status), res.status);
}
