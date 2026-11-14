// ---------------------------------------------------------------------------
// SyncVault — Backup history ("Letzte Sicherungen")
// ---------------------------------------------------------------------------
// Answers "which backups do I have, and which one goes next?" straight from
// the `backup_artifacts` ledger (`GET /api/workflows/:id/backups`).
//
// It is NOT the answer to "did last night's run fail" — that is the run
// history (Verlauf), where every Sicherung run has a row since 0.10.4,
// failed ones included. A failed run creates no artifact, so it leaves no
// row HERE. The note that used to say so (`limitationNote`, fix round 1)
// was removed together with the reason it existed: failed runs were
// invisible everywhere else.
// ---------------------------------------------------------------------------

import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
// UI-03: shared singleton formatters — previously duplicated locally in this
// component (fix round 1, IMPORTANT 2). `formatBytes` is also the single
// source of truth for the GB-rounding precision (one decimal at KB/MB/GB),
// so this list and every other size display in the app (JobCard, LogsPage,
// ...) never disagree about the same byte count.
import { formatBytes, formatDate } from '../utils/format.js';
import { ErrorState } from './ui/ErrorState.js';
import { ServiceApiError } from '../hooks/useServiceApi.js';
import type { BackupVerifyResult } from '../hooks/useServiceApi.js';

export interface BackupHistoryEntry {
  id: string;
  path: string;
  kind: 'archive' | 'directory';
  size: number;
  createdAt: number;
  /**
   * Does the artifact still exist on disk?
   *
   * `null` means the destination did not answer inside
   * `BACKUP_HISTORY_STAT_TIMEOUT_MS` — a NAS that is asleep or gone. It is
   * deliberately NOT folded into `false`: "your backup is no longer there" is
   * a claim, and making it because a share was slow is the kind of confident
   * wrong answer a backup tool must never give.
   */
  exists: boolean | null;
  /**
   * Review 2026-11-12 #98: an archive that exists but whose size differs
   * from the ledger — damaged or replaced. Absent for folders and for rows
   * that could not be checked.
   */
  sizeMismatch?: boolean;
  /**
   * #98 layer 2: the SHA-256 the run recorded for an archive. Only its
   * presence matters here — without one there is nothing to compare with.
   */
  sha256?: string | null;
}

export type { BackupVerifyResult };

export interface BackupHistoryApi {
  listBackups: (workflowId: string) => Promise<BackupHistoryEntry[]>;
  /** #98: re-hash one archive. Without it the list offers no check. */
  verifyBackup?: (workflowId: string, artifactId: string) => Promise<BackupVerifyResult>;
}

/**
 * A check that did not produce a result, by cause (follow-up of #98): the
 * share hint is right only for a policy refusal or an I/O error.
 */
type VerifyFailure =
  | 'failed'
  | 'failed-rate-limited'
  | 'failed-changed'
  | 'failed-unreachable'
  | 'failed-other';

type VerifyState = BackupVerifyResult | 'running' | VerifyFailure;

/** What a rejected verify call means for the user. */
function verifyFailureOf(err: unknown): VerifyFailure {
  if (!(err instanceof ServiceApiError)) return 'failed';
  if (err.status === 429) return 'failed-rate-limited';
  if (err.status === 503 && err.code === 'unreachable') return 'failed-unreachable';
  if (err.status === 409 && (err.code === 'artifact-changed' || err.code === 'not-our-artifact')) {
    return 'failed-changed';
  }
  if (err.status === 0 || err.status === 403 || err.status >= 500) return 'failed';
  return 'failed-other';
}

/** Icon, text and hint of one check result — status is never colour alone. */
function verifyView(
  state: VerifyState,
  t: (key: string) => string,
): { icon: string; text: string; hint?: string } {
  switch (state) {
    case 'running':
      return { icon: '⏳', text: t('backupHistory.verifying') };
    case 'match':
      return { icon: '✔', text: t('backupHistory.verifyMatch') };
    case 'mismatch':
      return {
        icon: '⚠',
        text: t('backupHistory.verifyMismatch'),
        hint: t('backupHistory.verifyMismatchHint'),
      };
    case 'size-mismatch':
      return {
        icon: '⚠',
        text: t('backupHistory.sizeMismatch'),
        hint: t('backupHistory.sizeMismatchHint'),
      };
    case 'missing':
      return { icon: '⚠', text: t('backupHistory.missing') };
    case 'failed':
      return { icon: '⚠', text: t('backupHistory.verifyFailed') };
    case 'failed-rate-limited':
      return { icon: '⏳', text: t('jobs.errors.rateLimited') };
    case 'failed-changed':
      return { icon: '⚠', text: t('backupHistory.verifyChanged') };
    case 'failed-unreachable':
      return { icon: '⚠', text: t('backupHistory.verifyUnreachable') };
    case 'failed-other':
      return { icon: '⚠', text: t('backupHistory.verifyNotPossible') };
  }
}

export interface BackupHistoryListProps {
  workflowId: string;
  /** 0 = unlimited; nothing is marked for pruning. */
  keepCount: number;
  api: BackupHistoryApi;
}

function basename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] ?? p;
}

/** The folder part of `p`, split on both separators as `basename` is. */
function dirname(p: string): string {
  const cut = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  if (cut < 0) return '';
  const dir = p.slice(0, cut);
  // A drive root keeps its separator: "M:\\", not "M:".
  return /^[A-Za-z]:$/.test(dir) || dir === '' ? p.slice(0, cut + 1) : dir;
}

type RetentionMark = 'keep' | 'prune-file' | 'prune-entry';

/**
 * What the next run's retention does with each row — counted the way
 * `planRetention` (core/src/workflow/operations/retention.ts) counts, never
 * by position (review 2026-11-12 #109). A row whose file is gone is dropped
 * from the ledger and does NOT take one of the `keepCount` slots; a row that
 * could not be checked (`exists === null`) does, as the planner's
 * `unverifiable` does. With `keepCount <= 0` (or non-finite) retention keeps
 * everything and drops nothing. Keep both sites in step; the spec is the
 * drift guard. `entries` arrive newest first (created_at DESC, id ASC).
 */
function retentionPreview(
  entries: readonly BackupHistoryEntry[],
  keepCount: number,
): Map<string, RetentionMark> {
  const marks = new Map<string, RetentionMark>();
  if (!Number.isFinite(keepCount) || keepCount <= 0) {
    for (const entry of entries) marks.set(entry.id, 'keep');
    return marks;
  }
  let kept = 0;
  for (const entry of entries) {
    if (entry.exists === false) {
      marks.set(entry.id, 'prune-entry');
    } else if (kept < keepCount) {
      kept += 1;
      marks.set(entry.id, 'keep');
    } else {
      marks.set(entry.id, 'prune-file');
    }
  }
  return marks;
}

/**
 * #98: the "Prüfen" cell. Only an archive can be re-hashed; one without a
 * recorded hash (written before 0.10.4), no longer on disk or on a share
 * that did not answer shows the button disabled, a folder backup nothing.
 */
function renderVerifyCell(
  entry: BackupHistoryEntry,
  state: VerifyState | undefined,
  onVerify: (artifactId: string) => void,
  t: (key: string) => string,
): React.JSX.Element | null {
  if (entry.kind !== 'archive') return null;
  const hasHash = typeof entry.sha256 === 'string' && entry.sha256 !== '';
  const view = state === undefined ? undefined : verifyView(state, t);
  return (
    <>
      <button
        type="button"
        className="sv-btn sv-btn--secondary sv-btn--sm"
        data-testid={`verify-${entry.id}`}
        aria-label={`${t('backupHistory.verify')}: ${basename(entry.path)}`}
        // `exists === null`: the share did not answer the listing — a check
        // would only wait on it (follow-up of #98).
        disabled={!hasHash || entry.exists !== true || state === 'running'}
        title={hasHash ? undefined : t('backupHistory.verifyNoHash')}
        onClick={() => onVerify(entry.id)}
      >
        {t('backupHistory.verify')}
      </button>{' '}
      <span
        data-testid={`verify-result-${entry.id}`}
        role="status"
        aria-live="polite"
        title={view?.hint}
      >
        {view && (
          <>
            <span aria-hidden="true">{view.icon}</span> {view.text}
          </>
        )}
      </span>
    </>
  );
}

export function BackupHistoryList({
  workflowId,
  keepCount,
  api,
}: BackupHistoryListProps): React.JSX.Element {
  const { t } = useTranslation();
  const [entries, setEntries] = useState<BackupHistoryEntry[] | null>(null);
  // W2-9: a failed fetch used to degrade to the EMPTY state, which in this
  // list reads "no backup yet — the first run will make one". For a user
  // whose service is down or whose destination is unreachable that is
  // reassurance in exactly the situation that warrants the opposite. Failure
  // is now its own state, and it offers the retry the empty state cannot.
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  // #98: per-row result of the last "Prüfen" click. Cleared on reload.
  const [verify, setVerify] = useState<Record<string, VerifyState>>({});
  const verifyBackup = api.verifyBackup;

  const runVerify = (artifactId: string): void => {
    if (!verifyBackup) return;
    setVerify((prev) => ({ ...prev, [artifactId]: 'running' }));
    void Promise.resolve()
      .then(() => verifyBackup(workflowId, artifactId))
      .then(
        (result) => setVerify((prev) => ({ ...prev, [artifactId]: result })),
        (err: unknown) => setVerify((prev) => ({ ...prev, [artifactId]: verifyFailureOf(err) })),
      );
  };

  useEffect(() => {
    let cancelled = false;
    setEntries(null);
    setLoadFailed(false);
    setVerify({});
    // `Promise.resolve().then(...)` rather than calling `api.listBackups`
    // directly: a caller-supplied `api` that throws SYNCHRONOUSLY (a stub
    // missing the method, a bug in the caller's adapter) must still land in
    // the `.catch` below and degrade to the empty state — not escape as an
    // uncaught exception during the effect's commit phase.
    void Promise.resolve()
      .then(() => api.listBackups(workflowId))
      .then((rows) => {
        if (cancelled) return;
        // Defense-in-depth: never let a malformed/unexpected response shape
        // crash the render (`entries.map` below). A stability rule everywhere
        // in this codebase — see CLAUDE.md's ENGINE-B1 post-mortem — is that
        // a code path touching data the caller does not fully control must
        // degrade to the empty state rather than throw.
        setEntries(Array.isArray(rows) ? rows : []);
      })
      .catch(() => {
        if (cancelled) return;
        setLoadFailed(true);
        setEntries([]);
      });
    return (): void => {
      cancelled = true;
    };
  }, [api, workflowId, reloadToken]);

  let content: React.JSX.Element;

  if (loadFailed) {
    content = (
      <ErrorState
        message={t('backupHistory.loadFailed')}
        onRetry={() => setReloadToken((n) => n + 1)}
        retryLabel={t('common.retry')}
      />
    );
  } else if (entries === null) {
    content = (
      <p
        className="sv-backup-history__loading"
        data-testid="backup-history-loading"
        role="status"
        aria-live="polite"
      >
        {t('backupHistory.loading')}
      </p>
    );
  } else if (entries.length === 0) {
    content = (
      <p
        className="sv-backup-history__empty"
        data-testid="backup-history-empty"
        role="status"
        aria-live="polite"
      >
        {t('backupHistory.empty')}
      </p>
    );
  } else {
    const marks = retentionPreview(entries, keepCount);
    content = (
      <table className="sv-backup-history" data-testid="backup-history-table">
        <caption>{t('backupHistory.title')}</caption>
        <thead>
          <tr>
            <th scope="col">{t('backupHistory.colWhen')}</th>
            <th scope="col">{t('backupHistory.colName')}</th>
            <th scope="col">{t('backupHistory.colSize')}</th>
            <th scope="col">{t('backupHistory.colState')}</th>
            {verifyBackup && <th scope="col">{t('backupHistory.colCheck')}</th>}
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) => {
            const mark = marks.get(entry.id) ?? 'keep';
            return (
              <tr key={entry.id} data-testid={`row-${entry.id}`}>
                <td>{formatDate(entry.createdAt)}</td>
                {/* Review 2026-11-12 (2) #168: where it is, too — a
                    Sicherung left in an older destination is not one in
                    the current folder. */}
                <td title={entry.path}>
                  {basename(entry.path)}
                  <span className="sv-backup-history__folder">{dirname(entry.path)}</span>
                </td>
                <td>{formatBytes(entry.size)}</td>
                <td>
                  {/* Status is icon + text, never colour alone (A11y rule).
                      "Gone" and "due for pruning" are independent facts
                      about the same row — a manually-deleted backup that
                      also sits past `keepCount` shows both, so neither
                      fact is hidden behind the other.

                      Fix round 1 (wording): "will be pruned" must NOT say
                      the same thing for a row whose FILE no longer exists
                      as for a row whose file is still there. Retention's
                      `skip-missing` branch (workflow-executor.ts) only
                      calls `deleteById` for an already-gone artifact — it
                      never touches the filesystem, because there is
                      nothing left to delete. So a missing+pruned row gets
                      "the ledger entry will be cleaned up" wording; a
                      present+pruned row gets "the file will be deleted"
                      wording — never the same sentence for both. */}
                  {entry.exists === false && (
                    <span data-testid={`state-missing-${entry.id}`}>
                      <span aria-hidden="true">⚠</span> {t('backupHistory.missing')}
                    </span>
                  )}
                  {/* M4: the destination did not answer in time. Its own
                      state — never "missing", which would accuse a sleeping
                      NAS of having eaten the user's backup. */}
                  {entry.exists === null && (
                    <span
                      data-testid={`state-unknown-${entry.id}`}
                      title={t('backupHistory.unknownHint')}
                    >
                      <span aria-hidden="true">？</span> {t('backupHistory.unknown')}
                    </span>
                  )}
                  {mark === 'prune-entry' && (
                    <span data-testid={`state-prune-entry-${entry.id}`}>
                      <span aria-hidden="true">🕓</span> {t('backupHistory.willPruneEntry')}
                    </span>
                  )}
                  {mark === 'prune-file' && (
                    <span data-testid={`state-prune-file-${entry.id}`}>
                      <span aria-hidden="true">🕓</span> {t('backupHistory.willPruneFile')}
                    </span>
                  )}
                  {/* #98: present, but not the file the run wrote. */}
                  {entry.exists === true && entry.sizeMismatch === true && (
                    <span
                      data-testid={`state-size-mismatch-${entry.id}`}
                      title={t('backupHistory.sizeMismatchHint')}
                    >
                      <span aria-hidden="true">⚠</span> {t('backupHistory.sizeMismatch')}
                    </span>
                  )}
                  {entry.exists === true && entry.sizeMismatch !== true && mark === 'keep' && (
                    <span data-testid={`state-present-${entry.id}`}>
                      <span aria-hidden="true">✔</span> {t('backupHistory.present')}
                    </span>
                  )}
                </td>
                {verifyBackup && <td>{renderVerifyCell(entry, verify[entry.id], runVerify, t)}</td>}
              </tr>
            );
          })}
        </tbody>
      </table>
    );
  }

  return (
    <div className="sv-backup-history-wrap" data-testid="backup-history">
      {content}
    </div>
  );
}
