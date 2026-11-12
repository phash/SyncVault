// ---------------------------------------------------------------------------
// WorkflowExecutor — a ZIP / tar.gz format limit is not retried
// (review 2026-11-12 #104)
// ---------------------------------------------------------------------------
// PACK_TOO_LARGE / PACK_TOO_MANY_ENTRIES are a property of the selected files
// and the chosen format: identical on every attempt. The simple builder gives
// the backup step `retryCount: 3, retryDelayMs: 5000`, so the run sat in
// "retrying" for 15 s and re-ran the whole pre-flight three more times, then
// failed with the same "choose 7z" message.
//
// `packEntries` is mocked because 65 536 files or a 4 GiB file are too heavy
// for a unit spec; the error classes are the real ones.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const packMock = vi.hoisted(() => ({ fail: undefined as Error | undefined, calls: 0 }));

vi.mock('./operations/pack.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./operations/pack.js')>();
  return {
    ...actual,
    packEntries: async (...args: Parameters<typeof actual.packEntries>) => {
      packMock.calls++;
      if (packMock.fail) throw packMock.fail;
      return actual.packEntries(...args);
    },
  };
});

const { WorkflowExecutor } = await import('./workflow-executor.js');
const { PackTooLargeError, PackTooManyEntriesError } = await import('./operations/pack.js');
type Workflow = import('./workflow-types.js').Workflow;
type StepLogEvent = import('./workflow-types.js').StepLogEvent;

let tempDir: string;
let src: string;
let dest: string;
let staging: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'syncvault-wf-packlimits-'));
  src = join(tempDir, 'src');
  dest = join(tempDir, 'dest');
  staging = join(tempDir, 'staging');
  await mkdir(src, { recursive: true });
  await mkdir(dest, { recursive: true });
  await mkdir(staging, { recursive: true });
  await writeFile(join(src, 'a.txt'), 'a');
  await writeFile(join(src, 'b.txt'), 'b');
  packMock.fail = undefined;
  packMock.calls = 0;
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function zipSicherung(): Workflow {
  return {
    id: 'wf-limits',
    name: 'Limits',
    description: '',
    steps: [
      { id: 'source-1', type: 'source', config: { path: src }, retryCount: 0, retryDelayMs: 0 },
      {
        id: 'backup-1',
        type: 'backup',
        config: { destDir: dest, nameTemplate: 'sich_%YYYY', packed: true, format: 'zip' },
        retryCount: 2,
        retryDelayMs: 0,
      },
    ],
    edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    triggers: [],
    enabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

async function run(): Promise<{
  success: boolean;
  attempts: string[];
  logs: StepLogEvent[];
}> {
  const executor = new WorkflowExecutor([tempDir], undefined, { stagingRoot: staging });
  const attempts: string[] = [];
  const logs: StepLogEvent[] = [];
  executor.onProgress((e) => {
    if (e.stepId === 'backup-1') attempts.push(e.status);
  });
  executor.on('step:log', (e: StepLogEvent) => logs.push(e));
  const result = await executor.execute(zipSicherung(), 'run-limits');
  return { success: result.success, attempts, logs };
}

describe('format limits of a packed Sicherung are not retried (review 2026-11-12 #104)', () => {
  it.each([
    ['PACK_TOO_MANY_ENTRIES', () => new PackTooManyEntriesError(70_000)],
    [
      'PACK_TOO_LARGE',
      () => new PackTooLargeError('Cannot build ZIP archive: projected size exceeds 4 GiB.'),
    ],
  ])('%s: one attempt, one coded error, a "Not retried" hint', async (code, make) => {
    packMock.fail = make();

    const { success, attempts, logs } = await run();

    expect(success).toBe(false);
    expect(attempts).not.toContain('retrying');
    expect(packMock.calls).toBe(1);
    expect(logs.filter((l) => l.level === 'error' && l.code === code)).toHaveLength(1);
    expect(logs.some((l) => l.level === 'error' && l.message.includes('Not retried'))).toBe(true);
    // Nothing reached the destination.
    expect(readdirSync(dest)).toEqual([]);
  });

  it('control: an ordinary pack failure is still retried', async () => {
    packMock.fail = new Error('EIO: i/o error, read');

    const { success, attempts } = await run();

    expect(success).toBe(false);
    expect(attempts.filter((s) => s === 'retrying')).toHaveLength(2);
    expect(packMock.calls).toBe(3);
  });
});
