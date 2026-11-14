// ---------------------------------------------------------------------------
// WorkflowExecutor — a staging file a copy could not remove is reported
// (fix-up of review 2026-11-12 run 3)
// ---------------------------------------------------------------------------
// A workflow copy that fails after staging removes its `.svtmp-<uuid>` temp.
// When that removal fails (a lock), the temp stays in the destination, and
// nothing told the service's start-up sweep to look there.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsp, { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { basename, join } from 'node:path';
import { WorkflowExecutor } from './workflow-executor.js';
import { isExecutorTempName } from '../sync-engine/temp-files.js';
import type { Workflow, WorkflowStep } from './workflow-types.js';

function step(
  id: string,
  type: WorkflowStep['type'],
  config: Record<string, unknown>,
): WorkflowStep {
  return { id, type, config, retryCount: 0, retryDelayMs: 0 };
}

let tempDir: string;
let src: string;
let dest: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(os.tmpdir(), 'syncvault-wf-templeft-'));
  src = join(tempDir, 'src');
  dest = join(tempDir, 'dest');
  await mkdir(src, { recursive: true });
  await mkdir(dest, { recursive: true });
  await writeFile(join(src, 'a.txt'), 'a');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tempDir, { recursive: true, force: true });
});

describe('temp:left-behind', () => {
  it('a copy step reports the staging file it could not remove', async () => {
    const isTemp = (p: unknown): boolean =>
      typeof p === 'string' && isExecutorTempName(basename(p));
    // The flush fails after staging, and the temp is locked.
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation((async (p: string, ...rest: unknown[]) => {
      if (isTemp(p)) throw Object.assign(new Error('EIO: flush failed'), { code: 'EIO' });
      return realOpen(p, ...(rest as [number]));
    }) as typeof fsp.open);
    const realRm = fsp.rm.bind(fsp);
    vi.spyOn(fsp, 'rm').mockImplementation(async (p, o) => {
      if (isTemp(p)) throw Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY' });
      return realRm(p, o);
    });
    const workflow: Workflow = {
      id: 'wf-left',
      name: 'Temp left',
      description: '',
      steps: [
        step('source-1', 'source', { path: src }),
        step('copy-1', 'copy', { destPath: dest }),
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' }],
      triggers: [],
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const executor = new WorkflowExecutor();
    const left: Array<{ stepId: string; path: string }> = [];
    executor.on('temp:left-behind', (e: { stepId: string; path: string }) => left.push(e));

    const result = await executor.execute(workflow, 'run-left');

    expect(result.success).toBe(false);
    expect(left.length).toBeGreaterThanOrEqual(1);
    expect(left[0]?.stepId).toBe('copy-1');
    expect(isExecutorTempName(basename(left[0]?.path ?? ''))).toBe(true);
  });
});
