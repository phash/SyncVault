// ---------------------------------------------------------------------------
// SyncVault — "Dienst härten" status (owner decision 2026-10-03)
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { folderRights, rightFor } from '@syncvault/service/client';
import { hardeningOffer, hardeningStatus } from './service-hardening.js';

const collect = ({ jobs }: { jobs: readonly string[] }): string[] =>
  jobs.flatMap((j) => {
    const job = JSON.parse(j) as { source: { path: string }; destination: { path: string } };
    return [job.source.path, job.destination.path];
  });

describe('hardeningStatus', () => {
  it('offers nothing once the service runs as the virtual account', async () => {
    const status = await hardeningStatus({
      getJson: async (p) => (p === '/health' ? { serviceAccount: 'virtual' } : { data: [] }),
      collectFolders: () => [],
      hasServiceAce: async () => true,
    });
    expect(status).toEqual({ offer: false, folders: [] });
  });

  it('lists every job folder with what the switch would need', async () => {
    const status = await hardeningStatus({
      getJson: async (p) => {
        if (p === '/health') return { serviceAccount: 'localsystem' };
        if (p === '/api/jobs') {
          return {
            data: [
              { source: { path: 'C:\\Users\\m\\Docs' }, destination: { path: 'E:\\Backup' } },
              { source: { path: '\\\\nas\\share' }, destination: { path: 'D:\\New' } },
            ],
          };
        }
        return { data: [] };
      },
      collectFolders: collect,
      hasServiceAce: async (f) => (f === 'D:\\New' ? null : f === 'E:\\Backup'),
    });
    expect(status).toEqual({
      offer: true,
      folders: [
        { path: 'C:\\Users\\m\\Docs', state: 'needs-grant' },
        { path: 'E:\\Backup', state: 'granted' },
        { path: '\\\\nas\\share', state: 'network' },
        { path: 'D:\\New', state: 'missing' },
      ],
    });
  });
});

// Review 2026-11-12 #92: the work folder for packed Sicherungen is a folder
// the service writes; after the switch a Sicherung failed when it was not
// granted. It is listed like a job folder (the default lives in the data dir).
describe('hardeningStatus — work folder for archives', () => {
  it('lists a stored work folder, and nothing for the default', async () => {
    const answer = (stored: string | null) => async (p: string) => {
      if (p === '/health') return { serviceAccount: 'localsystem' };
      if (p === '/api/settings/backup-staging') {
        return { data: { stored, effective: stored ?? 'C:\\ProgramData\\SyncVault\\staging' } };
      }
      return { data: [] };
    };
    const withStored = await hardeningStatus({
      getJson: answer('D:\\SyncVault-Temp'),
      collectFolders: () => [],
      hasServiceAce: async () => false,
    });
    expect(withStored.folders).toEqual([{ path: 'D:\\SyncVault-Temp', state: 'needs-grant' }]);

    const withDefault = await hardeningStatus({
      getJson: answer(null),
      collectFolders: () => [],
      hasServiceAce: async () => false,
    });
    expect(withDefault.folders).toEqual([]);
  });
});

// Review 2026-11-12 #80: a drive letter mapped in the user's session (M:)
// does not exist for the service; offering a grant led to UAC prompts that
// could never help.
describe('hardeningStatus — mapped network drives', () => {
  it('names a mapped drive as such and never asks for its ACL', async () => {
    const asked: string[] = [];
    const status = await hardeningStatus({
      getJson: async (p) => {
        if (p === '/health') return { serviceAccount: 'localsystem' };
        if (p === '/api/jobs') {
          return { data: [{ source: { path: 'D:\\Daten' }, destination: { path: 'M:\\Backup' } }] };
        }
        return { data: [] };
      },
      collectFolders: collect,
      hasServiceAce: async (f) => {
        asked.push(f);
        return false;
      },
      isMappedDrive: async (f) => f.startsWith('M:'),
    });
    expect(status.folders).toEqual([
      { path: 'D:\\Daten', state: 'needs-grant' },
      { path: 'M:\\Backup', state: 'mapped-drive' },
    ]);
    expect(asked).toEqual(['D:\\Daten']);
  });
});

describe('hardeningStatus — one entry per folder (F11)', () => {
  it('dedupes case-insensitively, keeping the first spelling', async () => {
    const status = await hardeningStatus({
      getJson: async (p) => (p === '/health' ? { serviceAccount: 'localsystem' } : { data: [] }),
      collectFolders: () => [
        'C:\\Users\\m\\Docs',
        'c:\\users\\M\\docs',
        '\\\\NAS\\x',
        '\\\\nas\\X',
      ],
      hasServiceAce: async () => false,
    });
    expect(status.folders).toEqual([
      { path: 'C:\\Users\\m\\Docs', state: 'needs-grant' },
      { path: '\\\\NAS\\x', state: 'network' },
    ]);
  });
});

// Review 2026-11-12 #15: Settings needs only the offer — one /health call,
// no job list, no per-folder PowerShell probe.
describe('hardeningOffer', () => {
  it.each([
    ['localsystem', true],
    ['virtual', false],
    [undefined, false],
  ])('account %s → offer %s, asking /health only', async (account, offer) => {
    const asked: string[] = [];
    const result = await hardeningOffer(async (p) => {
      asked.push(p);
      return p === '/health' ? { serviceAccount: account } : { data: [] };
    });
    expect(result).toBe(offer);
    expect(asked).toEqual(['/health']);
  });

  it('offers nothing when /health does not answer', async () => {
    expect(await hardeningOffer(async () => null)).toBe(false);
  });
});

// Field feedback 2026-12 #8: a folder every job only reads needs no more
// than Read & execute — the ACE check is asked for the folder's own right.
describe('hardeningStatus — right per folder', () => {
  it('asks for read on a backup source and modify on its destination', async () => {
    const asked: Array<[string, string]> = [];
    const status = await hardeningStatus({
      getJson: async (p) => {
        if (p === '/health') return { serviceAccount: 'localsystem' };
        if (p === '/api/jobs') {
          return {
            data: [
              { type: 'backup', source: { path: 'E:\\Src' }, destination: { path: 'M:\\Dst' } },
            ],
          };
        }
        return { data: [] };
      },
      collectFolders: collect,
      rightOf: (sources) => {
        const rights = folderRights(sources);
        return (folder) => rightFor(folder, rights);
      },
      hasServiceAce: async (f, right) => {
        asked.push([f, right]);
        return true;
      },
    });
    expect(asked).toEqual([
      ['E:\\Src', 'read'],
      ['M:\\Dst', 'modify'],
    ]);
    expect(status.folders.every((f) => f.state === 'granted')).toBe(true);
  });
});
