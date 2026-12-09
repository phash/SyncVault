// ---------------------------------------------------------------------------
// SyncVault — the save-time folder check (review 2026-11-12 (3) #13)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { checkFolderForSave, folderCheckErrorKey } from './check-folders.js';
import type { PathCheck } from '../hooks/useServiceApi.js';

function fakeApi(answers: PathCheck[], roots: string[] = ['C:\\Users\\me\\Documents']) {
  const checkPath = vi.fn<(p: string) => Promise<PathCheck>>();
  for (const a of answers) checkPath.mockResolvedValueOnce(a);
  return {
    checkPath,
    fetchAllowedRoots: vi.fn(() => Promise.resolve(roots)),
    saveAllowedRoots: vi.fn<(r: string[]) => Promise<void>>(() => Promise.resolve()),
  };
}

const NOT_ALLOWED: PathCheck = { status: 'not-allowed', access: 'ok' };
const ALLOWED: PathCheck = { status: 'allowed', access: 'ok' };

describe('checkFolderForSave', () => {
  it('grants a picked folder with the FULL list, then checks again', async () => {
    const api = fakeApi([NOT_ALLOWED, ALLOWED]);
    const check = await checkFolderForSave(api, 'D:\\praxisdaten', new Set(['D:\\praxisdaten']));
    expect(check.status).toBe('allowed');
    expect(api.saveAllowedRoots).toHaveBeenCalledWith([
      'C:\\Users\\me\\Documents',
      'D:\\praxisdaten',
    ]);
  });

  it('never grants a typed folder', async () => {
    const api = fakeApi([NOT_ALLOWED]);
    const check = await checkFolderForSave(api, 'D:\\praxisdaten', new Set());
    expect(check.status).toBe('not-allowed');
    expect(api.saveAllowedRoots).not.toHaveBeenCalled();
  });

  it('keeps the refusal when the grant fails', async () => {
    const api = fakeApi([NOT_ALLOWED]);
    api.saveAllowedRoots.mockRejectedValueOnce(new Error('full'));
    const check = await checkFolderForSave(api, 'D:\\x', new Set(['D:\\x']));
    expect(check.status).toBe('not-allowed');
  });
});

describe('folderCheckErrorKey', () => {
  it.each<[PathCheck, string | null]>([
    [ALLOWED, null],
    [{ status: 'unknown', access: 'unknown' }, null],
    [{ status: 'unreachable', access: 'unknown' }, 'simpleJob.error.driveUnreachable'],
    [{ status: 'denied', access: 'ok', reason: 'network-path' }, 'simpleJob.error.networkPath'],
    // WP10 10c: an unregistered share names the way out (Netzwerkfreigaben).
    [
      { status: 'denied', access: 'ok', reason: 'network-path', hint: 'register-share' },
      'simpleJob.error.networkShareNotRegistered',
    ],
    [{ status: 'denied', access: 'ok', reason: 'protected' }, 'simpleJob.error.folderDenied'],
    [NOT_ALLOWED, 'simpleJob.error.folderNotGranted'],
  ])('%j → %s', (check, key) => {
    expect(folderCheckErrorKey(check)).toBe(key);
  });
});
