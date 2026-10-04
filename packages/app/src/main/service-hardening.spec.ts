// ---------------------------------------------------------------------------
// SyncVault — "Dienst härten" status (owner decision 2026-10-03)
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { hardeningStatus } from './service-hardening.js';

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
