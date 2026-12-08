// ---------------------------------------------------------------------------
// SyncVault — useServiceApi hook
// ---------------------------------------------------------------------------
// Provides typed fetch wrappers for communicating with the SyncVault service
// REST API running on 127.0.0.1:7432.
// ---------------------------------------------------------------------------

import { useCallback, useMemo } from 'react';
import { SERVICE_BASE_URL } from '../../shared/service-endpoint.js';
import type {
  Job,
  Run,
  LogEntry,
  UndoItem,
  UndoListItem,
  UndoOwner,
  ComparePreview,
  OrganizePlan,
  Workflow,
  BackupArtifact,
} from '@syncvault/core';

// ---------------------------------------------------------------------------
// Payload types (subset of Job used for create / update)
// ---------------------------------------------------------------------------

export interface CreateJobPayload {
  name: string;
  description?: string;
  type: Job['type'];
  source: Job['source'];
  destination: Job['destination'];
  triggers: Job['triggers'];
  filters: Job['filters'];
  options: Job['options'];
  enabled?: boolean;
}

export type UpdateJobPayload = Partial<CreateJobPayload>;

/**
 * How a folder stands relative to the FilePathPolicy allowlist.
 *
 * `unknown` is client-side only: the check could not be made (service down,
 * request failed). The caller must treat it as "say nothing" — the check is a
 * courtesy, and the engine enforces the policy either way.
 *
 * `unreachable` (review 2026-11-12 #0): the folder's drive did not reply (a
 * NAS asleep or switched off). The service did not look at the folder at all.
 */
export type PathCheckStatus = 'allowed' | 'not-allowed' | 'denied' | 'unreachable' | 'unknown';

/**
 * Whether the SERVICE process can read and write a folder (SEC-6). In service
 * mode it runs as NT SERVICE\syncvault.exe and reaches only granted folders.
 */
export type PathAccess = 'ok' | 'no-access' | 'missing' | 'unknown';

/** One answer of the check endpoint: the policy verdict and the probe. */
export interface PathCheck {
  status: PathCheckStatus;
  access: PathAccess;
  /**
   * Why a `denied` folder is denied (review 2026-11-12 #52): a network share
   * needs a drive letter, a system folder cannot be used at all.
   */
  reason?: 'network-path' | 'protected';
  /**
   * For a folder that exists: whether the service can list it and create a
   * file in it (review 2026-11-12 #78 — a one-way source only needs to be
   * read). Absent when unknown.
   */
  readable?: boolean;
  writable?: boolean;
  /**
   * WP10 10c: the folder lies on a registered network share. The service
   * judges it by its spelling only and never looks into it outside a run —
   * so there is no access verdict; "Verbindung testen" on the share answers.
   */
  onShare?: boolean;
  /** WP10: a network folder whose share is not registered yet. */
  hint?: 'register-share';
}

/** WP10: a registered network share as the service lists it — never a secret. */
export interface NetworkShareInfo {
  id: string;
  uncRoot: string;
  username: string | null;
  /** False for a row without a stored password (older build, restore). */
  hasPassword: boolean;
  /**
   * Review A4: the password was protected for the hardened service account
   * (false: it must be entered again once the service is hardened). Absent
   * from an older service.
   */
  passwordForService?: boolean;
}

/** The answer of "Verbindung testen" (`POST /api/network-shares/…/test`). */
export type NetworkShareTestResult =
  | 'ok'
  | 'auth-failed'
  | 'unreachable'
  | 'read-only'
  | 'already-connected'
  | 'secret-unreadable'
  | 'credentials-missing';

export interface NetworkShareTestAnswer {
  result: NetworkShareTestResult;
  /** The Windows text or an errno code — technical detail, never a password. */
  detail?: string;
}

export interface NetworkShareCredentials {
  uncRoot: string;
  username: string;
  password: string;
}

/** A job or workflow referencing a local path inside a given allowed root. */
/** One entry of a batch restore: restored, or the service's reason code. */
export interface UndoRestoreResult {
  id: string;
  ok: boolean;
  code?: string;
}

/** One page of undo entries plus the totals over all of them. */
/**
 * One row of the Undo page. The extra fields come from the service
 * (`UndoListItem`, review 2026-11-12 #55/#57) and are missing in older or
 * mocked answers.
 */
export type UndoPageItem = UndoItem & Partial<Omit<UndoListItem, keyof UndoItem>>;

export interface UndoItemsPage {
  items: UndoPageItem[];
  /** Number of undo entries in all. */
  total: number;
  /** Bytes held by all undo entries. */
  totalSize: number;
}

export interface AllowedRootEntity {
  id: string;
  name: string;
  kind: 'job' | 'workflow';
}

/** Per allowed root, the jobs and workflows that would break if it is removed. */
export interface AllowedRootUsage {
  root: string;
  entities: AllowedRootEntity[];
}

/** 0.10.4 §C.1: the work folder packed backups are built in. */
export interface BackupStagingInfo {
  /** The folder the user chose, or `null` while the default applies. */
  stored: string | null;
  /** Where the next packed backup is built. */
  effective: string;
  /** This mode's default (embedded `C:\temp` / `/tmp`, service `<data dir>\staging`). */
  defaultPath: string;
}

function isBackupStagingInfo(value: unknown): value is BackupStagingInfo {
  if (typeof value !== 'object' || value === null) return false;
  const v: Record<string, unknown> = { ...value };
  return (
    (v['stored'] === null || typeof v['stored'] === 'string') &&
    typeof v['effective'] === 'string' &&
    typeof v['defaultPath'] === 'string'
  );
}

export interface CreateWorkflowPayload {
  name: string;
  description?: string;
  steps: Array<{
    id: string;
    type: string;
    config: Record<string, unknown>;
    retryCount: number;
    retryDelayMs: number;
  }>;
  edges: Array<{
    id: string;
    from: string;
    to: string;
    condition: 'always' | 'on-success' | 'on-failure';
    trigger?: { type: string; cron?: string; debounceMs?: number };
  }>;
  triggers: Job['triggers'];
  enabled?: boolean;
}

export type UpdateWorkflowPayload = Partial<CreateWorkflowPayload>;

export interface FetchRunsOptions {
  jobId?: string;
  limit?: number;
  offset?: number;
  status?: string;
  from?: number;
  to?: number;
}

export interface BackupListItem {
  backupDir: string;
  createdAt: string;
  sizeBytes: number;
  manifest: {
    appVersion: string;
    reason: string;
    schemaVersion: number;
    /** #151: for a pre-update snapshot, the version the update installed. */
    targetVersion?: string;
  } | null;
}

/**
 * One row of a Sicherung workflow's backup history — the `backup_artifacts`
 * ledger row plus the request-time `exists` flag. Not to be confused with
 * `BackupListItem` above, which lists SyncVault's own config-DB backups
 * (`GET /api/backup`); this is the *user's* backup artifacts produced by a
 * Sicherung job (`GET /api/workflows/:id/backups`).
 */
export type WorkflowBackupEntry = BackupArtifact & { exists: boolean | null };

/** #98: what `POST /api/workflows/:id/backups/:artifactId/verify` answers. */
export type BackupVerifyResult = 'match' | 'mismatch' | 'size-mismatch' | 'missing';

/**
 * E-mail notification config as returned by `GET /api/settings/email`
 * (redacted: `smtp_pass` is `'***'` when one is stored, never the secret).
 * `null` while nothing is configured.
 */
export interface EmailConfigView {
  smtp_host?: string;
  smtp_port?: number;
  smtp_user?: string;
  smtp_pass?: string;
  smtp_from?: string;
  /** True only when the From address is stored, not derived from the user (#74). */
  smtp_from_stored?: boolean;
  notification_email?: string;
  smtp_secure?: boolean;
  /** `false`: the server takes mail without login (#75). */
  smtp_auth?: boolean;
  /** Login is on and no password is stored — nothing is sent (#72). */
  passwordMissing?: boolean;
  /** Everything needed to send is stored. */
  complete?: boolean;
  enabled?: boolean;
  mode?: EmailNotificationMode;
}

/**
 * Which finished runs are mailed: `failures` (errors and Warning runs — the
 * service default) or `all` (successes too). Mirrors the service's
 * `EMAIL_NOTIFICATION_MODES`.
 */
export type EmailNotificationMode = 'failures' | 'all';

/**
 * Body of `PUT /api/settings/email`. Omit `smtp_pass` to keep the stored one.
 * With `smtp_auth: false` there is no user or password, and `smtp_from` is
 * required.
 */
export interface EmailConfigInput {
  smtp_host: string;
  smtp_port: number;
  smtp_user?: string;
  smtp_auth?: boolean;
  smtp_pass?: string;
  smtp_from?: string;
  notification_email: string;
  smtp_secure?: boolean;
  enabled?: boolean;
  mode?: EmailNotificationMode;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

// H-1: the bind address, never `localhost` (::1 first on Windows).
const BASE_URL = SERVICE_BASE_URL;

export class ServiceApiError extends Error {
  /** The service's stable `code` from a JSON error body, when it sent one. */
  readonly code: string | undefined;
  /** The parsed JSON error body (e.g. `overlap` for `nested-sync-roots`). */
  readonly body: Record<string, unknown> | undefined;

  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'ServiceApiError';
    let body: unknown;
    try {
      body = JSON.parse(message);
    } catch {
      body = undefined;
    }
    this.body =
      body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : undefined;
    this.code = typeof this.body?.['code'] === 'string' ? this.body['code'] : undefined;
  }
}

/**
 * How long a request waits for the token. The main process holds the answer
 * while the service starts (15 s) and, in service mode, while the listener
 * proves its identity (5 s); this bound only catches a call that never comes
 * back at all.
 */
const TOKEN_WAIT_MS = 25_000;

/**
 * How long a READ may stay unanswered. A listener that accepts the connection
 * and then says nothing (a service that is shutting down, a blocked event
 * loop, a foreign program on the port) left pages on their spinner for good —
 * no error, no "Retry" (Review 2026-11-12 #29).
 *
 * Only reads: aborting a request that changes data would show an error for
 * work the service goes on doing. The comparison is a read that walks both
 * folders and takes as long as it takes — it opts out.
 */
const READ_TIMEOUT_MS = 30_000;

interface RequestOptions {
  /** Overrides the default: a number of ms, or `null` for no limit. */
  timeoutMs?: number | null;
  /** The caller's own cancel (e.g. the page was left). */
  signal?: AbortSignal;
}

async function getAuthToken(): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Fail closed: without an answer the request goes out without a token.
    const gaveUp = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), TOKEN_WAIT_MS);
    });
    const token = Promise.resolve(window.syncvault?.service?.getAuthToken?.()).then(
      (value) => value ?? null,
    );
    return await Promise.race([token, gaveUp]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function timeoutError(): ServiceApiError {
  return new ServiceApiError(JSON.stringify({ code: 'timeout', error: 'Request timed out' }), 0);
}

/**
 * The response body as the service sent it, envelope included (`undefined`
 * for 204). For the few callers that need more than `data` — the paging
 * totals of a list, for one.
 */
async function requestRaw(
  path: string,
  init?: RequestInit,
  options?: RequestOptions,
): Promise<unknown> {
  const url = `${BASE_URL}${path}`;
  const headers: Record<string, string> = { ...(init?.headers as Record<string, string>) };
  if (init?.body) {
    headers['Content-Type'] = 'application/json';
  }
  const token = await getAuthToken();
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const isRead = (init?.method ?? 'GET').toUpperCase() === 'GET';
  const timeoutMs =
    options?.timeoutMs !== undefined ? options.timeoutMs : isRead ? READ_TIMEOUT_MS : null;
  const controller = new AbortController();
  let timedOut = false;
  const timer =
    timeoutMs === null
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);

  try {
    const response = await fetch(url, {
      ...init,
      headers,
      signal:
        options?.signal === undefined
          ? controller.signal
          : AbortSignal.any([controller.signal, options.signal]),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => 'Unknown error');
      throw new ServiceApiError(text, response.status);
    }

    // For 204 No Content responses
    if (response.status === 204) {
      return undefined;
    }

    return (await response.json()) as unknown;
  } catch (err) {
    // The abort surfaces as an AbortError from fetch or from the body read;
    // callers get the stable code instead.
    if (timedOut) throw timeoutError();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Options of `fetchRunDetails`. */
export interface RunDetailsOptions {
  limit?: number;
  offset?: number;
  /** Review 2026-11-12 #59: only these log levels, e.g. ['warn', 'error']. */
  levels?: readonly string[];
}

/** A run with one page of its log rows and, when the service sends them, the totals. */
export type RunDetails = Run & { logs: LogEntry[]; total?: number; problemCount?: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** The run-detail body (enveloped or bare) as RunDetails. */
function toRunDetails(body: unknown): RunDetails {
  const data = isRecord(body) && 'data' in body && isRecord(body['data']) ? body['data'] : body;
  // The service's run shape; the totals are read field by field below.
  const details = { ...(data as RunDetails) };
  const pagination = isRecord(body) && isRecord(body['pagination']) ? body['pagination'] : null;
  if (pagination && typeof pagination['total'] === 'number') details.total = pagination['total'];
  if (isRecord(body) && typeof body['problemCount'] === 'number') {
    details.problemCount = body['problemCount'];
  }
  return details;
}

async function request<T>(path: string, init?: RequestInit, options?: RequestOptions): Promise<T> {
  const json = await requestRaw(path, init, options);
  // The API wraps responses in { data: ... } — unwrap automatically
  if (json && typeof json === 'object' && 'data' in json && !('kind' in json)) {
    return json.data as T;
  }
  return json as T;
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export interface ServiceApi {
  /** Fetch all jobs. */
  fetchJobs: () => Promise<Job[]>;
  /** Create a new job. */
  createJob: (data: CreateJobPayload) => Promise<Job>;
  /** Update an existing job. */
  updateJob: (id: string, data: UpdateJobPayload) => Promise<Job>;
  /** Delete a job by ID. */
  /** `keepUndo`: keep the Undo copies (a cross-kind builder save, #46 follow-up). */
  deleteJob: (id: string, opts?: { keepUndo?: boolean }) => Promise<void>;
  /** Trigger a manual run for a job. Returns the new run ID. */
  runJob: (id: string) => Promise<{ runId: string }>;
  /** Cancel a running job. Backend returns { cancelled: true } but value is unused. */
  cancelJob: (id: string) => Promise<void>;
  /** Pause a running job. */
  pauseJob: (id: string) => Promise<void>;
  /** Resume a paused job. */
  resumeJob: (id: string) => Promise<{ runId: string }>;
  /** Fetch run history with optional filters. */
  fetchRuns: (options?: FetchRunsOptions) => Promise<Run[]>;
  /** The newest run of every job and Sicherung, however old (0.10.4). */
  fetchLatestRuns: () => Promise<Run[]>;
  /**
   * Fetch a single run with a page of its log entries (H3: paginated). #59:
   * `levels` keeps only those rows; `total` counts the (filtered) rows and
   * `problemCount` the run's warnings and errors, when the service says.
   */
  fetchRunDetails: (runId: string, options?: RunDetailsOptions) => Promise<RunDetails>;
  /** Fetch a single job by ID. */
  fetchJob: (id: string) => Promise<Job>;
  /** Fetch application settings. */
  fetchSettings: () => Promise<Record<string, string>>;
  /** Update application settings (partial merge). */
  updateSettings: (data: Record<string, string>) => Promise<void>;
  /** APP-9: e-mail notification config (redacted). */
  fetchEmailConfig: () => Promise<EmailConfigView | null>;
  /** APP-9: save the e-mail config via its dedicated route (secret-safe). */
  saveEmailConfig: (config: EmailConfigInput) => Promise<void>;
  /** Review 2026-11-12 #50: switch mails off; the stored fields stay. */
  disableEmail: () => Promise<void>;
  /** Review 2026-11-12 #54: the language of the mails (service-wide). */
  setEmailLanguage: (language: string) => Promise<void>;
  /** APP-9: send a test e-mail with the stored config. */
  testEmail: () => Promise<{ success: boolean; error?: string; code?: string }>;
  /** The folders SyncVault is allowed to read and write (effective list). */
  fetchAllowedRoots: () => Promise<string[]>;
  /**
   * Replace the allowlist. This is a REPLACE, not an append — callers must
   * send the full list or the user silently loses the roots they had.
   */
  saveAllowedRoots: (roots: string[]) => Promise<void>;
  /**
   * Classify one folder against the policy AND whether the service itself can
   * reach it, from one request. Never throws; see PathCheckStatus/PathAccess.
   */
  checkPath: (path: string) => Promise<PathCheck>;
  /** Classify one folder against the policy. Never throws; see PathCheckStatus. */
  checkPathAllowed: (path: string) => Promise<PathCheckStatus>;
  /** Per allowed root, the jobs and workflows that reference a path inside it. */
  fetchAllowedRootsUsage: () => Promise<AllowedRootUsage[]>;
  /** WP10: the registered network shares, and whether this platform has them. */
  fetchNetworkShares: () => Promise<{ shares: NetworkShareInfo[]; supported: boolean }>;
  /** WP10: register a share (user + password mandatory). Throws ServiceApiError. */
  createNetworkShare: (creds: NetworkShareCredentials) => Promise<NetworkShareInfo>;
  /** WP10: change user and/or password of a share. Throws ServiceApiError. */
  updateNetworkShare: (
    id: string,
    change: { username?: string; password?: string },
  ) => Promise<NetworkShareInfo>;
  /** WP10: unregister (409 `share-in-use` with `usedBy`). Throws ServiceApiError. */
  deleteNetworkShare: (id: string) => Promise<void>;
  /** WP10: connect, list, probe — as the engine's account. Throws ServiceApiError. */
  testNetworkShare: (id: string) => Promise<NetworkShareTestAnswer>;
  /** WP10: the same for values not saved yet. Throws ServiceApiError. */
  testUnsavedNetworkShare: (creds: NetworkShareCredentials) => Promise<NetworkShareTestAnswer>;
  /** 0.10.4 §C.1: the work folder for archives (stored, effective, default). */
  fetchBackupStaging: () => Promise<BackupStagingInfo>;
  /**
   * Set the work folder; `null` returns to the default. The service validates
   * and throws `ServiceApiError` with a `code` on refusal.
   */
  saveBackupStaging: (path: string | null) => Promise<void>;
  /**
   * Review 2026-11-12 #10: what the next run of a sync job would do, read-only
   * (bounded list + totals). `signal` stops the comparison on the service.
   */
  fetchComparePreview: (jobId: string, signal?: AbortSignal) => Promise<ComparePreview>;
  /** Fetch undo/restore items, optionally paginated (UI-01). */
  fetchUndoItems: (options?: { limit?: number; offset?: number }) => Promise<UndoItem[]>;
  /**
   * One page of undo entries, newest first, with the number and the size of
   * ALL entries (review 2026-11-12 #14).
   */
  /**
   * One page of the Undo list; `q` keeps the entries whose path contains it,
   * `jobId` those of one job or workflow (#57).
   */
  fetchUndoPage: (options: {
    limit: number;
    offset: number;
    q?: string;
    jobId?: string;
  }) => Promise<UndoItemsPage>;
  /** The jobs and workflows that own undo entries, for the owner filter (#57). */
  fetchUndoOwners: () => Promise<UndoOwner[]>;
  /** Restore a single undo item by ID. */
  restoreUndoItem: (id: string) => Promise<void>;
  /**
   * Restore several undo entries in ONE request (review 2026-11-12 #81). The
   * service restores them newest first and answers per entry with a code.
   */
  restoreUndoItems: (ids: string[]) => Promise<UndoRestoreResult[]>;
  /** Fetch a photo organize plan for a source directory. */
  fetchPhotoSyncPlan: (
    sourceDir: string,
    pattern: string,
    destDir: string,
  ) => Promise<OrganizePlan>;
  /**
   * FS2 (audit v0.4.2): apply a previously-computed OrganizePlan on disk.
   * Returns a result summary with per-file success/failure.
   */
  /** Never overwrites (review 2026-11-12 #148): an existing target is skipped. */
  executePhotoSyncMoves: (moves: Array<{ from: string; to: string }>) => Promise<{
    total: number;
    copied: number;
    skipped: number;
    failed: number;
    results: Array<{ from: string; to: string; ok: boolean; error?: string }>;
  }>;
  /** Fetch a single workflow by ID. */
  fetchWorkflow: (id: string) => Promise<Workflow>;
  /** Fetch all workflows. */
  fetchWorkflows: () => Promise<Workflow[]>;
  /** Create a new workflow. */
  createWorkflow: (data: CreateWorkflowPayload) => Promise<Workflow>;
  /** Update an existing workflow. */
  updateWorkflow: (id: string, data: UpdateWorkflowPayload) => Promise<Workflow>;
  /** Delete a workflow by ID. */
  /** `keepUndo`: keep the Undo copies (a cross-kind builder save, #46 follow-up). */
  deleteWorkflow: (id: string, opts?: { keepUndo?: boolean }) => Promise<void>;
  /** Trigger a manual run for a workflow. */
  runWorkflow: (id: string) => Promise<{ runId: string }>;
  /**
   * Fetch a Sicherung workflow's backup history (the `backup_artifacts`
   * ledger), newest first — the answer to "which backups do I have?". NOT
   * the answer to "did last night's run fail": a failed run creates no
   * artifact and leaves no row here. That is the run history's job, where
   * every Sicherung run has a row since 0.10.4 (`fetchRuns`).
   */
  fetchWorkflowBackups: (workflowId: string) => Promise<WorkflowBackupEntry[]>;
  /**
   * Review 2026-11-12 #98: re-hash one recorded archive and compare it with
   * the SHA-256 the Sicherung stored when it wrote it.
   */
  verifyWorkflowBackup: (workflowId: string, artifactId: string) => Promise<BackupVerifyResult>;
  /**
   * Review 2026-11-12 (2) #164: whether this machine can write a 7z
   * Sicherung (the service looks for 7-Zip as a run does).
   */
  fetchBackupCapabilities: () => Promise<{ sevenZip: boolean }>;
  /** Fetch full AI provider status. */
  fetchOllamaStatus: () => Promise<{
    running: boolean;
    models: string[];
    backend: 'ollama' | 'anthropic' | 'openai' | 'mistral' | 'gemini' | 'custom';
    ollamaModel: string;
    /** #177: the configured Ollama model is installed (false while Ollama is down). */
    modelInstalled?: boolean;
    anthropicKeySet: boolean;
    anthropicModel: string;
    configured: boolean;
    availableAnthropicModels: string[];
    openaiKeySet: boolean;
    openaiModel: string;
    mistralKeySet: boolean;
    mistralModel: string;
    geminiKeySet: boolean;
    geminiModel: string;
    customUrl: string;
    customKeySet: boolean;
    customModel: string;
  }>;
  /** Start an async Ollama model download. Returns a pullId for polling. */
  startOllamaPull: (model: string) => Promise<{ pullId: string }>;
  /** Poll download progress by pullId. */
  getPullStatus: (pullId: string) => Promise<{
    model: string;
    status: string;
    percent: number;
    done: boolean;
    error?: string;
  }>;
  /** Cancel an in-progress download. */
  cancelOllamaPull: (pullId: string) => Promise<void>;
  /** Chat via local Ollama. */
  ollamaChat: (
    messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>,
    model?: string,
  ) => Promise<string>;
  /** Unified chat — routes to the configured backend. */
  providerChat: (
    messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>,
  ) => Promise<string>;
  /** Chat via Anthropic API (direct). */
  anthropicChat: (
    messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>,
    model?: string,
  ) => Promise<string>;
  /** Test any provider connection. */
  testProvider: (opts: {
    provider: 'ollama' | 'anthropic' | 'openai' | 'mistral' | 'gemini' | 'custom';
    apiKey?: string;
    baseUrl?: string;
    model?: string;
  }) => Promise<{ valid: boolean }>;
  /** Save AI settings (all providers, keys are encrypted server-side). */
  updateAiSettings: (settings: {
    backend?: 'ollama' | 'anthropic' | 'openai' | 'mistral' | 'gemini' | 'custom';
    ollamaModel?: string;
    anthropicKey?: string;
    anthropicModel?: string;
    openaiKey?: string;
    openaiModel?: string;
    mistralKey?: string;
    mistralModel?: string;
    geminiKey?: string;
    geminiModel?: string;
    customUrl?: string;
    customKey?: string;
    customModel?: string;
  }) => Promise<void>;
  /** Create a new backup of SyncVault data. */
  createBackup: (destDir?: string) => Promise<{ backupDir: string; sizeBytes: number }>;
  /** List all available backups. */
  listBackups: () => Promise<BackupListItem[]>;
  /** Review 2026-11-12 #151: delete one listed snapshot. */
  deleteBackup: (backupDir: string) => Promise<void>;
}

/**
 * Custom hook that returns a stable set of API functions for communicating
 * with the SyncVault background service.
 *
 * All functions throw `ServiceApiError` when the service responds with a
 * non-OK status, or the native `TypeError` when the service is unreachable.
 */
export function useServiceApi(): ServiceApi {
  // -- Jobs -----------------------------------------------------------------

  const fetchJobs = useCallback((): Promise<Job[]> => {
    return request<Job[]>('/api/jobs');
  }, []);

  const fetchJob = useCallback((id: string): Promise<Job> => {
    return request<Job>(`/api/jobs/${encodeURIComponent(id)}`);
  }, []);

  const createJob = useCallback((data: CreateJobPayload): Promise<Job> => {
    return request<Job>('/api/jobs', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }, []);

  const updateJob = useCallback((id: string, data: UpdateJobPayload): Promise<Job> => {
    return request<Job>(`/api/jobs/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }, []);

  const deleteJob = useCallback((id: string, opts?: { keepUndo?: boolean }): Promise<void> => {
    const query = opts?.keepUndo === true ? '?keepUndo=true' : '';
    return request<void>(`/api/jobs/${encodeURIComponent(id)}${query}`, {
      method: 'DELETE',
    });
  }, []);

  const runJob = useCallback((id: string): Promise<{ runId: string }> => {
    return request<{ runId: string }>(`/api/jobs/${encodeURIComponent(id)}/run`, {
      method: 'POST',
    });
  }, []);

  const cancelJob = useCallback((id: string): Promise<void> => {
    return request<void>(`/api/jobs/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
    });
  }, []);

  const pauseJob = useCallback((id: string): Promise<void> => {
    return request<void>(`/api/jobs/${encodeURIComponent(id)}/pause`, {
      method: 'POST',
    });
  }, []);

  const resumeJob = useCallback((id: string): Promise<{ runId: string }> => {
    return request<{ runId: string }>(`/api/jobs/${encodeURIComponent(id)}/resume`, {
      method: 'POST',
    });
  }, []);

  // -- Runs -----------------------------------------------------------------

  const fetchRuns = useCallback((options?: FetchRunsOptions): Promise<Run[]> => {
    // Only `limit` and `offset` are supported by the backend GET /api/runs.
    // Other filters (jobId, status, from, to) are applied client-side in LogsPage.
    const params = new URLSearchParams();
    if (options?.limit !== undefined) params.set('limit', String(options.limit));
    if (options?.offset !== undefined) params.set('offset', String(options.offset));

    const qs = params.toString();
    return request<Run[]>(`/api/runs${qs ? `?${qs}` : ''}`);
  }, []);

  const fetchLatestRuns = useCallback((): Promise<Run[]> => {
    return request<Run[]>('/api/runs/latest');
  }, []);

  const fetchRunDetails = useCallback(
    async (runId: string, options?: RunDetailsOptions): Promise<RunDetails> => {
      // H3 (perf audit 2026-05): the run-detail logs are paginated server-side
      // (clamped to 200). Pass through the requested page.
      const params = new URLSearchParams();
      if (options?.limit !== undefined) params.set('limit', String(options.limit));
      if (options?.offset !== undefined) params.set('offset', String(options.offset));
      if (options?.levels !== undefined && options.levels.length > 0) {
        params.set('level', options.levels.join(','));
      }
      const qs = params.toString();
      // #59: raw, so the paging totals are not dropped with the envelope.
      const body = await requestRaw(`/api/runs/${encodeURIComponent(runId)}${qs ? `?${qs}` : ''}`);
      return toRunDetails(body);
    },
    [],
  );

  // -- Settings -------------------------------------------------------------

  const fetchSettings = useCallback((): Promise<Record<string, string>> => {
    return request<Record<string, string>>('/api/settings');
  }, []);

  const updateSettings = useCallback((data: Record<string, string>): Promise<void> => {
    return request<void>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }, []);

  // -- E-mail notifications (APP-9) -----------------------------------------
  // Dedicated routes: the SMTP password must never travel through the
  // generic `PUT /api/settings`, which stores whatever it receives in plain
  // text under arbitrary keys.

  const fetchEmailConfig = useCallback(
    (): Promise<EmailConfigView | null> => request<EmailConfigView | null>('/api/settings/email'),
    [],
  );

  const saveEmailConfig = useCallback(async (config: EmailConfigInput): Promise<void> => {
    await request<unknown>('/api/settings/email', {
      method: 'PUT',
      body: JSON.stringify(config),
    });
  }, []);

  const disableEmail = useCallback(async (): Promise<void> => {
    await request<unknown>('/api/settings/email/enabled', {
      method: 'PUT',
      body: JSON.stringify({ enabled: false }),
    });
  }, []);

  const setEmailLanguage = useCallback(async (language: string): Promise<void> => {
    await request<unknown>('/api/settings/email/language', {
      method: 'PUT',
      body: JSON.stringify({ language }),
    });
  }, []);

  const testEmail = useCallback(
    (): Promise<{ success: boolean; error?: string; code?: string }> =>
      request<{ success: boolean; error?: string; code?: string }>('/api/settings/test-email', {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    [],
  );

  // -- Allowed roots (FilePathPolicy) ---------------------------------------

  const fetchAllowedRoots = useCallback((): Promise<string[]> => {
    return request<string[]>('/api/settings/allowed-roots');
  }, []);

  const saveAllowedRoots = useCallback((roots: string[]): Promise<void> => {
    return request<void>('/api/settings/allowed-roots', {
      method: 'PUT',
      body: JSON.stringify({ roots }),
    });
  }, []);

  const checkPath = useCallback(async (p: string): Promise<PathCheck> => {
    try {
      const data = await request<{
        status?: unknown;
        access?: unknown;
        reason?: unknown;
        readable?: unknown;
        writable?: unknown;
        onShare?: unknown;
        hint?: unknown;
      }>('/api/settings/allowed-roots/check', {
        method: 'POST',
        body: JSON.stringify({ path: p }),
      });
      // Anything the client does not recognise is "we do not know", never a
      // warning: an unexpected response shape must not flag a good folder.
      const status: PathCheckStatus =
        data?.status === 'allowed' ||
        data?.status === 'not-allowed' ||
        data?.status === 'denied' ||
        data?.status === 'unreachable'
          ? data.status
          : 'unknown';
      const access: PathAccess =
        data?.access === 'ok' || data?.access === 'no-access' || data?.access === 'missing'
          ? data.access
          : 'unknown';
      const reason =
        status === 'denied' && (data?.reason === 'network-path' || data?.reason === 'protected')
          ? data.reason
          : undefined;
      return {
        status,
        access,
        ...(reason === undefined ? {} : { reason }),
        ...(typeof data?.readable === 'boolean' ? { readable: data.readable } : {}),
        ...(typeof data?.writable === 'boolean' ? { writable: data.writable } : {}),
        ...(data?.onShare === true ? { onShare: true } : {}),
        ...(data?.hint === 'register-share' ? { hint: 'register-share' as const } : {}),
      };
    } catch {
      // Deliberately swallowed. This drives an advisory hint next to a folder
      // field; a failed check must not stop the user from picking a folder or
      // pop an error at them. The sync engine still enforces the policy.
      return { status: 'unknown', access: 'unknown' };
    }
  }, []);

  const checkPathAllowed = useCallback(
    async (p: string): Promise<PathCheckStatus> => (await checkPath(p)).status,
    [checkPath],
  );

  const fetchAllowedRootsUsage = useCallback((): Promise<AllowedRootUsage[]> => {
    return request<AllowedRootUsage[]>('/api/settings/allowed-roots/usage');
  }, []);

  // -- Network shares (WP10) -------------------------------------------------

  const fetchNetworkShares = useCallback(async (): Promise<{
    shares: NetworkShareInfo[];
    supported: boolean;
  }> => {
    // `supported` sits next to `data`, so the envelope is read whole.
    const body = (await requestRaw('/api/network-shares')) as
      { data?: unknown; supported?: unknown } | undefined;
    const shares = Array.isArray(body?.data) ? (body.data as NetworkShareInfo[]) : [];
    return { shares, supported: body?.supported === true };
  }, []);

  const createNetworkShare = useCallback(
    (creds: NetworkShareCredentials): Promise<NetworkShareInfo> =>
      request<NetworkShareInfo>('/api/network-shares', {
        method: 'POST',
        body: JSON.stringify(creds),
      }),
    [],
  );

  const updateNetworkShare = useCallback(
    (id: string, change: { username?: string; password?: string }): Promise<NetworkShareInfo> =>
      request<NetworkShareInfo>(`/api/network-shares/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(change),
      }),
    [],
  );

  const deleteNetworkShare = useCallback(async (id: string): Promise<void> => {
    await request<unknown>(`/api/network-shares/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }, []);

  // Connecting a share may take up to the service's 45 s connect timeout.
  const testNetworkShare = useCallback(
    (id: string): Promise<NetworkShareTestAnswer> =>
      request<NetworkShareTestAnswer>(
        `/api/network-shares/${encodeURIComponent(id)}/test`,
        { method: 'POST' },
        { timeoutMs: null },
      ),
    [],
  );

  const testUnsavedNetworkShare = useCallback(
    (creds: NetworkShareCredentials): Promise<NetworkShareTestAnswer> =>
      request<NetworkShareTestAnswer>(
        '/api/network-shares/test',
        { method: 'POST', body: JSON.stringify(creds) },
        { timeoutMs: null },
      ),
    [],
  );

  // -- Work folder for archives (0.10.4 §C.1) --------------------------------

  const fetchBackupStaging = useCallback(async (): Promise<BackupStagingInfo> => {
    const data = await request<unknown>('/api/settings/backup-staging');
    if (!isBackupStagingInfo(data)) {
      throw new Error('Unexpected response from /api/settings/backup-staging');
    }
    return data;
  }, []);

  const saveBackupStaging = useCallback((p: string | null): Promise<void> => {
    return request<void>('/api/settings/backup-staging', {
      method: 'PUT',
      body: JSON.stringify({ path: p }),
    });
  }, []);

  // -- Compare / Diff -------------------------------------------------------

  const fetchComparePreview = useCallback(
    (jobId: string, signal?: AbortSignal): Promise<ComparePreview> =>
      // Walks both folders: no read timeout here, the service has its own
      // limit. Leaving the page aborts the request, and the service stops
      // its scan when the connection closes.
      request<ComparePreview>(`/api/jobs/${encodeURIComponent(jobId)}/compare`, undefined, {
        timeoutMs: null,
        ...(signal === undefined ? {} : { signal }),
      }),
    [],
  );

  // -- Undo / Restore -------------------------------------------------------

  const fetchUndoItems = useCallback(
    (options?: { limit?: number; offset?: number }): Promise<UndoItem[]> => {
      const params = new URLSearchParams();
      if (options?.limit !== undefined) params.set('limit', String(options.limit));
      if (options?.offset !== undefined) params.set('offset', String(options.offset));
      const qs = params.toString();
      return request<UndoItem[]>(`/api/undo${qs ? `?${qs}` : ''}`);
    },
    [],
  );

  const fetchUndoPage = useCallback(
    async (options: {
      limit: number;
      offset: number;
      q?: string;
      jobId?: string;
    }): Promise<UndoItemsPage> => {
      const params = new URLSearchParams({
        limit: String(options.limit),
        offset: String(options.offset),
      });
      const q = options.q?.trim() ?? '';
      if (q !== '') params.set('q', q);
      if (options.jobId !== undefined && options.jobId !== '') params.set('jobId', options.jobId);
      const json = await requestRaw(`/api/undo?${params.toString()}`);
      const body = typeof json === 'object' && json !== null ? json : {};
      // A bare array (no envelope, as the showcase mock answers) is the page.
      const data = Array.isArray(body)
        ? (body as UndoPageItem[])
        : 'data' in body && Array.isArray(body.data)
          ? (body.data as UndoPageItem[])
          : [];
      const pagination =
        'pagination' in body && typeof body.pagination === 'object' && body.pagination !== null
          ? body.pagination
          : {};
      const total =
        'total' in pagination && typeof pagination.total === 'number'
          ? pagination.total
          : data.length;
      const totalSize =
        'totalSize' in pagination && typeof pagination.totalSize === 'number'
          ? pagination.totalSize
          : data.reduce((sum, item) => sum + item.size, 0);
      return { items: data, total, totalSize };
    },
    [],
  );

  const fetchUndoOwners = useCallback(async (): Promise<UndoOwner[]> => {
    const data = await request<unknown>('/api/undo/owners');
    if (!Array.isArray(data)) return [];
    return data.flatMap((o: unknown): UndoOwner[] =>
      typeof o === 'object' &&
      o !== null &&
      'id' in o &&
      typeof o.id === 'string' &&
      'name' in o &&
      typeof o.name === 'string' &&
      'count' in o &&
      typeof o.count === 'number'
        ? [{ id: o.id, name: o.name, count: o.count }]
        : [],
    );
  }, []);

  const restoreUndoItems = useCallback(async (ids: string[]): Promise<UndoRestoreResult[]> => {
    const data = await request<{ results?: unknown }>('/api/undo/restore', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
    const results = Array.isArray(data?.results) ? data.results : [];
    return results.flatMap((r: unknown): UndoRestoreResult[] => {
      if (typeof r !== 'object' || r === null || !('id' in r) || typeof r.id !== 'string') {
        return [];
      }
      const ok = 'ok' in r && r.ok === true;
      const code = 'code' in r && typeof r.code === 'string' ? r.code : undefined;
      return [{ id: r.id, ok, ...(code === undefined ? {} : { code }) }];
    });
  }, []);

  const restoreUndoItem = useCallback((id: string): Promise<void> => {
    return request<void>(`/api/undo/${encodeURIComponent(id)}/restore`, {
      method: 'POST',
    });
  }, []);

  // -- Photo Sync -----------------------------------------------------------

  const fetchPhotoSyncPlan = useCallback(
    (sourceDir: string, pattern: string, destDir: string): Promise<OrganizePlan> => {
      return request<OrganizePlan>('/api/photo-sync/plan', {
        method: 'POST',
        body: JSON.stringify({ sourceDir, pattern, destDir }),
      });
    },
    [],
  );

  const executePhotoSyncMoves = useCallback(
    (
      moves: Array<{ from: string; to: string }>,
    ): Promise<{
      total: number;
      copied: number;
      skipped: number;
      failed: number;
      results: Array<{ from: string; to: string; ok: boolean; error?: string }>;
    }> => {
      return request('/api/photo-sync/execute', {
        method: 'POST',
        body: JSON.stringify({ moves }),
      });
    },
    [],
  );

  // -- Workflows ------------------------------------------------------------

  const fetchWorkflow = useCallback((id: string): Promise<Workflow> => {
    return request<Workflow>(`/api/workflows/${encodeURIComponent(id)}`);
  }, []);

  const fetchWorkflows = useCallback((): Promise<Workflow[]> => {
    return request<Workflow[]>('/api/workflows');
  }, []);

  const createWorkflow = useCallback((data: CreateWorkflowPayload): Promise<Workflow> => {
    return request<Workflow>('/api/workflows', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }, []);

  const updateWorkflow = useCallback(
    (id: string, data: UpdateWorkflowPayload): Promise<Workflow> => {
      return request<Workflow>(`/api/workflows/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(data),
      });
    },
    [],
  );

  const deleteWorkflow = useCallback((id: string, opts?: { keepUndo?: boolean }): Promise<void> => {
    const query = opts?.keepUndo === true ? '?keepUndo=true' : '';
    return request<void>(`/api/workflows/${encodeURIComponent(id)}${query}`, {
      method: 'DELETE',
    });
  }, []);

  const runWorkflow = useCallback((id: string): Promise<{ runId: string }> => {
    return request<{ runId: string }>(`/api/workflows/${encodeURIComponent(id)}/run`, {
      method: 'POST',
    });
  }, []);

  const fetchBackupCapabilities = useCallback((): Promise<{ sevenZip: boolean }> => {
    return request<{ sevenZip: boolean }>('/api/backup/capabilities');
  }, []);

  const fetchWorkflowBackups = useCallback((workflowId: string): Promise<WorkflowBackupEntry[]> => {
    return request<WorkflowBackupEntry[]>(
      `/api/workflows/${encodeURIComponent(workflowId)}/backups`,
    );
  }, []);

  const verifyWorkflowBackup = useCallback(
    (workflowId: string, artifactId: string): Promise<BackupVerifyResult> =>
      request<{ result: BackupVerifyResult }>(
        `/api/workflows/${encodeURIComponent(workflowId)}/backups/${encodeURIComponent(artifactId)}/verify`,
        { method: 'POST' },
      ).then((res) => res.result),
    [],
  );

  // -- AI / Providers -------------------------------------------------------

  const fetchOllamaStatus = useCallback(() => {
    return request<{
      running: boolean;
      models: string[];
      backend: 'ollama' | 'anthropic' | 'openai' | 'mistral' | 'gemini' | 'custom';
      ollamaModel: string;
      modelInstalled?: boolean;
      anthropicKeySet: boolean;
      anthropicModel: string;
      configured: boolean;
      availableAnthropicModels: string[];
      openaiKeySet: boolean;
      openaiModel: string;
      mistralKeySet: boolean;
      mistralModel: string;
      geminiKeySet: boolean;
      geminiModel: string;
      customUrl: string;
      customKeySet: boolean;
      customModel: string;
    }>('/api/ai/ollama/status');
  }, []);

  const startOllamaPull = useCallback((model: string): Promise<{ pullId: string }> => {
    return request('/api/ai/ollama/pull/start', {
      method: 'POST',
      body: JSON.stringify({ model }),
    });
  }, []);

  const getPullStatus = useCallback(
    (
      pullId: string,
    ): Promise<{
      model: string;
      status: string;
      percent: number;
      done: boolean;
      error?: string;
    }> => {
      return request(`/api/ai/ollama/pull/${encodeURIComponent(pullId)}`);
    },
    [],
  );

  const cancelOllamaPull = useCallback((pullId: string): Promise<void> => {
    return request<void>(`/api/ai/ollama/pull/${encodeURIComponent(pullId)}`, {
      method: 'DELETE',
    });
  }, []);

  const ollamaChat = useCallback(
    (
      messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>,
      model?: string,
    ): Promise<string> => {
      return request<{ reply: string }>('/api/ai/ollama/chat', {
        method: 'POST',
        body: JSON.stringify({ messages, ...(model ? { model } : {}) }),
      }).then((res) => res.reply);
    },
    [],
  );

  const providerChat = useCallback(
    (
      messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>,
    ): Promise<string> => {
      return request<{ reply: string }>('/api/ai/provider/chat', {
        method: 'POST',
        body: JSON.stringify({ messages }),
      }).then((res) => res.reply);
    },
    [],
  );

  const anthropicChat = useCallback(
    (
      messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>,
      model?: string,
    ): Promise<string> => {
      return request<{ reply: string }>('/api/ai/anthropic/chat', {
        method: 'POST',
        body: JSON.stringify({ messages, ...(model ? { model } : {}) }),
      }).then((res) => res.reply);
    },
    [],
  );

  const testProvider = useCallback(
    (opts: {
      provider: 'ollama' | 'anthropic' | 'openai' | 'mistral' | 'gemini' | 'custom';
      apiKey?: string;
      baseUrl?: string;
      model?: string;
    }): Promise<{ valid: boolean }> => {
      return request('/api/ai/provider/test', {
        method: 'POST',
        body: JSON.stringify(opts),
      });
    },
    [],
  );

  const updateAiSettings = useCallback(
    (settings: {
      backend?: 'ollama' | 'anthropic' | 'openai' | 'mistral' | 'gemini' | 'custom';
      ollamaModel?: string;
      anthropicKey?: string;
      anthropicModel?: string;
      openaiKey?: string;
      openaiModel?: string;
      mistralKey?: string;
      mistralModel?: string;
      geminiKey?: string;
      geminiModel?: string;
      customUrl?: string;
      customKey?: string;
      customModel?: string;
    }): Promise<void> => {
      return request<void>('/api/ai/settings', {
        method: 'PATCH',
        body: JSON.stringify(settings),
      });
    },
    [],
  );

  // -- Backup ---------------------------------------------------------------

  const createBackup = useCallback(
    (destDir?: string): Promise<{ backupDir: string; sizeBytes: number }> =>
      request<{ backupDir: string; sizeBytes: number }>('/api/backup', {
        method: 'POST',
        body: JSON.stringify(destDir ? { reason: 'manual', destDir } : { reason: 'manual' }),
      }),
    [],
  );

  const listBackups = useCallback(
    (): Promise<BackupListItem[]> => request<BackupListItem[]>('/api/backup'),
    [],
  );

  const deleteBackup = useCallback(async (backupDir: string): Promise<void> => {
    await request<unknown>('/api/backup', {
      method: 'DELETE',
      body: JSON.stringify({ backupDir }),
    });
  }, []);

  // -- Return stable reference ----------------------------------------------

  return useMemo(
    () => ({
      fetchJobs,
      fetchJob,
      createJob,
      updateJob,
      deleteJob,
      runJob,
      cancelJob,
      pauseJob,
      resumeJob,
      fetchRuns,
      fetchLatestRuns,
      fetchRunDetails,
      fetchSettings,
      updateSettings,
      fetchEmailConfig,
      saveEmailConfig,
      disableEmail,
      setEmailLanguage,
      testEmail,
      fetchAllowedRoots,
      saveAllowedRoots,
      checkPath,
      checkPathAllowed,
      fetchAllowedRootsUsage,
      fetchNetworkShares,
      createNetworkShare,
      updateNetworkShare,
      deleteNetworkShare,
      testNetworkShare,
      testUnsavedNetworkShare,
      fetchBackupStaging,
      saveBackupStaging,
      fetchComparePreview,
      fetchUndoItems,
      fetchUndoPage,
      fetchUndoOwners,
      restoreUndoItem,
      restoreUndoItems,
      fetchPhotoSyncPlan,
      executePhotoSyncMoves,
      fetchWorkflow,
      fetchWorkflows,
      createWorkflow,
      updateWorkflow,
      deleteWorkflow,
      runWorkflow,
      fetchWorkflowBackups,
      verifyWorkflowBackup,
      fetchBackupCapabilities,
      fetchOllamaStatus,
      startOllamaPull,
      getPullStatus,
      cancelOllamaPull,
      ollamaChat,
      providerChat,
      anthropicChat,
      testProvider,
      updateAiSettings,
      createBackup,
      listBackups,
      deleteBackup,
    }),
    [
      fetchJobs,
      fetchJob,
      createJob,
      updateJob,
      deleteJob,
      runJob,
      cancelJob,
      pauseJob,
      resumeJob,
      fetchRuns,
      fetchLatestRuns,
      fetchRunDetails,
      fetchSettings,
      updateSettings,
      fetchEmailConfig,
      saveEmailConfig,
      disableEmail,
      setEmailLanguage,
      testEmail,
      fetchAllowedRoots,
      saveAllowedRoots,
      checkPath,
      checkPathAllowed,
      fetchAllowedRootsUsage,
      fetchNetworkShares,
      createNetworkShare,
      updateNetworkShare,
      deleteNetworkShare,
      testNetworkShare,
      testUnsavedNetworkShare,
      fetchBackupStaging,
      saveBackupStaging,
      fetchComparePreview,
      fetchUndoItems,
      fetchUndoPage,
      fetchUndoOwners,
      restoreUndoItem,
      restoreUndoItems,
      fetchPhotoSyncPlan,
      executePhotoSyncMoves,
      fetchWorkflow,
      fetchWorkflows,
      createWorkflow,
      updateWorkflow,
      deleteWorkflow,
      runWorkflow,
      fetchWorkflowBackups,
      verifyWorkflowBackup,
      fetchBackupCapabilities,
      fetchOllamaStatus,
      startOllamaPull,
      getPullStatus,
      cancelOllamaPull,
      ollamaChat,
      providerChat,
      anthropicChat,
      testProvider,
      updateAiSettings,
      createBackup,
      listBackups,
      deleteBackup,
    ],
  );
}
