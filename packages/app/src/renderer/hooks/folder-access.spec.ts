// ---------------------------------------------------------------------------
// Review 2026-11-12 #156: the builder's grant must not append a folder the
// allowlist already holds in another case.
// ---------------------------------------------------------------------------
import { describe, it, expect, vi } from 'vitest';
import { grantFolder } from './folder-access.js';

describe('grantFolder', () => {
  it('appends a new folder to the full list', async () => {
    const saveAllowedRoots = vi.fn().mockResolvedValue(undefined);
    await grantFolder(
      { fetchAllowedRoots: vi.fn().mockResolvedValue(['C:\\Docs']), saveAllowedRoots },
      'D:\\Daten',
    );
    expect(saveAllowedRoots).toHaveBeenCalledWith(['C:\\Docs', 'D:\\Daten']);
  });

  it('does not append a folder stored in another case', async () => {
    const saveAllowedRoots = vi.fn().mockResolvedValue(undefined);
    await grantFolder(
      { fetchAllowedRoots: vi.fn().mockResolvedValue(['d:\\daten']), saveAllowedRoots },
      'D:\\Daten',
    );
    expect(saveAllowedRoots).toHaveBeenCalledWith(['d:\\daten']);
  });
});
