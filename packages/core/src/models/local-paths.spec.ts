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
import {
  STEP_PATH_SCHEMA,
  VALID_WORKFLOW_STEP_TYPES,
  WorkflowStepSchema,
} from './workflow-schemas.js';
import { z } from 'zod';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  collectWorkflowLocalPaths,
  collectJobLocalPaths,
  STEP_PATH_FIELDS,
  sourceStepPath,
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

  // WP10 10b: a run connects the network shares of exactly these paths. A
  // path field missing here is a folder the run never connects — the step
  // then fails on a share that needs credentials. Enumerated from the schema
  // itself: every config key validated as a path must be listed, and every
  // key whose name says path/dir must be validated as one.
  it('lists every path-bearing config key of every step type in WorkflowStepSchema', () => {
    for (const member of WorkflowStepSchema.options) {
      const type = member.shape.type.value;
      let config: z.ZodType = member.shape.config;
      while (config instanceof z.ZodDefault) config = config.unwrap() as z.ZodType;
      expect(config).toBeInstanceOf(z.ZodObject);
      const shape = (config as z.ZodObject).shape as Record<string, z.ZodType>;
      const pathKeys = Object.keys(shape).filter((key) => shape[key] === STEP_PATH_SCHEMA);
      const namedLikePaths = Object.keys(shape).filter((key) => /path|dir/i.test(key));
      expect(namedLikePaths.sort(), type).toEqual([...pathKeys].sort());
      expect([...STEP_PATH_FIELDS[type]].sort(), type).toEqual([...pathKeys].sort());
    }
  });
});

// ── collectJobLocalPaths ───────────────────────────────────────────────────

describe('collectJobLocalPaths', () => {
  it('collects both ends of a local-to-local job', () => {
    const j = job({ type: 'local', path: 'C:\\Docs' }, { type: 'local', path: 'E:\\Backup' });
    expect(collectJobLocalPaths(j).sort()).toEqual(['C:\\Docs', 'E:\\Backup']);
  });

  // A stored FTP / SFTP location (removed adapters) is read as `unsupported`
  // and has no local path: removing a local root can never break it.
  it('ignores an unsupported (removed ftp / sftp) end', () => {
    const j = job({ type: 'local', path: 'C:\\Docs' }, { type: 'unsupported', adapter: 'ftp' });
    expect(collectJobLocalPaths(j)).toEqual(['C:\\Docs']);
    const k = job({ type: 'unsupported', adapter: 'sftp' }, { type: 'local', path: 'E:\\Backup' });
    expect(collectJobLocalPaths(k)).toEqual(['E:\\Backup']);
  });

  it('returns each distinct path once when both ends are the same folder', () => {
    const j = job({ type: 'local', path: 'C:\\Docs' }, { type: 'local', path: 'C:\\Docs' });
    expect(collectJobLocalPaths(j)).toEqual(['C:\\Docs']);
  });
});

// Round 3, T8: the alias check (service) and the executor must read a source
// step's folder from the same keys. One helper; the executor reads no source
// key by hand.
describe('sourceStepPath (T8)', () => {
  it('reads path, then the legacy localPath, like the executor always did', () => {
    expect(sourceStepPath({ path: 'C:\\a' })).toBe('C:\\a');
    expect(sourceStepPath({ localPath: 'C:\\b' })).toBe('C:\\b');
    expect(sourceStepPath({ path: 'C:\\a', localPath: 'C:\\b' })).toBe('C:\\a');
    expect(sourceStepPath({})).toBe('');
    expect(sourceStepPath({ path: null, localPath: 'C:\\b' })).toBe('C:\\b');
    expect(sourceStepPath({ path: { x: 1 } })).toBe('');
  });

  it('honours every key STEP_PATH_FIELDS lists for a source', () => {
    for (const key of STEP_PATH_FIELDS.source) {
      expect(sourceStepPath({ [key]: 'C:\\x' }), key).toBe('C:\\x');
    }
  });

  it('the workflow executor reads a source folder only through it (drift)', () => {
    const src = readFileSync(
      fileURLToPath(new URL('../workflow/workflow-executor.ts', import.meta.url)),
      'utf8',
    );
    expect(src).not.toMatch(/config\['localPath'\]|cfg\['localPath'\]/);
    expect(src).toMatch(/sourceStepPath\(/);
  });
});
