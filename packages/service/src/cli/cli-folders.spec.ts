// ---------------------------------------------------------------------------
// Round 3, T2: the folders `service reconfigure`, the migration and
// `service grant` assess and grant are those of SWITCHED-ON entries — an
// unconfirmed entry of a foreign database is imported switched off and must
// get no grant (nor raise another folder's right). The uninstall's revoke
// reads EVERY entry: a folder granted while its job was on keeps no ACE.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ConflictStrategy,
  JobType,
  TriggerType,
  createDatabase,
  JobRepository,
  WorkflowRepository,
} from '@syncvault/core';
import { readConfiguredFolders, readFolderRights } from './cli.js';
import { rightFor } from '../folder-rights.js';

let tmp: string;
let file: string;

function job(name: string, src: string, dst: string, enabled: boolean, type = JobType.Backup) {
  return {
    name,
    description: '',
    type,
    source: { type: 'local' as const, path: src },
    destination: { type: 'local' as const, path: dst },
    triggers: [{ type: TriggerType.Schedule, cron: '0 2 * * *' }],
    filters: {},
    options: { conflictStrategy: ConflictStrategy.NewerWins, deleteOrphans: false },
    enabled,
  };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'sv-cli-folders-'));
  file = join(tmp, 'syncvault.db');
  const db = createDatabase(file);
  try {
    const jobs = new JobRepository(db);
    jobs.create(job('An', 'C:\\On\\src', 'D:\\On\\dst', true, JobType.SyncOne));
    jobs.create(job('Aus', 'C:\\Off\\src', 'C:\\On\\src', false, JobType.SyncTwo));
    new WorkflowRepository(db).create({
      name: 'Aus-Sicherung',
      description: '',
      steps: [
        { id: 's', type: 'source', config: { path: 'E:\\Off' }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'd',
          type: 'destination',
          config: { path: 'F:\\Off' },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e', from: 's', to: 'd', condition: 'always' }],
      triggers: [],
      enabled: false,
    });
  } finally {
    db.close();
  }
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('readConfiguredFolders (T2)', () => {
  it('names the folders of switched-on entries only, by default', async () => {
    expect(await readConfiguredFolders(file)).toEqual(['C:\\On\\src', 'D:\\On\\dst']);
  });

  it("names every entry's folders for the uninstall's revoke", async () => {
    expect((await readConfiguredFolders(file, 'all')).sort()).toEqual(
      ['C:\\Off\\src', 'C:\\On\\src', 'C:\\On\\src', 'D:\\On\\dst', 'E:\\Off', 'F:\\Off'].sort(),
    );
  });
});

describe('readFolderRights (T2)', () => {
  it('a switched-off writer does not raise a read-only folder to Modify', async () => {
    const rights = await readFolderRights(file);
    expect(rightFor('C:\\On\\src', rights)).toBe('read');
  });
});
