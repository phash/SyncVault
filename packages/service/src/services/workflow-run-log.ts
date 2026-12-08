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
  LogParams,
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

/**
 * Review 2026-11-12 #58: codes of the run log's own info lines. The English
 * message stays (file log, CSV, specs); the renderer tells the line in the
 * user's language from the code and its params.
 */
export const RUN_LOG_LINE_CODES = {
  stepStarted: 'WF_STEP_STARTED',
  stepFinished: 'WF_STEP_FINISHED',
  runFinished: 'WF_RUN_FINISHED',
  /** #135: a job's paused run held an automatic start back; params `{ until }`. */
  heldBackPaused: 'RUN_HELD_BACK_PAUSED',
} as const;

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
  /** The type each step's start event named (a step missing from the workflow). */
  private readonly startedTypes = new Map<string, string>();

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
  info(message: string, code?: string, params?: LogParams): void {
    this.push(LogLevel.Info, message, this.now(), code, params);
  }

  /**
   * An error of the run itself, before any step (WP10 10b: a network share
   * that could not be connected). The first one is the run's reason.
   */
  error(message: string, code?: string): void {
    if (this.errorLine === undefined) {
      this.errorLine = message;
      this.errorCode = code;
    }
    this.push(LogLevel.Error, message, this.now(), code);
  }

  stepStarted(event: StepStartedEvent): void {
    this.startedTypes.set(event.stepId, event.stepType);
    this.push(
      LogLevel.Info,
      `Step ${this.position(event.stepId)} started: ${this.label(event.stepId)}`,
      this.now(),
      RUN_LOG_LINE_CODES.stepStarted,
      this.stepParams(event.stepId, event.stepType),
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
      const message = `${where} finished: ${what} (${formatDuration(event.durationMs)})`;
      // The type comes from the workflow, else from the step's start event.
      // Never invent one: a step known nowhere keeps the English line.
      const known = this.options.workflow.steps.find((s) => s.id === event.stepId)?.type;
      const type = known ?? this.startedTypes.get(event.stepId);
      if (type === undefined) {
        this.push(LogLevel.Info, message, this.now());
      } else {
        this.push(LogLevel.Info, message, this.now(), RUN_LOG_LINE_CODES.stepFinished, {
          ...this.stepParams(event.stepId, type),
          durationMs: event.durationMs,
        });
      }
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

  private push(
    level: LogLevel,
    message: string,
    timestamp: number,
    code?: string,
    params?: LogParams,
  ): void {
    this.buffer.push({
      runId: this.options.runId,
      level,
      message,
      filePath: null,
      timestamp,
      // Only when there is one: a row without a code is stored as NULL.
      ...(code === undefined ? {} : { code }),
      ...(params === undefined ? {} : { params }),
    });
    if (this.buffer.length >= this.batchSize) this.flush();
  }

  private position(stepId: string): string {
    const steps = this.options.workflow.steps;
    const index = steps.findIndex((s) => s.id === stepId);
    return `${index < 0 ? '?' : String(index + 1)}/${steps.length}`;
  }

  /**
   * #58: what the renderer needs to name the step in words — its position
   * ('?' when unknown), the step count, its type and, for a backup, packed
   * and format as the executor reads them.
   */
  private stepParams(
    stepId: string,
    fallbackType: string,
  ): Record<string, string | number | boolean> {
    const steps = this.options.workflow.steps;
    const index = steps.findIndex((s) => s.id === stepId);
    const step = steps[index];
    const params: Record<string, string | number | boolean> = {
      position: index < 0 ? '?' : index + 1,
      total: steps.length,
      type: step?.type ?? fallbackType,
    };
    if (step?.type === 'backup') {
      params['packed'] = step.config['packed'] !== false;
      const format = step.config['format'];
      if (params['packed'] === true) params['format'] = typeof format === 'string' ? format : '7z';
    }
    return params;
  }

  private label(stepId: string): string {
    const step = this.options.workflow.steps.find((s) => s.id === stepId);
    return step ? describeStep(step) : stepId;
  }
}
