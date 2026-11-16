import { createHash, randomBytes } from 'node:crypto';

const HOUR = 3600_000;
const DAY = 86400_000;

/** In-memory limiter. Keys are salted hashes; the salt lives only in this process. */
export function createRateLimiter({
  perHour = 5,
  perDay = 20,
  globalPerDay = 200,
  now = Date.now,
} = {}) {
  const salt = randomBytes(16);
  /** @type {Map<string, number[]>} */
  const hits = new Map();
  let globalHits = [];

  const key = (ip) => createHash('sha256').update(salt).update(String(ip)).digest('hex');
  const prune = (arr, t) => arr.filter((x) => t - x < DAY);
  const retryAfter = (arr, window, t) => Math.max(1, Math.ceil((arr[0] + window - t) / 1000));

  return {
    check(ip) {
      const t = now();
      globalHits = prune(globalHits, t);
      if (globalHits.length >= globalPerDay)
        return { ok: false, retryAfterSec: retryAfter(globalHits, DAY, t) };

      const k = key(ip);
      const day = prune(hits.get(k) ?? [], t);
      const hour = day.filter((x) => t - x < HOUR);
      if (hour.length >= perHour) {
        hits.set(k, day);
        return { ok: false, retryAfterSec: retryAfter(hour, HOUR, t) };
      }
      if (day.length >= perDay) {
        hits.set(k, day);
        return { ok: false, retryAfterSec: retryAfter(day, DAY, t) };
      }
      day.push(t);
      hits.set(k, day);
      globalHits.push(t);

      // Keep memory bounded: drop idle keys now and then.
      if (hits.size > 5000)
        for (const [h, arr] of hits) if (prune(arr, t).length === 0) hits.delete(h);
      return { ok: true };
    },
  };
}
