// ---------------------------------------------------------------------------
// SyncVault — which right the service account needs on a folder (field
// feedback 2026-12 #8: a backup SOURCE got Modify where Read & execute does)
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { folderRights, rightFor, rightReason, grantsFolderRight } from './folder-rights.js';
import { serviceSid } from './windows-acl.js';

const local = (p: string): { type: 'local'; path: string } => ({ type: 'local', path: p });

describe('folderRights', () => {
  it('a backup source is only read; its destination is written', () => {
    const rights = folderRights({
      jobs: [{ type: 'backup', source: local('E:\\T2medBackup'), destination: local('M:\\NAS') }],
      workflows: [],
    });
    expect(rightFor('E:\\T2medBackup', rights)).toBe('read');
    expect(rightFor('M:\\NAS', rights)).toBe('modify');
  });

  it('a one-way sync source is only read (deleteOrphans deletes in the destination)', () => {
    const rights = folderRights({
      jobs: [{ type: 'sync-one', source: local('D:\\Daten'), destination: local('M:\\Spiegel') }],
      workflows: [],
    });
    expect(rightFor('D:\\Daten', rights)).toBe('read');
    expect(rightFor('M:\\Spiegel', rights)).toBe('modify');
  });

  it('a two-way sync writes BOTH sides', () => {
    const rights = folderRights({
      jobs: [{ type: 'sync-two', source: local('C:\\A'), destination: local('D:\\B') }],
      workflows: [],
    });
    expect(rightFor('C:\\A', rights)).toBe('modify');
    expect(rightFor('D:\\B', rights)).toBe('modify');
  });

  it('an unknown job type writes its source too — unsure means Modify', () => {
    const rights = folderRights({
      jobs: [{ type: 'from-the-future', source: local('C:\\A'), destination: local('D:\\B') }],
      workflows: [],
    });
    expect(rightFor('C:\\A', rights)).toBe('modify');
  });

  it('a workflow source step is only read; copy / backup / retention targets are written', () => {
    const rights = folderRights({
      jobs: [],
      workflows: [
        {
          steps: [
            { type: 'source', config: { path: 'C:\\Praxis' } },
            { type: 'backup', config: { destDir: 'E:\\Sicherung', nameTemplate: 'x' } },
            { type: 'retention', config: { destDir: 'E:\\Sicherung', keepCount: 3 } },
            { type: 'copy', config: { destPath: 'F:\\Kopie' } },
            { type: 'destination', config: { path: 'G:\\Ziel' } },
          ],
        },
      ],
    });
    expect(rightFor('C:\\Praxis', rights)).toBe('read');
    expect(rightFor('E:\\Sicherung', rights)).toBe('modify');
    expect(rightFor('F:\\Kopie', rights)).toBe('modify');
    expect(rightFor('G:\\Ziel', rights)).toBe('modify');
  });

  it("a workflow that moves or deletes writes its sources' folders", () => {
    for (const type of ['move', 'delete', 'delete-condition']) {
      const rights = folderRights({
        jobs: [],
        // The stored form: steps_json is the bare array.
        workflows: [
          [
            { type: 'source', config: { localPath: 'C:\\Eingang' } },
            { type, config: {} },
          ],
        ],
      });
      expect(rightFor('C:\\Eingang', rights), type).toBe('modify');
    }
  });

  it('a folder read by one job and written by another needs Modify', () => {
    const rights = folderRights({
      jobs: [
        { type: 'backup', source: local('D:\\Shared'), destination: local('M:\\A') },
        { type: 'sync-one', source: local('C:\\Other'), destination: local('d:\\shared\\') },
      ],
      workflows: [],
    });
    expect(rightFor('D:\\Shared', rights)).toBe('modify');
  });

  it('matches spellings case-insensitively and without a trailing separator', () => {
    const rights = folderRights({
      jobs: [{ type: 'backup', source: local('E:\\T2medBackup\\'), destination: local('M:\\') }],
      workflows: [],
    });
    expect(rightFor('e:\\t2medbackup', rights)).toBe('read');
  });

  it('a folder no job or workflow names gets Modify (today’s grant)', () => {
    const rights = folderRights({ jobs: [], workflows: [] });
    expect(rightFor('C:\\Somewhere', rights)).toBe('modify');
  });

  // Review B2 (pre-0.12.0): a grant on a folder is inherited below it. A
  // parent that is only read, above a destination, needs Modify too — RX on
  // the parent would be the right the child inherits.
  it('a folder above a folder that is written needs Modify (children inherit)', () => {
    const rights = folderRights({
      jobs: [
        { type: 'backup', source: local('D:\\Daten'), destination: local('D:\\Daten\\Kopie') },
        { type: 'backup', source: local('E:\\Quelle'), destination: local('M:\\NAS') },
      ],
      workflows: [],
    });
    expect(rightFor('D:\\Daten', rights)).toBe('modify');
    expect(rightFor('d:\\daten\\', rights)).toBe('modify');
    expect(rightFor('D:\\Daten\\Kopie', rights)).toBe('modify');
    // A sibling whose name only starts the same stays read.
    expect(rightFor('E:\\Quelle', rights)).toBe('read');
    expect(rightFor('M:\\', rights)).toBe('modify');
  });

  it('a folder below a read-only folder keeps its own right', () => {
    const rights = folderRights({
      jobs: [
        { type: 'backup', source: local('D:\\Daten'), destination: local('M:\\NAS') },
        { type: 'backup', source: local('D:\\DatenAlt'), destination: local('M:\\NAS2') },
      ],
      workflows: [],
    });
    expect(rightFor('D:\\Daten', rights)).toBe('read');
    expect(rightFor('D:\\DatenAlt', rights)).toBe('read');
  });

  it('says why a parent of a written folder gets Modify', () => {
    const rights = folderRights({
      jobs: [{ type: 'backup', source: local('D:\\Daten'), destination: local('D:\\Daten\\K') }],
      workflows: [],
    });
    expect(rightReason('D:\\Daten', rights)).toMatch(/below it/);
  });

  it('accepts stored rows: location and steps as JSON text', () => {
    const rights = folderRights({
      jobs: [
        {
          type: 'backup',
          source: JSON.stringify(local('E:\\Src')),
          destination: JSON.stringify(local('M:\\Dst')),
        },
      ],
      workflows: [JSON.stringify([{ type: 'source', config: { path: 'C:\\WfSrc' } }]), 'bad'],
    });
    expect(rightFor('E:\\Src', rights)).toBe('read');
    expect(rightFor('M:\\Dst', rights)).toBe('modify');
    expect(rightFor('C:\\WfSrc', rights)).toBe('read');
  });
});

describe('grantsFolderRight', () => {
  const sid = serviceSid();
  const rx = { sid, type: 'Allow', rights: 0x1200a9, inheritance: 3 };
  const m = { sid, type: 'Allow', rights: 0x1301bf, inheritance: 3 };

  it('read is satisfied by an inheritable RX or Modify grant', () => {
    expect(grantsFolderRight(rx, 'read')).toBe(true);
    expect(grantsFolderRight(m, 'read')).toBe(true);
  });

  it('modify is not satisfied by RX', () => {
    expect(grantsFolderRight(rx, 'modify')).toBe(false);
    expect(grantsFolderRight(m, 'modify')).toBe(true);
  });

  it('read needs the grant inherited by files and subfolders, and not inherit-only', () => {
    expect(grantsFolderRight({ ...rx, inheritance: 1 }, 'read')).toBe(false);
    expect(grantsFolderRight({ ...rx, inheritOnly: true }, 'read')).toBe(false);
    expect(grantsFolderRight({ ...rx, type: 'Deny' }, 'read')).toBe(false);
    expect(grantsFolderRight({ ...rx, rights: 0x1 }, 'read')).toBe(false);
  });
});
