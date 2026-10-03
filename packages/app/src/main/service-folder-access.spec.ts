// ---------------------------------------------------------------------------
// SyncVault — service-account folder grants by the folder's owner (SEC-6)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { grantAsOwner, regrantOwnedJobFolders } from './service-folder-access.js';

const ICACLS = 'C:\\Windows\\System32\\icacls.exe';
const grantArgs = (f: string): string[] => [
  f,
  '/grant',
  '*S-1-5-80-1-2-3-4-5:(OI)(CI)M',
  '/C',
  '/L',
  '/Q',
];

describe('grantAsOwner', () => {
  it('grants with the user own rights and returns what the user does not own', async () => {
    const run = vi.fn(async (_f: string, args: string[]) => (args[0] === 'D:\\Admin' ? 5 : 0));
    const remaining = await grantAsOwner(['C:\\Users\\m\\Fotos', 'D:\\Admin'], {
      icacls: ICACLS,
      run,
      grantArgs,
    });
    expect(remaining).toEqual(['D:\\Admin']);
    expect(run).toHaveBeenCalledWith(ICACLS, grantArgs('C:\\Users\\m\\Fotos'));
  });
});

describe('regrantOwnedJobFolders', () => {
  it('grants only the job folders the service cannot reach', async () => {
    const run = vi.fn(async () => 0);
    const left = await regrantOwnedJobFolders({
      icacls: ICACLS,
      run,
      grantArgs,
      getJson: async (p) =>
        p === '/api/jobs'
          ? { data: [{ source: { path: 'C:\\Users\\m\\Docs' }, destination: { path: 'E:\\B' } }] }
          : { data: [] },
      checkAccess: async (f) => (f === 'C:\\Users\\m\\Docs' ? 'no-access' : 'ok'),
      collectFolders: ({ jobs }) =>
        jobs.flatMap((j) => {
          const job = JSON.parse(j) as { source: { path: string }; destination: { path: string } };
          return [job.source.path, job.destination.path];
        }),
    });
    expect(left).toEqual([]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(ICACLS, grantArgs('C:\\Users\\m\\Docs'));
  });

  it('reports what it could not grant instead of pretending', async () => {
    const left = await regrantOwnedJobFolders({
      icacls: ICACLS,
      run: async () => 5,
      grantArgs,
      getJson: async () => ({ data: [{ path: 'D:\\X' }] }),
      checkAccess: async () => 'no-access',
      collectFolders: () => ['D:\\X'],
    });
    expect(left).toEqual(['D:\\X']);
  });
});
