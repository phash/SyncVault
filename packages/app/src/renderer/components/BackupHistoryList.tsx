// ---------------------------------------------------------------------------
// SyncVault — Backup history ("Letzte Sicherungen")
// ---------------------------------------------------------------------------
// Workflow runs write no `runs` row (see `sync-engine-service.ts`: "Workflow
// runs are tracked via logs only"), so the Dashboard's run history never
// shows a Sicherung — a scheduled 03:00 backup leaves no trace anywhere in
// the product. This list answers the question that actually matters —
// "which backups do I have, and which one goes next?" — straight from the
// `backup_artifacts` ledger (`GET /api/workflows/:id/backups`).
//
// This is deliberately NOT an answer to "did last night's run fail": a
// failed run creates no artifact and therefore leaves no row here either.
// The empty state below says so explicitly rather than reading as "all
// good" by omission.
// ---------------------------------------------------------------------------

import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

export interface BackupHistoryEntry {
  id: string;
  path: string;
  kind: 'archive' | 'directory';
  size: number;
  createdAt: number;
  exists: boolean;
}

export interface BackupHistoryApi {
  listBackups: (workflowId: string) => Promise<BackupHistoryEntry[]>;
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

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function BackupHistoryList({
  workflowId,
  keepCount,
  api,
}: BackupHistoryListProps): React.JSX.Element {
  const { t } = useTranslation();
  const [entries, setEntries] = useState<BackupHistoryEntry[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    setEntries(null);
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
        if (!cancelled) setEntries([]);
      });
    return (): void => {
      cancelled = true;
    };
  }, [api, workflowId]);

  if (entries === null) {
    return (
      <p
        className="sv-backup-history__loading"
        data-testid="backup-history-loading"
        role="status"
        aria-live="polite"
      >
        {t('backupHistory.loading')}
      </p>
    );
  }

  if (entries.length === 0) {
    return (
      <p
        className="sv-backup-history__empty"
        data-testid="backup-history-empty"
        role="status"
        aria-live="polite"
      >
        {t('backupHistory.empty')}
      </p>
    );
  }

  return (
    <table className="sv-backup-history" data-testid="backup-history-table">
      <caption>{t('backupHistory.title')}</caption>
      <thead>
        <tr>
          <th scope="col">{t('backupHistory.colWhen')}</th>
          <th scope="col">{t('backupHistory.colName')}</th>
          <th scope="col">{t('backupHistory.colSize')}</th>
          <th scope="col">{t('backupHistory.colState')}</th>
        </tr>
      </thead>
      <tbody>
        {entries.map((entry, index) => {
          const willPrune = keepCount > 0 && index >= keepCount;
          return (
            <tr key={entry.id} data-testid={`row-${entry.id}`}>
              <td>{new Date(entry.createdAt).toLocaleString()}</td>
              <td>{basename(entry.path)}</td>
              <td>{formatSize(entry.size)}</td>
              <td>
                {/* Status is icon + text, never colour alone (A11y rule).
                    "Gone" and "will be pruned" are independent facts about
                    the same row — a manually-deleted backup that also sits
                    past `keepCount` shows both, so neither fact is hidden
                    behind the other. */}
                {!entry.exists && (
                  <span data-testid={`state-missing-${entry.id}`}>
                    <span aria-hidden="true">⚠</span> {t('backupHistory.missing')}
                  </span>
                )}
                {willPrune && (
                  <span data-testid={`state-prune-${entry.id}`}>
                    <span aria-hidden="true">🕓</span> {t('backupHistory.willPrune')}
                  </span>
                )}
                {entry.exists && !willPrune && (
                  <span data-testid={`state-present-${entry.id}`}>
                    <span aria-hidden="true">✔</span> {t('backupHistory.present')}
                  </span>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
