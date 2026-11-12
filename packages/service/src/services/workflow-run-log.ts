// ---------------------------------------------------------------------------
// SyncVault — workflow run log (0.10.4 §A.3)
// ---------------------------------------------------------------------------
// Turns the executor's step events into `logs` rows for a Sicherung's run
// row, buffered like the job path's per-file log (batches of 100, one
// `createMany` per batch; flushed at every step boundary as well, so a run
// log opened mid-run shows the steps done so far). It also keeps the first
// failure, the first error line and the first warning — the run row's
// `errorMessage` is chosen from them when the run ends.
//
// Never throws into its caller. These methods run INSIDE the executor's
// synchronous `emit`, and a throwing listener there fails the very step it is
// reporting on (SVC-15). A database that cannot take the rows is reported
// through `onPersistError`; the rows of that batch are dropped, not retried.
// ---------------------------------------------------------------------------

import { LogLevel } from '@syncvault/core';
import type {
  LogEntry,
  StepCompletedEvent,
  StepLogEvent,
  StepStartedEvent,
  Workflow,
  WorkflowStep,
} from '@syncvault/core';

export type WorkflowLogRow = Omit<LogEntry, 'id'>;

export interface WorkflowRunLogOptions {
  runId: string;
  workflow: Pick<Workflow, 'steps'>;
  /** Writes one batch — `LogRepository.createMany` in production. */
  persist: (rows: WorkflowLogRow[]) => void;
  /** A batch could not be written. Must not throw. */
  onPersistError: (err: unknown, rowCount: number) => void;
  /** Rows per `persist` call. Default 100, the job path's batch size. */
  batchSize?: number;
  /** Injected so specs are deterministic. */
  now?: () => number;
}

const STEP_LOG_LEVEL: Readonly<Record<StepLogEvent['level'], LogLevel>> = {
  info: LogLevel.Info,
  warn: LogLevel.Warn,
  error: LogLevel.Error,
};

/** `backup (7z)`, `backup (unpacked)`, or the bare step type. */
export function describeStep(step: Pick<WorkflowStep, 'type' | 'config'>): string {
  if (step.type !== 'backup') return step.type;
  if (step.config['packed'] === false) return 'backup (unpacked)';
  const format = step.config['format'];
  return `backup (${typeof format === 'string' ? format : '7z'})`;
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

export class WorkflowRunLog {
  private readonly buffer: WorkflowLogRow[] = [];
  private readonly batchSize: number;
  private readonly now: () => number;
  private stepFailure: string | undefined;
  private errorLine: string | undefined;
  private warningLine: string | undefined;
  // Review 2026-11-12 #53: the stable codes beside those texts, so the run
  // row and its log lines can be explained in the user's language later.
  private stepFailureCode: string | undefined;
  private errorCode: string | undefined;
  private warningCode: string | undefined;
  /** The code of each step's last coded error line (the failure row does not repeat it). */
  private readonly lastErrorCodeByStep = new Map<string, string>();

  constructor(private readonly options: WorkflowRunLogOptions) {
    this.batchSize = options.batchSize ?? 100;
    this.now = options.now ?? Date.now;
  }

  /** The error of the first step that FAILED, in the order steps failed. */
  get firstStepFailure(): string | undefined {
    return this.stepFailure;
  }

  /** The first error-level line any step logged (a step may log one and still succeed). */
  get firstErrorLine(): string | undefined {
    return this.errorLine;
  }

  /** The first warning any step logged. */
  get firstWarning(): string | undefined {
    return this.warningLine;
  }

  /** #53: the code of `firstStepFailure`, when its step logged one. */
  get firstStepFailureCode(): string | undefined {
    return this.stepFailureCode;
  }

  /** #53: the code of `firstErrorLine`. */
  get firstErrorCode(): string | undefined {
    return this.errorCode;
  }

  /** #53: the code of `firstWarning`. */
  get firstWarningCode(): string | undefined {
    return this.warningCode;
  }

  /** A line of the run itself (start, end), not of a step. */
  info(message: string): void {
    this.push(LogLevel.Info, message, this.now());
  }

  stepStarted(event: StepStartedEvent): void {
    this.push(
      LogLevel.Info,
      `Step ${this.position(event.stepId)} started: ${this.label(event.stepId)}`,
      this.now(),
    );
  }

  stepLog(event: StepLogEvent): void {
    const level = STEP_LOG_LEVEL[event.level];
    const code = event.code;
    if (level === LogLevel.Error && this.errorLine === undefined) {
      this.errorLine = event.message;
      this.errorCode = code;
    }
    if (level === LogLevel.Warn && this.warningLine === undefined) {
      this.warningLine = event.message;
      this.warningCode = code;
    }
    // `executeStep`'s catch logs the coded line just before step:completed.
    if (level === LogLevel.Error && code !== undefined) {
      this.lastErrorCodeByStep.set(event.stepId, code);
    }
    this.push(level, event.message, event.timestamp, code);
  }

  /**
   * The end of a step. A failure is recorded here even when the step threw a
   * plain errno error that never became a `step:log` line — before 0.10.4
   * such a cause existed only in the live WebSocket payload.
   */
  stepCompleted(event: StepCompletedEvent): void {
    const where = `Step ${this.position(event.stepId)}`;
    const what = this.label(event.stepId);
    if (event.status === 'success') {
      this.push(
        LogLevel.Info,
        `${where} finished: ${what} (${formatDuration(event.durationMs)})`,
        this.now(),
      );
    } else {
      const error = event.error ?? 'unknown error';
      // The code of the failure itself — never the last coded line of an
      // earlier attempt, which may have failed for another reason.
      const code = event.code;
      if (this.stepFailure === undefined) {
        this.stepFailure = error;
        this.stepFailureCode = code;
      }
      // The coded error line just above already carries the explanation;
      // the same code on this row showed the sentence twice in a row.
      const explained = code !== undefined && this.lastErrorCodeByStep.get(event.stepId) === code;
      this.push(
        LogLevel.Error,
        `${where} failed: ${what} — ${error}`,
        this.now(),
        explained ? undefined : code,
      );
    }
    // A step boundary is where somebody reading the run log expects news.
    this.flush();
  }

  flush(): void {
    if (this.buffer.length === 0) return;
    const batch = this.buffer.splice(0);
    try {
      this.options.persist(batch);
    } catch (err) {
      this.options.onPersistError(err, batch.length);
    }
  }

  private push(level: LogLevel, message: string, timestamp: number, code?: string): void {
    this.buffer.push({
      runId: this.options.runId,
      level,
      message,
      filePath: null,
      timestamp,
      // Only when there is one: a row without a code is stored as NULL.
      ...(code === undefined ? {} : { code }),
    });
    if (this.buffer.length >= this.batchSize) this.flush();
  }

  private position(stepId: string): string {
    const steps = this.options.workflow.steps;
    const index = steps.findIndex((s) => s.id === stepId);
    return `${index < 0 ? '?' : String(index + 1)}/${steps.length}`;
  }

  private label(stepId: string): string {
    const step = this.options.workflow.steps.find((s) => s.id === stepId);
    return step ? describeStep(step) : stepId;
  }
}
