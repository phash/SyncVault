// ---------------------------------------------------------------------------
// SyncVault — service-account folder grants by the folder's owner (SEC-6)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { folderRights, rightFor } from '@syncvault/service/client';
import {
  findUnreachableJobFolders,
  grantAsOwner,
  grantRights,
  grantRightOf,
  elevatedGrantCalls,
  type RightOf,
} from './service-folder-access.js';

/** The production role table (`@syncvault/service`), as service-pairing-deps wires it. */
const rightOf: RightOf = (sources) => {
  const rights = folderRights(sources);
  return (folder) => rightFor(folder, rights);
};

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

describe('findUnreachableJobFolders', () => {
  it('lists the job folders the service cannot reach — and grants nothing', async () => {
    const left = await findUnreachableJobFolders({
      getJson: async (p) =>
        p === '/api/jobs'
          ? { data: [{ source: { path: 'C:\\Users\\m\\Docs' }, destination: { path: 'E:\\B' } }] }
          : { data: [] },
      checkAccess: async (f) => ({
        access: f === 'C:\\Users\\m\\Docs' ? 'no-access' : 'ok',
        readable: f !== 'C:\\Users\\m\\Docs',
      }),
      rightOf,
      collectFolders: ({ jobs }) =>
        jobs.flatMap((j) => {
          const job = JSON.parse(j) as { source: { path: string }; destination: { path: string } };
          return [job.source.path, job.destination.path];
        }),
    });
    expect(left).toEqual(['C:\\Users\\m\\Docs']);
  });
});

// Round 3, T2: switched-off entries are not offered for a grant. One switched
// on later is listed by the check the Jobs page asks for after switching on.
describe('findUnreachableJobFolders — switched-off entries (T2)', () => {
  it('lists the folders of switched-on entries only', async () => {
    const left = await findUnreachableJobFolders({
      getJson: async (p) =>
        p === '/api/jobs'
          ? {
              data: [
                { enabled: false, source: { path: 'C:\\Off' }, destination: { path: 'E:\\Off' } },
                { source: { path: 'C:\\On' }, destination: { path: 'E:\\On' } },
              ],
            }
          : p === '/api/workflows'
            ? {
                data: [
                  { enabled: false, steps: [{ type: 'source', config: { path: 'F:\\Off' } }] },
                ],
              }
            : { data: [] },
      checkAccess: async () => ({ access: 'no-access', readable: false }),
      rightOf,
      collectFolders: ({ jobs, workflows }) =>
        [...jobs, ...workflows].flatMap((j) => {
          const e = JSON.parse(j) as {
            source?: { path: string };
            destination?: { path: string };
            steps?: Array<{ config: { path: string } }>;
          };
          return [
            ...(e.source ? [e.source.path] : []),
            ...(e.destination ? [e.destination.path] : []),
            ...(e.steps ?? []).map((st) => st.config.path),
          ];
        }),
    });
    expect(left).toEqual(['C:\\On', 'E:\\On']);
  });
});

// F11: two jobs on the same folder (any letter case) listed it twice —
// duplicate React keys, and two checkboxes for one grant.
describe('findUnreachableJobFolders — one entry per folder (F11)', () => {
  it('dedupes case-insensitively and asks the service once per folder', async () => {
    const checkAccess = vi.fn(async () => ({ access: 'no-access', readable: false }));
    const left = await findUnreachableJobFolders({
      getJson: async () => ({ data: [] }),
      checkAccess,
      rightOf,
      collectFolders: () => ['D:\\Fotos', 'd:\\fotos', 'D:\\Fotos', 'E:\\B'],
    });
    expect(left).toEqual(['D:\\Fotos', 'E:\\B']);
    expect(checkAccess).toHaveBeenCalledTimes(2);
  });
});

// Review 2026-11-12 #26: a long scan must stop as soon as the token is
// withheld (service restarted, listener no longer verified).
describe('findUnreachableJobFolders — stops when told to', () => {
  it('asks no further folder once shouldContinue turns false', async () => {
    let go = true;
    const checkAccess = vi.fn(async () => {
      go = false;
      return { access: 'no-access', readable: false };
    });
    const left = await findUnreachableJobFolders({
      getJson: async () => ({ data: [] }),
      checkAccess,
      rightOf,
      collectFolders: () => ['D:\\A', 'D:\\B', 'D:\\C'],
      shouldContinue: () => go,
    });
    expect(checkAccess).toHaveBeenCalledTimes(1);
    expect(left).toEqual(['D:\\A']);
  });
});

// Review 2026-11-12 #149: a read-only source (the service may read, not
// write) was listed as "not reachable" with a grant the job does not need.
describe('findUnreachableJobFolders — read-only sources (#149)', () => {
  const collect = ({
    jobs,
    workflows,
  }: {
    jobs: readonly string[];
    workflows: readonly string[];
  }) => {
    const out: string[] = [];
    const visit = (v: unknown, k?: string): void => {
      if (typeof v === 'string') {
        if (k === 'path' && /^[A-Z]:/i.test(v)) out.push(v);
      } else if (Array.isArray(v)) v.forEach((x) => visit(x));
      else if (v !== null && typeof v === 'object')
        for (const [kk, vv] of Object.entries(v)) visit(vv, kk);
    };
    for (const r of [...jobs, ...workflows]) visit(JSON.parse(r));
    return out;
  };
  const readOnlyOk = async () => ({ access: 'no-access', readable: true, writable: false });

  it('does not list a readable source of a one-way job, but its destination', async () => {
    const left = await findUnreachableJobFolders({
      getJson: async (p) =>
        p === '/api/jobs'
          ? {
              data: [
                { type: 'sync-one', source: { path: 'D:\\src' }, destination: { path: 'E:\\dst' } },
              ],
            }
          : { data: [] },
      checkAccess: readOnlyOk,
      rightOf,
      collectFolders: collect,
    });
    expect(left).toEqual(['E:\\dst']);
  });

  it('lists the source of a two-way job, which is written too', async () => {
    const left = await findUnreachableJobFolders({
      getJson: async (p) =>
        p === '/api/jobs'
          ? {
              data: [
                { type: 'sync-two', source: { path: 'D:\\src' }, destination: { path: 'E:\\dst' } },
              ],
            }
          : { data: [] },
      checkAccess: readOnlyOk,
      rightOf,
      collectFolders: collect,
    });
    expect(left).toEqual(['D:\\src', 'E:\\dst']);
  });

  // Review of fix run 4: move / delete / delete-condition act on the files
  // the source step collected — they unlink them IN the source folder.
  it.each(['move', 'delete', 'delete-condition'])(
    'lists a readable source of a workflow with a %s step, which needs write',
    async (type) => {
      const left = await findUnreachableJobFolders({
        getJson: async (p) =>
          p === '/api/workflows'
            ? {
                data: [
                  {
                    steps: [
                      { type: 'source', config: { path: 'D:\\inbox' } },
                      { type, config: {} },
                    ],
                  },
                ],
              }
            : { data: [] },
        checkAccess: readOnlyOk,
        rightOf,
        collectFolders: collect,
      });
      expect(left).toEqual(['D:\\inbox']);
    },
  );

  it('lists a source the service cannot even read', async () => {
    const left = await findUnreachableJobFolders({
      getJson: async (p) =>
        p === '/api/workflows'
          ? { data: [{ steps: [{ type: 'source', config: { path: 'D:\\src' } }] }] }
          : { data: [] },
      checkAccess: async () => ({ access: 'no-access', readable: false }),
      rightOf,
      collectFolders: collect,
    });
    expect(left).toEqual(['D:\\src']);
  });

  it('a folder that is a source here and a destination elsewhere needs write', async () => {
    const left = await findUnreachableJobFolders({
      getJson: async (p) =>
        p === '/api/jobs'
          ? {
              data: [
                { type: 'backup', source: { path: 'D:\\x' }, destination: { path: 'E:\\y' } },
                { type: 'backup', source: { path: 'F:\\z' }, destination: { path: 'd:\\X' } },
              ],
            }
          : { data: [] },
      checkAccess: readOnlyOk,
      rightOf,
      collectFolders: collect,
    });
    expect(left).toContain('D:\\x');
    expect(left).not.toContain('F:\\z');
  });
});

// Field feedback 2026-12 #8: the app's own grant follows the same role
// table as `service grant` — RX for a folder every job only reads.
describe('grantRights', () => {
  const jobs = {
    data: [
      { type: 'backup', source: { path: 'E:\\T2medBackup' }, destination: { path: 'M:\\NAS' } },
    ],
  };

  it('read for a backup source, modify for its destination and unknown folders', async () => {
    const right = await grantRights({
      getJson: async (p) => (p === '/api/jobs' ? jobs : { data: [] }),
      rightOf,
    });
    expect(right('E:\\T2medBackup')).toBe('read');
    expect(right('M:\\NAS')).toBe('modify');
    expect(right('F:\\Neu')).toBe('modify');
  });

  it('a switched-off writer does not raise a read-only folder to Modify (T2)', async () => {
    const right = await grantRights({
      getJson: async (p) =>
        p === '/api/jobs'
          ? {
              data: [
                ...jobs.data,
                {
                  enabled: false,
                  type: 'sync-two',
                  source: { path: 'E:\\T2medBackup' },
                  destination: { path: 'X:\\y' },
                },
              ],
            }
          : { data: [] },
      rightOf,
    });
    expect(right('E:\\T2medBackup')).toBe('read');
  });

  it('modify for every folder when the service does not answer', async () => {
    const right = await grantRights({
      getJson: async (p) => (p === '/api/jobs' ? jobs : null),
      rightOf,
    });
    expect(right('E:\\T2medBackup')).toBe('modify');
  });
});

// Review B1 (pre-0.12.0): a folder the role table does not know as written
// (photo destination, config backup) still needs Modify when the notice
// says so. Main grants the larger of role and need; the elevated CLI gets
// `--modify` for those folders, the role for the rest.
describe('grantRightOf / elevatedGrantCalls', () => {
  const role = (f: string): 'read' | 'modify' => (f.startsWith('E:') ? 'read' : 'modify');

  it('grants the larger of the role and the needed right', () => {
    const right = grantRightOf(
      [
        { path: 'E:\\Fotos', needsWrite: true },
        { path: 'E:\\Quelle', needsWrite: false },
        { path: 'M:\\NAS', needsWrite: false },
      ],
      role,
    );
    expect(right('E:\\Fotos')).toBe('modify');
    expect(right('e:\\fotos')).toBe('modify');
    expect(right('E:\\Quelle')).toBe('read');
    expect(right('M:\\NAS')).toBe('modify');
  });

  it('asks the elevated CLI with --modify only for folders that need write access', () => {
    const requests = [
      { path: 'E:\\Fotos', needsWrite: true },
      { path: 'E:\\Quelle', needsWrite: false },
    ];
    expect(elevatedGrantCalls(['E:\\Fotos', 'E:\\Quelle'], requests)).toEqual([
      ['service', 'grant', '--modify', 'E:\\Fotos'],
      ['service', 'grant', 'E:\\Quelle'],
    ]);
    expect(elevatedGrantCalls(['E:\\Quelle'], requests)).toEqual([
      ['service', 'grant', 'E:\\Quelle'],
    ]);
    expect(elevatedGrantCalls([], requests)).toEqual([]);
  });
});
