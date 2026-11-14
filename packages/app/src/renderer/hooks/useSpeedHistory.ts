// ---------------------------------------------------------------------------
// SyncVault — speed history for the job card curve
// ---------------------------------------------------------------------------
// One ring buffer per key (a run id), kept at module level so a card that is
// unmounted and mounted again (navigating away and back) keeps its curve. A
// card opened mid-run starts its curve from that moment. One sample per
// second on the hook's own timer, so the curve has an even time axis however
// irregular the events are. Display only.
// ---------------------------------------------------------------------------

import { useEffect, useRef, useState } from 'react';
import { isDocumentHidden } from '../utils/visibility.js';

/** Samples kept per key: 3 minutes at one per second. */
export const SPEED_HISTORY_SAMPLES = 180;
/** Sampling interval. */
export const SPEED_HISTORY_INTERVAL_MS = 1000;
/** Keys kept at most — a finished run's buffer must not live forever. */
const MAX_KEYS = 20;

interface Buffer {
  samples: number[];
  /** When the last sample was taken: two users of one key sample once. */
  lastSampleAt: number;
}

const buffers = new Map<string, Buffer>();

function bufferFor(key: string): Buffer {
  let buffer = buffers.get(key);
  if (buffer === undefined) {
    buffer = { samples: [], lastSampleAt: -Infinity };
    buffers.set(key, buffer);
    // Insertion order is age order: evict the oldest beyond the cap.
    for (const oldKey of buffers.keys()) {
      if (buffers.size <= MAX_KEYS) break;
      if (oldKey !== key) buffers.delete(oldKey);
    }
  }
  return buffer;
}

export function useSpeedHistory(key: string, bytesPerSecond: number | null): number[] {
  const latest = useRef(bytesPerSecond);
  useEffect(() => {
    latest.current = bytesPerSecond;
  }, [bytesPerSecond]);

  const [shown, setShown] = useState<{ key: string; samples: number[] }>(() => ({
    key,
    samples: [...(buffers.get(key)?.samples ?? [])],
  }));

  // A new key: show an empty curve from this render on (state derived from props).
  if (shown.key !== key) setShown({ key, samples: [] });

  const previousKey = useRef(key);
  useEffect(() => {
    if (previousKey.current !== key) {
      // A new run: the old curve goes, the new one starts empty.
      buffers.delete(previousKey.current);
      buffers.delete(key);
      previousKey.current = key;
    }
    const timer = setInterval(() => {
      // Review 2026-11-12 #96: no samples while the window is hidden — the
      // live speed is frozen then, and the quiet time was drawn as a stretch
      // of 0 B/s that never happened. The hidden span drops out of the curve.
      if (isDocumentHidden()) return;
      const buffer = bufferFor(key);
      const now = Date.now();
      if (now - buffer.lastSampleAt >= SPEED_HISTORY_INTERVAL_MS * 0.9) {
        buffer.lastSampleAt = now;
        buffer.samples.push(latest.current ?? 0);
        if (buffer.samples.length > SPEED_HISTORY_SAMPLES) {
          buffer.samples.splice(0, buffer.samples.length - SPEED_HISTORY_SAMPLES);
        }
      }
      setShown({ key, samples: [...buffer.samples] });
    }, SPEED_HISTORY_INTERVAL_MS);
    return (): void => clearInterval(timer);
  }, [key]);

  return shown.key === key ? shown.samples : [];
}
