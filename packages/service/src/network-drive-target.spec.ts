import { describe, it, expect, vi } from 'vitest';
import { createNetworkDriveTarget } from './network-drive-target.js';

describe('createNetworkDriveTarget', () => {
  it('answers the share a drive letter maps to, null for a local drive', async () => {
    const target = createNetworkDriveTarget({
      platform: 'win32',
      realpath: async (p) => (p === 'M:\\' ? '\\\\nas\\data\\' : p),
    });
    await expect(target('M:\\')).resolves.toBe('\\\\nas\\data\\');
    await expect(target('C:\\')).resolves.toBe(null);
  });

  it('a drive whose root cannot be read counts as local (RAM disks fail realpath)', async () => {
    const target = createNetworkDriveTarget({
      platform: 'win32',
      realpath: async () => {
        throw Object.assign(new Error('EISDIR'), { code: 'EISDIR' });
      },
    });
    await expect(target('R:\\')).resolves.toBe(null);
  });

  it('a drive that does not answer in time is unknown', async () => {
    const target = createNetworkDriveTarget({
      platform: 'win32',
      realpath: () => new Promise<string>(() => undefined),
      timeoutMs: 10,
    });
    await expect(target('M:\\')).resolves.toBeUndefined();
  });

  it('asks nothing off Windows', async () => {
    const realpath = vi.fn(async (p: string) => p);
    await expect(createNetworkDriveTarget({ platform: 'linux', realpath })('M:\\')).resolves.toBe(
      null,
    );
    expect(realpath).not.toHaveBeenCalled();
  });
});
