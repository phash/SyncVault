// ---------------------------------------------------------------------------
// SyncVault — Pagination query parsing
// ---------------------------------------------------------------------------
// Single place that parses + validates + clamps the `limit`/`offset` query
// pair shared by every paginated GET route. Before this helper the identical
// `parseInt + isNaN/negative guard + Math.min(limit, MAX_PAGE_LIMIT)` block was
// copy-pasted across four run-route handlers, so one handler could silently
// forget the clamp and re-open the MAX_PAGE_LIMIT bypass (CLEAN-02).
//
// Returns a discriminated result rather than throwing, matching the original
// inline code's behaviour exactly: each handler returns
// `reply.status(400).send({ error: 'Invalid pagination parameters' })` itself
// on bad input (a direct reply, NOT routed through the global error handler —
// the handler's 4xx branch only catches Fastify-internal errors, not errors
// thrown from a prefixed child route context).
// ---------------------------------------------------------------------------

import { MAX_PAGE_LIMIT } from './constants.js';

export interface PaginationQuery {
  limit?: string;
  offset?: string;
}

/** Error message returned (verbatim) for invalid pagination input. */
export const INVALID_PAGINATION_MESSAGE = 'Invalid pagination parameters';

export type PaginationResult = { ok: true; limit: number; offset: number } | { ok: false };

/**
 * Parse the `limit`/`offset` query string pair.
 *
 * @param query        The request's parsed query string.
 * @param defaultLimit Limit applied when `limit` is absent. Still clamped to
 *                     `MAX_PAGE_LIMIT`.
 * @returns `{ ok: true, limit, offset }` on success (limit clamped to
 *          `[0, MAX_PAGE_LIMIT]`), or `{ ok: false }` when either value is
 *          non-numeric or negative — the caller maps that to a 400.
 */
export function parsePaginationQuery(
  query: PaginationQuery,
  defaultLimit: number,
): PaginationResult {
  const rawLimit = query.limit ? parseInt(query.limit, 10) : defaultLimit;
  const rawOffset = query.offset ? parseInt(query.offset, 10) : 0;

  if (isNaN(rawLimit) || isNaN(rawOffset) || rawLimit < 0 || rawOffset < 0) {
    return { ok: false };
  }

  return {
    ok: true,
    limit: Math.min(rawLimit, MAX_PAGE_LIMIT),
    offset: rawOffset,
  };
}
