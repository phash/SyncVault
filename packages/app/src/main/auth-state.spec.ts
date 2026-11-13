// ---------------------------------------------------------------------------
// SyncVault — link/folder state change notifications (H-2, F4, F8)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  clearEmbeddedAuthToken,
  getEmbeddedAuthToken,
  setEmbeddedAuthToken,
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

// Review 2026-11-12 #41: while the embedded server is down (config restore,
// failed start) its master token must not go to whatever listens on 7432.
describe('embedded auth token', () => {
  it('can be cleared', () => {
    setEmbeddedAuthToken('t');
    clearEmbeddedAuthToken();
    expect(getEmbeddedAuthToken()).toBeNull();
  });

  it('electron-main clears it when the server is released and when a start fails', () => {
    const main = readFileSync(path.join(__dirname, 'electron-main.ts'), 'utf8');
    const release = /const releaseServer = async[\s\S]*?\n {2}\};/.exec(main)?.[0] ?? '';
    expect(release).toMatch(/clearEmbeddedAuthToken\(\)/);
    const failedStart =
      /\} catch \(err\) \{\n {4}stopStallWatch\(\);[\s\S]*?\n {2}\}\n\}/.exec(main)?.[0] ?? '';
    expect(failedStart).toMatch(/clearEmbeddedAuthToken\(\)/);
  });

  // Review 2026-11-12 #113: the quit drain closes the port long before the
  // process exits; the renderer must not get the token in that gap.
  it('electron-main clears it first thing in the quit drain teardown', () => {
    const main = readFileSync(path.join(__dirname, 'electron-main.ts'), 'utf8');
    const teardown = /teardown: \(\) => \{[\s\S]*?\n {2}\},\n/.exec(main)?.[0] ?? '';
    expect(teardown).not.toBe('');
    const clearAt = teardown.indexOf('clearEmbeddedAuthToken()');
    expect(clearAt).toBeGreaterThan(-1);
    expect(clearAt).toBeLessThan(teardown.indexOf('linkSupervisor.stop()'));
  });
});
