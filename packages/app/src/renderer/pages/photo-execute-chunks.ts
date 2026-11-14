// ---------------------------------------------------------------------------
// SyncVault — Photo-Sync: split a plan into requests (review 2026-11-12 #3)
// ---------------------------------------------------------------------------
// One request per plan passed the service's body limit at a few thousand
// photos (413) and its 10,000-move cap beyond that: nothing was copied. The
// page now sends the plan in parts, each well inside both limits.
// ---------------------------------------------------------------------------

/** Moves per request — a tenth of the service's MAX_BATCH_MOVES. */
export const PHOTO_EXECUTE_CHUNK_MOVES = 1000;
/** Serialized bytes per request — a quarter of the route's 2 MiB body limit. */
export const PHOTO_EXECUTE_CHUNK_BYTES = 512 * 1024;

/**
 * A part the service refused with 429 is sent again after this wait. The
 * route allows 60 parts a minute; a part whose photos are all already there
 * (EEXIST) or all fail at once finishes in well under a second, so a large
 * plan applied a second time reached it. Mutable only so specs need no
 * real waits.
 */
export const photoExecuteTiming = {
  rateLimitWaitMs: 1000,
  /** About two rate-limit windows. */
  rateLimitRetries: 120,
};

/** Room for `{"moves":[...],"overwrite":false}` around the moves. */
const ENVELOPE_BYTES = 64;

export interface PhotoMove {
  from: string;
  to: string;
}

/**
 * Split `moves` into consecutive parts of at most `maxMoves` moves and at
 * most `maxBytes` of JSON (UTF-8). Order is kept. A single move larger than
 * `maxBytes` still gets a part of its own — the service then answers for it.
 */
export function chunkPhotoMoves<T extends PhotoMove>(
  moves: readonly T[],
  maxMoves = PHOTO_EXECUTE_CHUNK_MOVES,
  maxBytes = PHOTO_EXECUTE_CHUNK_BYTES,
): T[][] {
  const encoder = new TextEncoder();
  const chunks: T[][] = [];
  let current: T[] = [];
  let bytes = ENVELOPE_BYTES;
  for (const move of moves) {
    // +1 for the separating comma.
    const size = encoder.encode(JSON.stringify(move)).length + 1;
    if (current.length > 0 && (current.length >= maxMoves || bytes + size > maxBytes)) {
      chunks.push(current);
      current = [];
      bytes = ENVELOPE_BYTES;
    }
    current.push(move);
    bytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}
