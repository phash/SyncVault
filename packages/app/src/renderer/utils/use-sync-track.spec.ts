// ---------------------------------------------------------------------------
// SyncVault — useSyncTrack folds a sample in the render that shows it
// ---------------------------------------------------------------------------
// Review 2026-11-12 #132: the hook folded each progress sample in an effect
// followed by setState, so every running sync row and card committed twice
// per sample, and the first commit paired the new sample with the previous
// sample's track.
// ---------------------------------------------------------------------------

import { useEffect } from 'react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { SyncProgress } from '@syncvault/core';
import { useSyncTrack, type SyncTrack } from './live-transfer.js';

const T = 1_760_000_000_000;

function sample(runId: string, bytesCopied: number): SyncProgress {
  return {
    runId,
    jobId: 'j1',
    currentFile: `f${bytesCopied}`,
    filesTotal: 100,
    filesCopied: bytesCopied / 10,
    bytesTotal: 10_000,
    bytesCopied,
    bytesPerSecond: 5,
  } as unknown as SyncProgress; // a live sample carries only these fields
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useSyncTrack (Review 2026-11-12 #132)', () => {
  it('commits once per sample, and no commit pairs a sample with an older track', () => {
    let clock = T;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const committed: Array<{ progress: SyncProgress; track: SyncTrack | null }> = [];
    const { rerender } = renderHook(
      ({ progress }: { progress: SyncProgress }) => {
        const track = useSyncTrack(progress);
        useEffect(() => {
          committed.push({ progress, track });
        });
        return track;
      },
      { initialProps: { progress: sample('run-1', 0) } },
    );

    committed.length = 0;
    for (let i = 1; i <= 10; i++) {
      clock = T + i * 100;
      rerender({ progress: sample('run-1', i * 10) });
    }

    expect(committed).toHaveLength(10);
    for (const { progress, track } of committed) {
      expect(track?.runId).toBe(progress.runId);
      expect(track?.lastBytesCopied).toBe(progress.bytesCopied);
    }
    expect(committed.at(-1)?.track?.lastBytesAt).toBe(T + 1000);
  });

  it('a new run starts a new track in the same render', () => {
    const { result, rerender } = renderHook(
      ({ progress }: { progress: SyncProgress }) => useSyncTrack(progress),
      { initialProps: { progress: sample('run-1', 50) } },
    );
    rerender({ progress: sample('run-2', 0) });
    expect(result.current?.runId).toBe('run-2');
    expect(result.current?.lastBytesCopied).toBe(0);
  });

  it('no sample, no track', () => {
    const initialProps: { progress: SyncProgress | undefined } = { progress: sample('run-1', 50) };
    const { result, rerender } = renderHook(
      ({ progress }: { progress: SyncProgress | undefined }) => useSyncTrack(progress),
      { initialProps },
    );
    expect(result.current).not.toBeNull();
    rerender({ progress: undefined });
    expect(result.current).toBeNull();
  });
});
