// ---------------------------------------------------------------------------
// One share under two server names at run time (review A5)
// ---------------------------------------------------------------------------
// `\\nas\s` and `\\192.168.1.5\s` are one share; the lexical overlap guard
// saw two and a mirror from one into the other deleted its own source. The
// run compares the resolved identity; a name that does not resolve refuses a
// run that can delete (fail closed) and lets a backup through.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { JobType } from '@syncvault/core';
import { uncAliasRefusal, UNC_IDENTITY_UNRESOLVED_CODE } from './sync-engine-service.js';

const resolver =
  (table: Record<string, readonly string[] | undefined>) =>
  async (uncRoot: string): Promise<readonly string[] | undefined> =>
    table[uncRoot.slice(2).split('\\')[0]?.toLowerCase() ?? ''];
const NAS = { nas: ['192.168.1.5'], '192.168.1.5': ['192.168.1.5'] };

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
