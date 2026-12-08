// ---------------------------------------------------------------------------
// SyncVault — failed runs in the Windows event log (field feedback 2026-12)
// ---------------------------------------------------------------------------
// A nightly backup failed for days with `ENOSPC` and the only trace was
// `error-*.log`. Mail needs SMTP, which a practice server often lacks; the
// Application event log is what its monitoring already watches. Every FAILED
// run (status error — not warnings, not cancels) of a job or workflow writes
// one entry, source `SyncVault`, in service AND embedded mode (`createServer`
// attaches it for both).
//
// Writing needs a registered event source. The NSIS installer registers it
// (per-machine, elevated; `customInstall`, removed on a real uninstall), and
// `syncvault service install` registers it again for manual setups. An
// unregistered source is skipped — said once in the log at debug level.
//
// CLAUDE.md, PowerShell rule: the script is a CONSTANT; the message and the
// event id go in through environment variables. Fire-and-forget with a
// timeout, never throwing into the engine, one entry per run, and at most
// BURST_LIMIT entries per BURST_WINDOW_MS (a watcher failing every second
// must not flood the log).
// ---------------------------------------------------------------------------

import { execFile } from 'node:child_process';
import { RunStatus } from '@syncvault/core';
import type { Repositories } from '../server.js';
import type { SyncEngineService } from './sync-engine-service.js';
import { getFileLogger } from '../logger.js';
import { system32Binary, windowsPowerShell } from '../windows-binaries.js';

export const EVENT_SOURCE = 'SyncVault';
export const EVENT_SOURCE_REGISTRY_KEY =
  'HKLM\\SYSTEM\\CurrentControlSet\\Services\\EventLog\\Application\\SyncVault';
/** .NET's generic message file: shows our text as is, without "description not found". */
export const EVENT_MESSAGE_FILE =
  '%SystemRoot%\\Microsoft.NET\\Framework64\\v4.0.30319\\EventLogMessages.dll';

export const EVENT_ID_JOB_FAILED = 1001;
export const EVENT_ID_WORKFLOW_FAILED = 1002;

/** Exit code of {@link WRITE_EVENT_SCRIPT} when the source is not registered. */
const EXIT_UNREGISTERED = 3;
const WRITE_TIMEOUT_MS = 15_000;
const BURST_LIMIT = 20;
const BURST_WINDOW_MS = 10 * 60 * 1000;
/** Run ids remembered for the one-entry-per-run rule. */
const REMEMBERED_RUNS = 500;
const MAX_MESSAGE_CHARS = 1_500;

/**
 * The only script that runs. The source key is read with `Test-Path` (any
 * user may read it) — `EventLog.SourceExists` throws for a standard user
 * because it searches the Security log too.
 */
export const WRITE_EVENT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  `if (-not (Test-Path -LiteralPath '${EVENT_SOURCE_REGISTRY_KEY.replace(/^HKLM\\/, 'HKLM:\\')}')) { exit ${EXIT_UNREGISTERED} }`,
  `[System.Diagnostics.EventLog]::WriteEntry('${EVENT_SOURCE}', $env:SV_EVENT_MESSAGE, [System.Diagnostics.EventLogEntryType]::Error, [int]$env:SV_EVENT_ID)`,
  'exit 0',
].join('\n');

/** Runs {@link WRITE_EVENT_SCRIPT} with `env` added; resolves its exit code (null: killed). */
export type EventLogRunner = (env: Record<string, string>) => Promise<number | null>;

export interface FailedRunEntry {
  kind: 'job' | 'workflow';
  name: string;
  runId: string;
  errorCode?: string;
  message: string;
}

/**
 * Credentials never reach the event log: URL user info, `password=…`-style
 * pairs and bearer tokens are masked. Paths stay — the local event log is the
 * administrator's own, and the path is what tells them which drive is full.
 */
function scrubEventText(text: string): string {
  return text
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .replace(
      /\b(password|passwd|pwd|pass|token|secret|api[_-]?key|apikey)\b(\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi,
      '$1$2***',
    );
}

/** The entry's text: what failed, which run, the code and the first error. */
export function failedRunEventMessage(entry: FailedRunEntry): string {
  const what = entry.kind === 'workflow' ? 'Workflow' : 'Job';
  const message = scrubEventText(entry.message.trim());
  const shortMessage =
    message.length > MAX_MESSAGE_CHARS ? `${message.slice(0, MAX_MESSAGE_CHARS)} …` : message;
  return [
    `SyncVault: ${what} "${scrubEventText(entry.name)}" failed.`,
    `Run: ${entry.runId}`,
    ...(entry.errorCode ? [`Error code: ${entry.errorCode}`] : []),
    ...(shortMessage ? ['', shortMessage] : []),
    '',
    'Details: the run log in SyncVault (Verlauf / History).',
  ].join('\r\n');
}

/**
 * `reg.exe` argument lists that register the source. `%SystemRoot%` stays
 * literal (no shell expands it): the value is REG_EXPAND_SZ.
 */
export function eventSourceRegistrationCommands(): string[][] {
  return [
    [
      'add',
      EVENT_SOURCE_REGISTRY_KEY,
      '/v',
      'EventMessageFile',
      '/t',
      'REG_EXPAND_SZ',
      '/d',
      EVENT_MESSAGE_FILE,
      '/f',
    ],
    ['add', EVENT_SOURCE_REGISTRY_KEY, '/v', 'TypesSupported', '/t', 'REG_DWORD', '/d', '7', '/f'],
  ];
}

/**
 * Register the event source (elevated: `syncvault service install`). Returns
 * whether it worked; never throws — a missing source costs the event log
 * entries, not the install.
 */
export async function registerEventSource(): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  for (const args of eventSourceRegistrationCommands()) {
    const ok = await new Promise<boolean>((resolve) => {
      execFile(
        system32Binary('reg.exe'),
        args,
        { windowsHide: true, timeout: WRITE_TIMEOUT_MS },
        (err) => resolve(err === null),
      );
    });
    if (!ok) return false;
  }
  return true;
}

function defaultRunner(): EventLogRunner {
  return (env) =>
    new Promise((resolve) => {
      execFile(
        windowsPowerShell(),
        ['-NoProfile', '-NonInteractive', '-Command', WRITE_EVENT_SCRIPT],
        { env: { ...process.env, ...env }, windowsHide: true, timeout: WRITE_TIMEOUT_MS },
        (err) => {
          if (err === null) resolve(0);
          else resolve(typeof err.code === 'number' ? err.code : null);
        },
      );
    });
}

export interface EventLogWriterDeps {
  platform?: NodeJS.Platform;
  run?: EventLogRunner;
  now?: () => number;
}

export interface EventLogWriter {
  /** Queue one entry for a failed run. Never throws. */
  reportFailedRun(entry: FailedRunEntry): void;
  /** Settles when every write in flight has (tests, shutdown). */
  pending(): Promise<void>;
}

export function createEventLogWriter(deps: EventLogWriterDeps = {}): EventLogWriter {
  const platform = deps.platform ?? process.platform;
  const run = deps.run ?? defaultRunner();
  const now = deps.now ?? Date.now;
  const seen = new Set<string>();
  const inFlight = new Set<Promise<void>>();
  let saidUnregistered = false;
  let windowStart = Number.NEGATIVE_INFINITY;
  let inWindow = 0;

  return {
    reportFailedRun(entry: FailedRunEntry): void {
      try {
        if (platform !== 'win32') return;
        if (seen.has(entry.runId)) return;
        seen.add(entry.runId);
        if (seen.size > REMEMBERED_RUNS) {
          const oldest = seen.values().next().value;
          if (oldest !== undefined) seen.delete(oldest);
        }
        const t = now();
        if (t - windowStart >= BURST_WINDOW_MS) {
          windowStart = t;
          inWindow = 0;
        }
        if (inWindow >= BURST_LIMIT) {
          getFileLogger().debug('Event log: too many failed runs at once, entry skipped', {
            runId: entry.runId,
          });
          return;
        }
        inWindow += 1;
        const env = {
          SV_EVENT_MESSAGE: failedRunEventMessage(entry),
          SV_EVENT_ID: String(
            entry.kind === 'workflow' ? EVENT_ID_WORKFLOW_FAILED : EVENT_ID_JOB_FAILED,
          ),
        };
        const p = run(env)
          .then((code) => {
            if (code === 0) return;
            if (code === EXIT_UNREGISTERED) {
              if (!saidUnregistered) {
                saidUnregistered = true;
                getFileLogger().debug(
                  'Event log: the "SyncVault" event source is not registered — failed runs are ' +
                    'not written to the Windows event log (the installer or ' +
                    '"syncvault service install" registers it)',
                );
              }
              return;
            }
            getFileLogger().warn('Event log: writing the failed-run entry did not work', {
              runId: entry.runId,
              exitCode: code,
            });
          })
          .catch((err: unknown) => {
            getFileLogger().warn('Event log: writing the failed-run entry did not work', {
              runId: entry.runId,
              err,
            });
          })
          .finally(() => inFlight.delete(p));
        inFlight.add(p);
      } catch (err: unknown) {
        getFileLogger().warn('Event log: failed-run entry skipped', { err });
      }
    },
    async pending(): Promise<void> {
      await Promise.all([...inFlight]);
    },
  };
}

/**
 * Subscribe to the engine's failure events: `job:error` for jobs,
 * `workflow:finished` with status error for workflows (a Sicherung is one).
 * Warnings (withheld deletions, skipped files) and cancels are not written.
 */
export function attachEventLogNotifications(
  engine: SyncEngineService,
  repos: Pick<Repositories, 'jobs' | 'workflows' | 'runs'>,
  writer: EventLogWriter = createEventLogWriter(),
): EventLogWriter {
  engine.on('job:error', ({ jobId, runId, error }) => {
    const row = repos.runs.findById(runId);
    writer.reportFailedRun({
      kind: 'job',
      name: repos.jobs.findById(jobId)?.name ?? jobId,
      runId,
      ...(row?.errorCode ? { errorCode: row.errorCode } : {}),
      message: error,
    });
  });
  engine.on('workflow:finished', ({ workflowId, runId, cancelled, status }) => {
    if (cancelled || status !== RunStatus.Error) return;
    const row = repos.runs.findById(runId);
    writer.reportFailedRun({
      kind: 'workflow',
      name: repos.workflows.findById(workflowId)?.name ?? workflowId,
      runId,
      ...(row?.errorCode ? { errorCode: row.errorCode } : {}),
      message: row?.errorMessage ?? '',
    });
  });
  return writer;
}
