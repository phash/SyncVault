// ---------------------------------------------------------------------------
// SyncVault — WorkflowRunLog (0.10.4 §A.3)
// ---------------------------------------------------------------------------
// The executor's step events, turned into `logs` rows for a Sicherung's run
// row. Pure: persistence is injected, so every rule here is checked without a
// database — the engine spec checks the same rows end to end.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { LogLevel } from '@syncvault/core';
import type { WorkflowStep } from '@syncvault/core';
import { WorkflowRunLog, describeStep, type WorkflowLogRow } from './workflow-run-log.js';

const source: WorkflowStep = {
  id: 'source-1',
  type: 'source',
  config: { path: '/src' },
  retryCount: 0,
  retryDelayMs: 0,
};
const backup: WorkflowStep = {
  id: 'backup-1',
  type: 'backup',
  config: { destDir: '/d', nameTemplate: 'x_%YYYY', packed: true, format: '7z' },
  retryCount: 0,
  retryDelayMs: 0,
};
const retention: WorkflowStep = {
  id: 'retention-1',
  type: 'retention',
  config: { keepCount: 3 },
  retryCount: 0,
  retryDelayMs: 0,
};

function makeLog(
  overrides: {
    batchSize?: number;
    persist?: (rows: WorkflowLogRow[]) => void;
    onPersistError?: (err: unknown, rowCount: number) => void;
  } = {},
): { log: WorkflowRunLog; batches: WorkflowLogRow[][]; rows: () => WorkflowLogRow[] } {
  const batches: WorkflowLogRow[][] = [];
  const log = new WorkflowRunLog({
    runId: 'run-1',
    workflow: { steps: [source, backup, retention] },
    persist: overrides.persist ?? ((rows) => batches.push(rows)),
    onPersistError: overrides.onPersistError ?? (() => undefined),
    now: () => 1000,
    ...(overrides.batchSize === undefined ? {} : { batchSize: overrides.batchSize }),
  });
  return { log, batches, rows: () => batches.flat() };
}

describe('describeStep', () => {
  it('names a packed backup by its format', () => {
    expect(describeStep(backup)).toBe('backup (7z)');
    expect(describeStep({ ...backup, config: { ...backup.config, format: 'zip' } })).toBe(
      'backup (zip)',
    );
  });

  it('names an unpacked backup as such, and a backup without a format as 7z', () => {
    expect(describeStep({ ...backup, config: { ...backup.config, packed: false } })).toBe(
      'backup (unpacked)',
    );
    expect(describeStep({ ...backup, config: { destDir: '/d', nameTemplate: 'x' } })).toBe(
      'backup (7z)',
    );
  });

  it('names every other step by its type', () => {
    expect(describeStep(source)).toBe('source');
    expect(describeStep(retention)).toBe('retention');
  });
});

describe('WorkflowRunLog', () => {
  it('writes a started and a finished line per step, at info, with its position', () => {
    const { log, rows } = makeLog();
    log.stepStarted({
      runId: 'run-1',
      workflowId: 'wf',
      stepId: 'backup-1',
      stepType: 'backup',
      stepIndex: 1,
      totalSteps: 3,
    });
    log.stepCompleted({ runId: 'run-1', stepId: 'backup-1', status: 'success', durationMs: 1500 });

    expect(rows()).toEqual([
      {
        runId: 'run-1',
        level: LogLevel.Info,
        message: 'Step 2/3 started: backup (7z)',
        filePath: null,
        timestamp: 1000,
        // #58: told in the user's language from these.
        code: 'WF_STEP_STARTED',
        params: { position: 2, total: 3, type: 'backup', packed: true, format: '7z' },
      },
      {
        runId: 'run-1',
        level: LogLevel.Info,
        message: 'Step 2/3 finished: backup (7z) (1.5 s)',
        filePath: null,
        timestamp: 1000,
        code: 'WF_STEP_FINISHED',
        params: {
          position: 2,
          total: 3,
          type: 'backup',
          packed: true,
          format: '7z',
          durationMs: 1500,
        },
      },
    ]);
  });

  it('keeps a step log line as delivered — level, text and timestamp', () => {
    const { log, rows } = makeLog();
    log.stepLog({
      runId: 'run-1',
      stepId: 'source-1',
      timestamp: 42,
      message: 'careful',
      level: 'warn',
    });
    log.flush();
    expect(rows()).toEqual([
      { runId: 'run-1', level: LogLevel.Warn, message: 'careful', filePath: null, timestamp: 42 },
    ]);
  });

  it('records a failed step as an error row and keeps the FIRST failure', () => {
    const { log, rows } = makeLog();
    log.stepCompleted({
      runId: 'run-1',
      stepId: 'source-1',
      status: 'error',
      durationMs: 5,
      error: 'Source folder is not available',
    });
    log.stepCompleted({
      runId: 'run-1',
      stepId: 'backup-1',
      status: 'error',
      durationMs: 5,
      error: 'Refusing to write a backup',
    });

    expect(log.firstStepFailure).toBe('Source folder is not available');
    expect(rows()[0]).toMatchObject({
      level: LogLevel.Error,
      message: 'Step 1/3 failed: source — Source folder is not available',
    });
  });

  it('remembers the first error line and the first warning separately', () => {
    const { log } = makeLog();
    const line = (level: 'info' | 'warn' | 'error', message: string) =>
      log.stepLog({ runId: 'run-1', stepId: 'source-1', timestamp: 1, message, level });
    line('info', 'a');
    line('warn', 'w1');
    line('warn', 'w2');
    line('error', 'e1');
    line('error', 'e2');

    expect(log.firstWarning).toBe('w1');
    expect(log.firstErrorLine).toBe('e1');
    expect(log.firstStepFailure).toBeUndefined();
  });

  it('persists in batches of `batchSize` and the remainder on flush', () => {
    const { log, batches } = makeLog({ batchSize: 3 });
    for (let i = 0; i < 7; i++) log.info(`line ${i}`);
    expect(batches.map((b) => b.length)).toEqual([3, 3]);
    log.flush();
    expect(batches.map((b) => b.length)).toEqual([3, 3, 1]);
  });

  it('batches by 100 by default, like the job path', () => {
    const { log, batches } = makeLog();
    for (let i = 0; i < 99; i++) log.info(`line ${i}`);
    expect(batches).toHaveLength(0);
    log.info('line 99');
    expect(batches.map((b) => b.length)).toEqual([100]);
  });

  it('never throws when the database refuses the rows, and does not retry them', () => {
    const onPersistError = vi.fn();
    const { log } = makeLog({
      persist: () => {
        throw new Error('SQLITE_BUSY');
      },
      onPersistError,
    });
    log.info('x');
    expect(() =>
      log.stepCompleted({ runId: 'run-1', stepId: 'source-1', status: 'success', durationMs: 1 }),
    ).not.toThrow();
    expect(onPersistError).toHaveBeenCalledWith(expect.any(Error), 2);
    log.flush();
    expect(onPersistError).toHaveBeenCalledTimes(1);
  });

  it('names a step it does not know by its id', () => {
    const { log, rows } = makeLog();
    log.stepStarted({
      runId: 'run-1',
      workflowId: 'wf',
      stepId: 'ghost',
      stepType: 'copy',
      stepIndex: 9,
      totalSteps: 3,
    });
    log.flush();
    expect(rows()[0]?.message).toBe('Step ?/3 started: ghost');
    expect(rows()[0]?.params).toEqual({ position: '?', total: 3, type: 'copy' });
  });

  // Follow-up: the end of an unknown step passed its id as the type, so the
  // localized line read "Schritt ?/3 fertig: <uuid>".
  it('the end of an unknown step takes the type its start named', () => {
    const { log, rows } = makeLog();
    log.stepStarted({
      runId: 'run-1',
      workflowId: 'wf',
      stepId: 'ghost',
      stepType: 'copy',
      stepIndex: 9,
      totalSteps: 3,
    });
    log.stepCompleted({ runId: 'run-1', stepId: 'ghost', status: 'success', durationMs: 5 });
    log.flush();
    expect(rows()[1]?.params).toEqual({ position: '?', total: 3, type: 'copy', durationMs: 5 });
  });

  it('the end of a step known nowhere keeps the English line, without values', () => {
    const { log, rows } = makeLog();
    log.stepCompleted({ runId: 'run-1', stepId: 'ghost', status: 'success', durationMs: 5 });
    log.flush();
    expect(rows()[0]?.message).toMatch(/^Step \?\/3 finished: ghost/);
    expect(rows()[0]?.params).toBeUndefined();
    expect(rows()[0]?.code).toBeUndefined();
  });

  // #58: the run's own lines carry a code and values too.
  it('writes a coded line of the run itself with its values', () => {
    const { log, rows } = makeLog();
    log.info('Workflow finished: success', 'WF_RUN_FINISHED', { status: 'success', bytes: 42 });
    log.info('plain line');
    log.flush();
    expect(rows()[0]).toMatchObject({
      code: 'WF_RUN_FINISHED',
      params: { status: 'success', bytes: 42 },
    });
    expect(rows()[1]).not.toHaveProperty('code');
    expect(rows()[1]).not.toHaveProperty('params');
  });
});

// Review 2026-11-12 #53: the line's stable code was dropped on persist, so the
// history could not explain SEVENZIP_NOT_FOUND & co. in the user's language.
describe('WorkflowRunLog — codes (#53)', () => {
  it('keeps the code of a step line on its row; a line without one gets none', () => {
    const { log, rows } = makeLog();
    log.stepLog({
      runId: 'run-1',
      stepId: 'backup-1',
      timestamp: 5,
      message: '7-Zip binary not found',
      level: 'error',
      code: 'SEVENZIP_NOT_FOUND',
    });
    log.stepLog({ runId: 'run-1', stepId: 'backup-1', timestamp: 6, message: 'x', level: 'info' });
    log.flush();
    expect(rows()[0]).toMatchObject({ code: 'SEVENZIP_NOT_FOUND' });
    expect(rows()[1]?.code ?? null).toBeNull();
    expect(log.firstErrorCode).toBe('SEVENZIP_NOT_FOUND');
  });

  it('gives the run the code of the step failure, explained once in the log', () => {
    const { log, rows } = makeLog();
    log.stepLog({
      runId: 'run-1',
      stepId: 'backup-1',
      timestamp: 5,
      message: 'disk full',
      level: 'error',
      code: 'BACKUP_WRITE_FAILED',
    });
    log.stepCompleted({
      runId: 'run-1',
      stepId: 'backup-1',
      status: 'error',
      durationMs: 5,
      error: 'disk full',
      code: 'BACKUP_WRITE_FAILED',
    });
    expect(log.firstStepFailureCode).toBe('BACKUP_WRITE_FAILED');
    // The coded line above already carries the explanation; the "Step n/m
    // failed" row repeating the code showed the same sentence twice.
    const coded = rows().filter((r) => r.code === 'BACKUP_WRITE_FAILED');
    expect(coded).toHaveLength(1);
    expect(rows().at(-1)?.level).toBe(LogLevel.Error);
  });

  // Review: the code of an EARLIER attempt's coded error tagged a failure
  // whose final attempt threw something else — a wrong explanation.
  it('takes the code from the failure itself, not from an earlier attempt', () => {
    const { log } = makeLog();
    log.stepLog({
      runId: 'run-1',
      stepId: 'copy-1',
      timestamp: 5,
      message: 'first attempt',
      level: 'error',
      code: 'BACKUP_WRITE_FAILED',
    });
    log.stepCompleted({
      runId: 'run-1',
      stepId: 'copy-1',
      status: 'error',
      durationMs: 5,
      error: 'EIO: i/o error',
    });
    expect(log.firstStepFailureCode).toBeUndefined();
  });

  it('remembers the code of the first warning', () => {
    const { log } = makeLog();
    log.stepLog({
      runId: 'run-1',
      stepId: 'source-1',
      timestamp: 1,
      message: 'w',
      level: 'warn',
      code: 'SOURCE_PARTIAL',
    });
    expect(log.firstWarningCode).toBe('SOURCE_PARTIAL');
  });
});
