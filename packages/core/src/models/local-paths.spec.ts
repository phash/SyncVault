// ---------------------------------------------------------------------------
// SyncVault — Local path collection spec
// ---------------------------------------------------------------------------
// These helpers answer one question: which local filesystem paths does this
// job / workflow reference? The allowed-roots UI uses the answer to tell the
// user which jobs a root removal would break.
//
// The load-bearing property is exhaustiveness. A step type whose path field
// is missing from the table produces a removal warning that says "no jobs use
// this folder" when one does — the user removes the root and the job starts
// failing. `STEP_PATH_FIELDS` is therefore an exhaustive `Record` over
// `WorkflowStepType` (compile-time guard) and the drift test below pins it
// against the Zod union (runtime guard).
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { JobType, TriggerType, ConflictStrategy } from './types.js';
import type { Job, Location } from './types.js';
import type { Workflow, WorkflowStep, WorkflowStepType } from '../workflow/workflow-types.js';
import { VALID_WORKFLOW_STEP_TYPES } from './workflow-schemas.js';
import {
  collectWorkflowLocalPaths,
  collectJobLocalPaths,
  STEP_PATH_FIELDS,
} from './local-paths.js';

// ── Fixtures ───────────────────────────────────────────────────────────────

function step(type: WorkflowStepType, config: Record<string, unknown> = {}): WorkflowStep {
  return { id: `${type}-1`, type, config, retryCount: 0, retryDelayMs: 5000 };
}

function workflow(steps: WorkflowStep[]): Workflow {
  return {
    id: 'wf-1',
    name: 'Test workflow',
    description: '',
    steps,
    edges: [],
    triggers: [{ type: TriggerType.Manual }],
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
  };
}

function job(source: Location, destination: Location): Job {
  return {
    id: 'job-1',
    name: 'Test job',
    description: '',
    type: JobType.Backup,
    source,
    destination,
    triggers: [{ type: TriggerType.Manual }],
    filters: {},
    options: { conflictStrategy: ConflictStrategy.SourceWins, deleteOrphans: false },
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
  };
}

// ── collectWorkflowLocalPaths ──────────────────────────────────────────────

describe('collectWorkflowLocalPaths', () => {
  it('collects the source step path', () => {
    const wf = workflow([step('source', { path: 'E:\\Data' })]);
    expect(collectWorkflowLocalPaths(wf)).toEqual(['E:\\Data']);
  });

  it('collects the legacy localPath alias on a source step', () => {
    const wf = workflow([step('source', { localPath: 'E:\\Legacy' })]);
    expect(collectWorkflowLocalPaths(wf)).toEqual(['E:\\Legacy']);
  });

  it('collects destDir from a backup step', () => {
    const wf = workflow([step('backup', { destDir: 'E:\\T2medBackup' })]);
    expect(collectWorkflowLocalPaths(wf)).toEqual(['E:\\T2medBackup']);
  });

  it('collects paths from every path-bearing step type in one workflow', () => {
    const wf = workflow([
      step('source', { path: '/a' }),
      step('destination', { path: '/b' }),
      step('copy', { destPath: '/c' }),
      step('move', { destPath: '/d' }),
      step('pack', { destDir: '/e' }),
      step('backup', { destDir: '/f' }),
      step('retention', { destDir: '/g' }),
    ]);
    expect(collectWorkflowLocalPaths(wf).sort()).toEqual([
      '/a',
      '/b',
      '/c',
      '/d',
      '/e',
      '/f',
      '/g',
    ]);
  });

  it('ignores step types that carry no path', () => {
    const wf = workflow([
      step('delete'),
      step('delete-condition', { olderThanDays: 30 }),
      step('wait', { waitMinutes: 5 }),
      step('filter', { include: '*.pdf' }),
    ]);
    expect(collectWorkflowLocalPaths(wf)).toEqual([]);
  });

  it('ignores empty and non-string path values', () => {
    const wf = workflow([
      step('source', { path: '' }),
      step('destination', { path: undefined }),
      step('pack', { destDir: 42 }),
    ]);
    expect(collectWorkflowLocalPaths(wf)).toEqual([]);
  });

  it('returns each distinct path once', () => {
    const wf = workflow([
      step('source', { path: 'E:\\Data' }),
      step('backup', { destDir: 'E:\\Data' }),
    ]);
    expect(collectWorkflowLocalPaths(wf)).toEqual(['E:\\Data']);
  });

  // The guard that matters. A new step type with a path field must be added to
  // STEP_PATH_FIELDS or the removal warning silently under-reports.
  it('has a STEP_PATH_FIELDS entry for every step type the schema accepts', () => {
    expect(Object.keys(STEP_PATH_FIELDS).sort()).toEqual([...VALID_WORKFLOW_STEP_TYPES].sort());
  });
});

// ── collectJobLocalPaths ───────────────────────────────────────────────────

describe('collectJobLocalPaths', () => {
  it('collects both ends of a local-to-local job', () => {
    const j = job({ type: 'local', path: 'C:\\Docs' }, { type: 'local', path: 'E:\\Backup' });
    expect(collectJobLocalPaths(j).sort()).toEqual(['C:\\Docs', 'E:\\Backup']);
  });

  // An FTP/SFTP path is a path on the remote host. It is not subject to the
  // local filesystem allowlist, so removing a local root can never break it —
  // reporting it would send the user hunting for a problem that isn't there.
  it('ignores the remote end of a local-to-ftp job', () => {
    const j = job(
      { type: 'local', path: 'C:\\Docs' },
      {
        type: 'ftp',
        host: 'example.com',
        port: 21,
        username: 'u',
        password: 'p',
        path: '/remote/backup',
        secure: true,
      },
    );
    expect(collectJobLocalPaths(j)).toEqual(['C:\\Docs']);
  });

  it('ignores an sftp source', () => {
    const j = job(
      { type: 'sftp', host: 'example.com', port: 22, username: 'u', path: '/remote/src' },
      { type: 'local', path: 'E:\\Backup' },
    );
    expect(collectJobLocalPaths(j)).toEqual(['E:\\Backup']);
  });

  it('returns each distinct path once when both ends are the same folder', () => {
    const j = job({ type: 'local', path: 'C:\\Docs' }, { type: 'local', path: 'C:\\Docs' });
    expect(collectJobLocalPaths(j)).toEqual(['C:\\Docs']);
  });
});
