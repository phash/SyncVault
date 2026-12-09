// ---------------------------------------------------------------------------
// SyncVault — "Dienst härten" status (owner decision 2026-10-03)
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { folderRights, rightFor, uncShareKey } from '@syncvault/service/client';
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

// Round 3, T2: only switched-on entries count — an unconfirmed foreign entry
// (imported switched off) must not be listed for a grant, nor its role
// change another folder's right.
describe('hardeningStatus — switched-off entries (T2)', () => {
  it('lists the folders of switched-on jobs and workflows only', async () => {
    const seen: string[] = [];
    const status = await hardeningStatus({
      getJson: async (p) => {
        if (p === '/health') return { serviceAccount: 'localsystem' };
        if (p === '/api/jobs') {
          return {
            data: [
              { enabled: false, source: { path: 'C:\\Off' }, destination: { path: 'E:\\Off' } },
              { enabled: true, source: { path: 'C:\\On' }, destination: { path: 'E:\\On' } },
            ],
          };
        }
        return { data: [] };
      },
      collectFolders: (sources) => {
        seen.push(...sources.jobs);
        return collect(sources);
      },
      rightOf: ({ jobs }) => {
        seen.push(...jobs.map((j) => JSON.stringify(j)));
        return () => 'modify';
      },
      hasServiceAce: async () => false,
    });
    expect(status.folders.map((f) => f.path)).toEqual(['C:\\On', 'E:\\On']);
    expect(seen.join('\n')).not.toContain('Off');
  });
});

// WP10 10d: a folder on a share registered WITH user and password is
// reached as that user — no grant, and it does not block the switch. A share
// without password, or none at all, still blocks.
describe('hardeningStatus — registered network shares', () => {
  it('marks folders on a share with credentials as network-share', async () => {
    const asked: string[] = [];
    const status = await hardeningStatus({
      getJson: async (p) => {
        if (p === '/health') return { serviceAccount: 'localsystem' };
        if (p === '/api/jobs') {
          return {
            data: [
              { source: { path: 'D:\\praxis' }, destination: { path: '\\\\NAS\\backup\\p' } },
              { source: { path: '\\\\nas\\nopw\\x' }, destination: { path: '\\\\other\\s' } },
            ],
          };
        }
        if (p === '/api/network-shares') {
          return {
            data: [
              { id: '1', uncRoot: '\\\\nas\\backup', username: 'u', hasPassword: true },
              { id: '2', uncRoot: '\\\\nas\\nopw', username: 'u', hasPassword: false },
            ],
          };
        }
        return { data: [] };
      },
      collectFolders: collect,
      hasServiceAce: async (f) => {
        asked.push(f);
        return true;
      },
      shareKeyOf: uncShareKey,
    });
    expect(status.folders).toEqual([
      { path: 'D:\\praxis', state: 'granted' },
      { path: '\\\\NAS\\backup\\p', state: 'network-share' },
      { path: '\\\\nas\\nopw\\x', state: 'network' },
      { path: '\\\\other\\s', state: 'network' },
    ]);
    expect(asked).toEqual(['D:\\praxis']);
  });
});

// Review A4 / D3+: a password protected under LocalSystem cannot be read by
// the virtual account after the switch. Named, but it does not block the
// switch (a password is quickly re-entered; blocking would keep LocalSystem).
describe('hardeningStatus — share passwords of another account (review A4)', () => {
  it('marks folders on a share whose password the service account cannot read', async () => {
    const status = await hardeningStatus({
      getJson: async (p) => {
        if (p === '/health') return { serviceAccount: 'localsystem' };
        if (p === '/api/jobs') {
          return {
            data: [
              { source: { path: 'D:\\praxis' }, destination: { path: '\\\\nas\\a\\p' } },
              { source: { path: 'D:\\praxis' }, destination: { path: '\\\\nas\\b\\p' } },
            ],
          };
        }
        if (p === '/api/network-shares') {
          return {
            data: [
              { uncRoot: '\\\\nas\\a', username: 'u', hasPassword: true, passwordForService: true },
              {
                uncRoot: '\\\\nas\\b',
                username: 'u',
                hasPassword: true,
                passwordForService: false,
              },
            ],
          };
        }
        return { data: [] };
      },
      collectFolders: collect,
      hasServiceAce: async () => true,
      shareKeyOf: uncShareKey,
    });
    expect(status.folders).toEqual([
      { path: 'D:\\praxis', state: 'granted' },
      { path: '\\\\nas\\a\\p', state: 'network-share' },
      { path: '\\\\nas\\b\\p', state: 'network-share-password' },
    ]);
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
