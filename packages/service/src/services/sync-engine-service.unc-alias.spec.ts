// ---------------------------------------------------------------------------
// One share under two server names at run time (review A5)
// ---------------------------------------------------------------------------
// `\\nas\s` and `\\192.168.1.5\s` are one share; the lexical overlap guard
// saw two and a mirror from one into the other deleted its own source. The
// run compares the resolved identity; a name that does not resolve refuses a
// run that can delete (fail closed) and lets a backup through.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { JobType, RunStatus, STEP_PATH_FIELDS, TriggerType } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';
import {
  uncAliasRefusal,
  workflowUncAliasRefusal,
  workflowUncPairs,
  WORKFLOW_TARGET_KEY,
  UNC_IDENTITY_UNRESOLVED_CODE,
} from './sync-engine-service.js';

const resolver =
  (table: Record<string, readonly string[] | undefined>) =>
  async (uncRoot: string): Promise<readonly string[] | undefined> =>
    table[uncRoot.slice(2).split('\\')[0]?.toLowerCase() ?? ''];
const NAS = { nas: ['192.168.1.5'], '192.168.1.5': ['192.168.1.5'] };

/** `net use M: \\\\nas\\data`, `net use N: \\\\192.168.1.5\\data`, C: local, X: silent. */
const drives = async (driveRoot: string): Promise<string | null | undefined> => {
  if (driveRoot === 'M:\\') return '\\\\nas\\data\\';
  if (driveRoot === 'N:\\') return '\\\\192.168.1.5\\data';
  return driveRoot === 'X:\\' ? undefined : null;
};

// Review 2026-12-22: the check looked at UNC spellings only. A mirror from
// `M:\praxis\docs` (M: = `\\nas\data`) into `\\192.168.1.5\data\praxis`
// passed both guards and deleted its own source as orphans.
describe('uncAliasRefusal with mapped drives', () => {
  const MIRROR = { type: JobType.SyncOne, deleteOrphans: true };
  const NAMES = resolver({ ...NAS, other: ['10.0.0.9'] });

  it.each([
    ['drive into UNC', 'M:\\praxis\\docs', '\\\\192.168.1.5\\data\\praxis'],
    ['UNC into drive', '\\\\192.168.1.5\\data\\praxis', 'm:/praxis/copy'],
    ['two drives, two names', 'M:\\docs', 'N:\\'],
    ['the same folder', 'M:\\docs\\', 'N:\\docs'],
  ])('refuses %s', async (_n, source, dest) => {
    await expect(uncAliasRefusal(MIRROR, source, dest, NAMES, drives)).resolves.toMatchObject({
      code: 'nested-sync-roots',
    });
  });

  it.each([
    ['a local source', 'C:\\docs', '\\\\192.168.1.5\\data'],
    ['a local source and a silent drive', 'C:\\docs', 'X:\\data'],
    ['disjoint folders', 'M:\\a', 'N:\\b'],
    ['another server', 'M:\\a', '\\\\other\\data'],
    ['one drive letter (the lexical guard decides)', 'M:\\a', 'M:\\a\\b'],
  ])('lets %s through', async (_n, source, dest) => {
    await expect(uncAliasRefusal(MIRROR, source, dest, NAMES, drives)).resolves.toBeUndefined();
  });

  it('a drive that does not say what it maps to refuses only a run that can delete', async () => {
    const dest = '\\\\nas\\data';
    await expect(uncAliasRefusal(MIRROR, 'X:\\a', dest, NAMES, drives)).resolves.toMatchObject({
      code: UNC_IDENTITY_UNRESOLVED_CODE,
    });
    await expect(
      uncAliasRefusal({ type: JobType.Backup, deleteOrphans: false }, 'X:\\a', dest, NAMES, drives),
    ).resolves.toBeUndefined();
  });
});

describe('uncAliasRefusal (review A5)', () => {
  it('refuses a mirror whose destination is its source under another name', async () => {
    const refusal = await uncAliasRefusal(
      { type: JobType.SyncOne, deleteOrphans: true },
      '\\\\nas\\s\\docs',
      '\\\\192.168.1.5\\s',
      resolver(NAS),
    );
    expect(refusal).toMatchObject({ code: 'nested-sync-roots' });
    expect(refusal?.message).toMatch(/source folder lies inside the destination/);
  });

  it('refuses an overlap for a backup too (it would copy into itself)', async () => {
    await expect(
      uncAliasRefusal(
        { type: JobType.Backup, deleteOrphans: false },
        '\\\\nas\\s',
        '\\\\192.168.1.5\\s\\bak',
        resolver(NAS),
      ),
    ).resolves.toMatchObject({ code: 'nested-sync-roots' });
  });

  it('fails closed when a name does not resolve and the run can delete', async () => {
    for (const job of [
      { type: JobType.SyncOne, deleteOrphans: true },
      { type: JobType.SyncTwo, deleteOrphans: false },
    ]) {
      await expect(
        uncAliasRefusal(job, '\\\\nas\\s', '\\\\gone\\s', resolver(NAS)),
      ).resolves.toMatchObject({ code: UNC_IDENTITY_UNRESOLVED_CODE });
    }
  });

  it('lets a run that never deletes through when a name does not resolve', async () => {
    for (const job of [
      { type: JobType.Backup, deleteOrphans: false },
      { type: JobType.SyncOne, deleteOrphans: false },
    ]) {
      await expect(
        uncAliasRefusal(job, '\\\\nas\\s', '\\\\gone\\s', resolver(NAS)),
      ).resolves.toBeUndefined();
    }
  });

  it('is undefined for disjoint roots', async () => {
    await expect(
      uncAliasRefusal(
        { type: JobType.SyncOne, deleteOrphans: true },
        '\\\\nas\\s\\a',
        '\\\\192.168.1.5\\s\\b',
        resolver(NAS),
      ),
    ).resolves.toBeUndefined();
  });
});

// Review round 2, A5-rest: a Sicherung got no alias check at all — a backup
// or copy from `\\nas\s\docs` into `\\192.168.1.5\s\docs\bak` wrote into its
// own source, and a move between the two names could lose track of files.
describe('workflowUncAliasRefusal (review round 2, A5-rest)', () => {
  const step = (id: string, type: string, config: Record<string, unknown>) => ({
    id,
    type,
    config,
  });

  it('refuses a target that is a source under another server name', async () => {
    await expect(
      workflowUncAliasRefusal(
        {
          steps: [
            step('s', 'source', { path: '\\\\nas\\s\\docs' }),
            step('b', 'backup', { destDir: '\\\\192.168.1.5\\s\\docs\\bak' }),
          ],
        },
        resolver(NAS),
      ),
    ).resolves.toMatchObject({ code: 'nested-sync-roots' });
    await expect(
      workflowUncAliasRefusal(
        {
          steps: [
            step('s', 'source', { path: '\\\\nas\\s' }),
            step('d', 'destination', { path: '\\\\192.168.1.5\\s' }),
          ],
        },
        resolver(NAS),
      ),
    ).resolves.toMatchObject({ code: 'nested-sync-roots' });
  });

  it('fails closed on an unresolved name only when the Sicherung can delete', async () => {
    const steps = [
      step('s', 'source', { path: '\\\\nas\\s' }),
      step('c', 'copy', { destPath: '\\\\gone\\s\\x' }),
    ];
    await expect(workflowUncAliasRefusal({ steps }, resolver(NAS))).resolves.toBeUndefined();
    await expect(
      workflowUncAliasRefusal(
        { steps: [...steps, step('m', 'move', { destPath: '\\\\gone\\s\\y' })] },
        resolver(NAS),
      ),
    ).resolves.toMatchObject({ code: UNC_IDENTITY_UNRESOLVED_CODE });
  });

  it('sees a mapped drive on either side (review 2026-12-22)', async () => {
    const run = (source: string, type: string, destPath: string) =>
      workflowUncAliasRefusal(
        { steps: [step('s', 'source', { path: source }), step('t', type, { destPath })] },
        resolver(NAS),
        drives,
      );
    await expect(run('M:\\docs', 'move', '\\\\192.168.1.5\\data\\docs')).resolves.toMatchObject({
      code: 'nested-sync-roots',
    });
    await expect(run('M:\\docs', 'copy', 'N:\\docs\\bak')).resolves.toMatchObject({
      code: 'nested-sync-roots',
    });
    await expect(run('C:\\docs', 'move', 'N:\\docs')).resolves.toBeUndefined();
    // Beside its source, as with one drive letter: harmless, keeps working.
    await expect(run('M:\\docs', 'copy', 'N:\\')).resolves.toBeUndefined();
  });

  it('a workflow run asks the app what a drive maps to', async () => {
    const app = await createTestServer();
    try {
      app.networkShareServerAddresses = async () => ['192.168.1.5'];
      app.networkDriveTarget = drives;
      app.syncEngine.useRootProber(async () => ({ unreachable: [], isReachable: () => true }));
      const wf = app.repos.workflows.create({
        name: 'Laufwerk-Verschieben',
        description: '',
        steps: [
          { ...step('s', 'source', { path: 'M:\\docs' }), retryCount: 0, retryDelayMs: 0 },
          { ...step('m', 'move', { destPath: 'N:\\docs' }), retryCount: 0, retryDelayMs: 0 },
        ] as Parameters<typeof app.repos.workflows.create>[0]['steps'],
        edges: [{ id: 'e', from: 's', to: 'm', condition: 'always' }],
        triggers: [{ type: TriggerType.Manual }],
        enabled: true,
      });
      const finished = new Promise<{ status: string }>((resolve) => {
        app.syncEngine.once('workflow:finished', (e: { status: string }) => resolve(e));
      });
      const runId = await app.syncEngine.runWorkflow(wf.id);
      expect((await finished).status).toBe(RunStatus.Error);
      expect(app.repos.runs.findById(runId)?.errorCode).toBe('nested-sync-roots');
    } finally {
      await app.close();
    }
  });

  it('resolves nothing for local folders or different share names', async () => {
    const asked: string[] = [];
    const counting = async (u: string): Promise<readonly string[] | undefined> => {
      asked.push(u);
      return ['1.2.3.4'];
    };
    await expect(
      workflowUncAliasRefusal(
        {
          steps: [
            step('s', 'source', { path: '/home/a/docs' }),
            step('s2', 'source', { path: '\\\\nas\\a' }),
            step('b', 'backup', { destDir: '\\\\192.168.1.5\\b' }),
          ],
        },
        counting,
      ),
    ).resolves.toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('a workflow run is refused before any step runs', async () => {
    const app = await createTestServer();
    try {
      app.networkShareServerAddresses = async (u: string) => {
        const found = await resolver(NAS)(u);
        return found === undefined ? undefined : [...found];
      };
      app.syncEngine.useRootProber(async () => ({ unreachable: [], isReachable: () => true }));
      // Stored directly: the schema refuses UNC on Linux.
      const wf = app.repos.workflows.create({
        name: 'NAS-Sicherung',
        description: '',
        steps: [
          {
            id: 's',
            type: 'source',
            config: { path: '\\\\nas\\s\\docs' },
            retryCount: 0,
            retryDelayMs: 0,
          },
          {
            id: 'b',
            type: 'backup',
            config: { destDir: '\\\\192.168.1.5\\s\\docs\\bak', nameTemplate: 'x', packed: false },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [{ id: 'e', from: 's', to: 'b', condition: 'always' }],
        triggers: [{ type: TriggerType.Manual }],
        enabled: true,
      });
      const finished = new Promise<{ status: string }>((resolve) => {
        app.syncEngine.once('workflow:finished', (e: { status: string }) => resolve(e));
      });
      const runId = await app.syncEngine.runWorkflow(wf.id);
      expect((await finished).status).toBe(RunStatus.Error);
      expect(app.repos.runs.findById(runId)?.errorCode).toBe('nested-sync-roots');
    } finally {
      await app.close();
    }
  });

  // Round 3, T8: a source step stored with the legacy `localPath` key (pre
  // v0.2, still parsed and still READ by the executor) was invisible to the
  // alias check — a move onto its own source under another server name ran:
  // every file moved onto itself, i.e. deleted.
  it('sees a source stored under the legacy localPath key (T8)', async () => {
    await expect(
      workflowUncAliasRefusal(
        {
          steps: [
            step('s', 'source', { localPath: '\\\\nas\\s\\docs' }),
            step('m', 'move', { destPath: '\\\\192.168.1.5\\s\\docs' }),
          ],
        },
        resolver(NAS),
      ),
    ).resolves.toMatchObject({ code: 'nested-sync-roots' });
  });

  it('reads every source key the executor reads, and only target keys of the schema (drift)', () => {
    // Every key the shared collector lists for a source step is honoured.
    for (const key of STEP_PATH_FIELDS.source) {
      expect(
        workflowUncPairs([
          step('s', 'source', { [key]: '\\\\nas\\s' }),
          step('d', 'destination', { path: '\\\\nas2\\s' }),
        ]),
        key,
      ).toEqual([['\\\\nas\\s', '\\\\nas2\\s']]);
    }
    // `path` wins over `localPath`, as in the executor (`path ?? localPath`).
    expect(
      workflowUncPairs([
        step('s', 'source', { path: '\\\\a\\s', localPath: '\\\\b\\s' }),
        step('d', 'destination', { path: '\\\\c\\s' }),
      ]),
    ).toEqual([['\\\\a\\s', '\\\\c\\s']]);
    // Every target key is a path field of its step type.
    for (const [type, key] of Object.entries(WORKFLOW_TARGET_KEY)) {
      expect(STEP_PATH_FIELDS[type as keyof typeof STEP_PATH_FIELDS], type).toContain(key);
    }
  });

  it('a move onto its legacy localPath source under another name is refused (T8)', async () => {
    const app = await createTestServer();
    try {
      app.networkShareServerAddresses = async (u: string) => {
        const found = await resolver(NAS)(u);
        return found === undefined ? undefined : [...found];
      };
      app.syncEngine.useRootProber(async () => ({ unreachable: [], isReachable: () => true }));
      const wf = app.repos.workflows.create({
        name: 'Alt-Verschieben',
        description: '',
        steps: [
          {
            id: 's',
            type: 'source',
            config: { localPath: '\\\\nas\\s\\docs' },
            retryCount: 0,
            retryDelayMs: 0,
          },
          {
            id: 'm',
            type: 'move',
            config: { destPath: '\\\\192.168.1.5\\s\\docs' },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [{ id: 'e', from: 's', to: 'm', condition: 'always' }],
        triggers: [{ type: TriggerType.Manual }],
        enabled: true,
      });
      const finished = new Promise<{ status: string }>((resolve) => {
        app.syncEngine.once('workflow:finished', (e: { status: string }) => resolve(e));
      });
      const runId = await app.syncEngine.runWorkflow(wf.id);
      expect((await finished).status).toBe(RunStatus.Error);
      expect(app.repos.runs.findById(runId)?.errorCode).toBe('nested-sync-roots');
    } finally {
      await app.close();
    }
  });
});
