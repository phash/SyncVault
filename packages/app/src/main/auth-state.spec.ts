// ---------------------------------------------------------------------------
// SyncVault — link/folder state change notifications (H-2, F4, F8)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  onServiceLinkStateChange,
  onUnreachableJobFoldersChange,
  setServiceLinkState,
  setUnreachableJobFolders,
} from './auth-state.js';

describe('auth-state notifications', () => {
  beforeEach(() => {
    setServiceLinkState('embedded');
    setUnreachableJobFolders([]);
  });

  it('reports a link change once, and not a repeat of the same state', () => {
    const seen = vi.fn();
    const off = onServiceLinkStateChange(seen);
    setServiceLinkState('unreachable');
    setServiceLinkState('unreachable');
    setServiceLinkState('paired');
    expect(seen.mock.calls).toEqual([['unreachable'], ['paired']]);
    off();
    setServiceLinkState('needs-pairing');
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it('reports every finished folder scan, even an empty one', () => {
    const seen = vi.fn();
    const off = onUnreachableJobFoldersChange(seen);
    setUnreachableJobFolders(['D:\\Fotos']);
    setUnreachableJobFolders([]);
    expect(seen.mock.calls).toEqual([[['D:\\Fotos']], [[]]]);
    off();
  });

  it('one throwing listener does not starve the others', () => {
    const good = vi.fn();
    const offBad = onServiceLinkStateChange(() => {
      throw new Error('window gone');
    });
    const offGood = onServiceLinkStateChange(good);
    setServiceLinkState('paired');
    expect(good).toHaveBeenCalledWith('paired');
    offBad();
    offGood();
  });
});
