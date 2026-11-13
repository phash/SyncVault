// ---------------------------------------------------------------------------
// WorkflowExecutor — a copy never reads through a link planted after the scan
// (review 2026-11-12 #2, workflow half)
// ---------------------------------------------------------------------------
// #2 was fixed for the legacy SyncExecutor only. The workflow copy validated
// its inputs with resolveSafePath, which FOLLOWS links: a source subfolder
// swapped for a link to an outside folder between the source walk and the
// copy made the (possibly privileged) engine copy files from outside the job
// into the destination. Every case checks the destination on disk.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { readdirSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { WorkflowExecutor } from './workflow-executor.js';
import type { Workflow, WorkflowStep, StepCompletedEvent } from './workflow-types.js';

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
let outside: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(os.tmpdir(), 'syncvault-wf-readconf-'));
  src = join(tempDir, 'src');
  dest = join(tempDir, 'dest');
  outside = join(tempDir, 'outside');
  await mkdir(join(src, 'x'), { recursive: true });
  await mkdir(dest, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(src, 'keep.txt'), 'mine');
  await writeFile(join(src, 'x', 'f.xlsx'), 'dummy');
  await writeFile(join(outside, 'f.xlsx'), 'ADMIN ONLY');
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function filesBelow(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).map(String).sort();
}

async function contentsBelow(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of filesBelow(dir)) {
    try {
      out.push(await readFile(join(dir, name), 'utf8'));
    } catch {
      // a folder
    }
  }
  return out;
}

const posix = process.platform !== 'win32';

describe.skipIf(!posix)('#2 — workflow copy read side', () => {
  for (const type of ['copy', 'destination', 'move'] as const) {
    it(`${type}: a source subfolder swapped for a link after the scan copies nothing from outside`, async () => {
      const cfg = type === 'destination' ? { path: dest } : { destPath: dest };
      const workflow: Workflow = {
        id: `wf-readconf-${type}`,
        name: 'Read confinement',
        description: '',
        steps: [step('source-1', 'source', { path: src }), step('out-1', type, cfg)],
        edges: [{ id: 'e1', from: 'source-1', to: 'out-1', condition: 'always' }],
        triggers: [],
        enabled: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      const executor = new WorkflowExecutor();
      // The scan has happened; now the folder is swapped for a link.
      executor.on('step:completed', (e: StepCompletedEvent) => {
        if (e.stepId !== 'source-1') return;
        rmSync(join(src, 'x'), { recursive: true, force: true });
        symlinkSync(outside, join(src, 'x'));
      });

      await executor.execute(workflow, `run-readconf-${type}`);

      expect(await contentsBelow(dest)).not.toContain('ADMIN ONLY');
      expect(await readFile(join(outside, 'f.xlsx'), 'utf8')).toBe('ADMIN ONLY');
    });
  }

  // The configured root is not canonical (a link in its path, subst drive,
  // 8.3 name, macOS /var). The walk lists canonical paths, so the read check
  // must match them against the CANONICAL roots, or it falls back to the
  // link-following check and reads the outside file.
  for (const type of ['copy', 'destination', 'move'] as const) {
    it(`${type}: the same holds when the configured source root goes through a link`, async () => {
      const srcViaLink = join(tempDir, 'src-link');
      symlinkSync(src, srcViaLink);
      const cfg = type === 'destination' ? { path: dest } : { destPath: dest };
      const workflow: Workflow = {
        id: `wf-readconf-link-${type}`,
        name: 'Read confinement via link',
        description: '',
        steps: [step('source-1', 'source', { path: srcViaLink }), step('out-1', type, cfg)],
        edges: [{ id: 'e1', from: 'source-1', to: 'out-1', condition: 'always' }],
        triggers: [],
        enabled: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      const executor = new WorkflowExecutor();
      executor.on('step:completed', (e: StepCompletedEvent) => {
        if (e.stepId !== 'source-1') return;
        rmSync(join(src, 'x'), { recursive: true, force: true });
        symlinkSync(outside, join(src, 'x'));
      });

      await executor.execute(workflow, `run-readconf-link-${type}`);

      expect(await contentsBelow(dest)).not.toContain('ADMIN ONLY');
      expect(await readFile(join(outside, 'f.xlsx'), 'utf8')).toBe('ADMIN ONLY');
    });
  }
});
