// ---------------------------------------------------------------------------
// SyncVault — Compare View Page (read-only preview)
// ---------------------------------------------------------------------------
// Review 2026-11-12 #0 / #65 / #10: shows what the next run of a sync job
// would do, file by file, built by the service from the same scan and diff a
// run uses (GET /api/jobs/:id/compare). It changes nothing and offers no
// per-file choice: the run always executes the whole plan (unticking a file
// here once looked like it kept the file, and the run deleted it anyway).
// Each row names the action in the column of the side that changes.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ComparePreview, ComparePreviewItem } from '@syncvault/core';
import { ServiceApiError, useServiceApi } from '../hooks/useServiceApi.js';
import { useServiceUnavailableMessage } from '../hooks/useServiceUnavailableMessage.js';
import { useNavigation } from '../context/NavigationContext.js';
import { ErrorState } from '../components/ui/ErrorState.js';
import { formatBytes } from '../utils/format.js';
import { runStartErrorKey } from '../utils/run-start-error.js';

// UI-07: rows rendered at once; "show more" reveals the next batch. The
// service caps the list itself (2000 rows), this keeps the first paint cheap.
const ROW_WINDOW_SIZE = 200;

type Column = 'source' | 'destination';

interface CellAction {
  /** Locale key of the action text. */
  key: string;
  /** Status colour class (always paired with icon + text). */
  className: string;
  icon: string;
}

/**
 * What a row shows in `column`, or `null` when that side does not change.
 * Exported for the spec.
 */
export function cellAction(item: ComparePreviewItem, column: Column): CellAction | null {
  if (item.side === 'both') {
    return { key: 'compareView.action.conflict', className: 'sv-file-status--conflict', icon: '!' };
  }
  if (item.side !== column) return null;
  if (column === 'source') {
    return item.kind === 'overwrite'
      ? {
          key: 'compareView.action.copyBackOverwrite',
          className: 'sv-file-status--modified',
          icon: '←',
        }
      : { key: 'compareView.action.copyBackNew', className: 'sv-file-status--new', icon: '←' };
  }
  switch (item.kind) {
    case 'delete':
      return { key: 'compareView.action.delete', className: 'sv-file-status--deleted', icon: '−' };
    case 'overwrite':
      return {
        key: 'compareView.action.overwrite',
        className: 'sv-file-status--modified',
        icon: '~',
      };
    default:
      return { key: 'compareView.action.new', className: 'sv-file-status--new', icon: '+' };
  }
}

/** Locale key for a failed preview; `null` = the service is not reachable. */
export function compareErrorKey(err: unknown): string | null {
  if (!(err instanceof ServiceApiError) || err.status === 0) return null;
  switch (err.code) {
    case 'root-unreachable':
      return 'compareView.error.rootUnreachable';
    case 'RUN_DESTINATION_UNREACHABLE':
      return 'runReason.destinationUnreachable';
    case 'PATH_NOT_ALLOWED':
    case 'PATH_TRAVERSAL':
      return 'compareView.error.pathNotAllowed';
    case 'nested-sync-roots':
      return 'runReason.nestedRoots';
    case 'scan-failed':
      return 'compareView.error.scanFailed';
    case 'compare-timeout':
      return 'compareView.error.timeout';
    case 'job-not-found':
      return 'compareView.error.jobNotFound';
    default:
      return err.status === 404 ? 'compareView.error.jobNotFound' : 'compareView.error.generic';
  }
}

function ActionCell({ action }: { action: CellAction | null }): React.JSX.Element {
  const { t } = useTranslation();
  if (action === null) {
    return (
      <td className="sv-table__td sv-compare-table__cell sv-compare-table__cell--none">
        <span aria-hidden="true">{'—'}</span>
        <span className="sv-sr-only">{t('compareView.noChange')}</span>
      </td>
    );
  }
  return (
    <td className="sv-table__td sv-compare-table__cell">
      <span className={`sv-compare-table__action ${action.className}`}>
        <span className="sv-compare-table__icon" aria-hidden="true">
          {action.icon}
        </span>
        {t(action.key)}
      </span>
    </td>
  );
}

export function CompareViewPage(): React.JSX.Element {
  const { t } = useTranslation();
  // Review 2026-11-12 #99: the words for "not reachable" depend on the mode.
  const unavailableMessage = useServiceUnavailableMessage();
  const api = useServiceApi();
  const { params, navigate } = useNavigation();
  const jobId = params['jobId'] ?? '';
  const hintId = useId();

  const [preview, setPreview] = useState<ComparePreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [visibleCount, setVisibleCount] = useState(ROW_WINDOW_SIZE);
  const loadAbort = useRef<AbortController | null>(null);

  const loadPreview = useCallback(async () => {
    loadAbort.current?.abort();
    const controller = new AbortController();
    loadAbort.current = controller;
    setLoading(true);
    setError(null);
    try {
      const data = await api.fetchComparePreview(jobId, controller.signal);
      if (controller.signal.aborted) return;
      setPreview(data);
      setVisibleCount(ROW_WINDOW_SIZE);
    } catch (err) {
      if (controller.signal.aborted) return;
      const key = compareErrorKey(err);
      setError(t(key ?? 'common.serviceUnavailable'));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [api, jobId, t]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  // Leaving the page stops the comparison on the service too.
  useEffect(
    () => (): void => {
      loadAbort.current?.abort();
    },
    [],
  );

  const handleStartSync = useCallback(async () => {
    setStartError(null);
    setStarting(true);
    try {
      await api.runJob(jobId);
      navigate('jobs');
    } catch (err) {
      setStartError(t(runStartErrorKey(err)));
    } finally {
      setStarting(false);
    }
  }, [api, jobId, navigate, t]);

  const totals = preview?.totals;
  const changeCount = totals
    ? totals.new + totals.overwrite + totals.delete + totals.copyBack + totals.conflict
    : 0;
  const workCount = totals ? totals.new + totals.overwrite + totals.delete + totals.copyBack : 0;
  const rows = useMemo(
    () => (preview ? preview.items.slice(0, visibleCount) : []),
    [preview, visibleCount],
  );

  if (loading) {
    return (
      <section className="sv-page sv-page--compare" aria-busy="true" data-testid="page-compare">
        <div aria-live="polite" role="status">
          <p className="sv-loading">
            <span className="sv-spinner" aria-hidden="true" />
            {t('compareView.loading')}
          </p>
        </div>
      </section>
    );
  }

  if (error || !preview || !totals) {
    return (
      <section className="sv-page sv-page--compare" data-testid="page-compare">
        <ErrorState
          message={unavailableMessage(error ?? t('compareView.error.generic'))}
          onRetry={() => void loadPreview()}
          retryLabel={t('common.retry')}
        />
      </section>
    );
  }

  return (
    <section
      className="sv-page sv-page--compare sv-page--fill"
      aria-labelledby="compare-title"
      data-testid="page-compare"
    >
      <div className="sv-page-header">
        <div>
          <h2 className="sv-page__title" id="compare-title">
            {t('compareView.title')}
          </h2>
          <p className="sv-page__subtitle">{t('compareView.subtitle')}</p>
        </div>
        <div className="sv-btn-group">
          <button
            type="button"
            className="sv-btn sv-btn--secondary"
            onClick={() => navigate('jobs')}
          >
            {t('compareView.back')}
          </button>
        </div>
      </div>

      <p className="sv-compare-summary" data-testid="compare-summary">
        {t('compareView.summary', {
          new: totals.new,
          overwrite: totals.overwrite,
          delete: totals.delete,
          copyBack: totals.copyBack,
          conflicts: totals.conflict,
          unchanged: totals.unchanged,
        })}
      </p>

      {totals.withheldDeletes > 0 && (
        <p className="sv-compare-note" role="note">
          {t('compareView.withheld', { count: totals.withheldDeletes })}
        </p>
      )}
      {totals.scanErrors > 0 && (
        <p className="sv-compare-note" role="note">
          {t('compareView.scanErrors', { count: totals.scanErrors })}
        </p>
      )}
      {preview.contentCheckedAtRun === true && (
        <p className="sv-compare-note" role="note">
          {t('compareView.contentCheckedAtRun')}
        </p>
      )}
      {preview.truncated && (
        <p className="sv-compare-note" role="note">
          {t('compareView.truncated', { shown: preview.items.length, total: changeCount })}
        </p>
      )}

      {preview.items.length === 0 ? (
        <p className="sv-compare-empty">{t('compareView.nothingToDo')}</p>
      ) : (
        <div className="sv-table-wrapper sv-compare-table-wrapper">
          <table className="sv-table sv-compare-table" aria-label={t('compareView.tableLabel')}>
            <thead>
              <tr>
                <th scope="col" className="sv-table__th">
                  {t('compareView.colFile')}
                </th>
                <th scope="col" className="sv-table__th">
                  {t('compareView.source')}
                </th>
                <th scope="col" className="sv-table__th">
                  {t('compareView.destination')}
                </th>
                <th scope="col" className="sv-table__th sv-compare-table__size">
                  {t('compareView.colSize')}
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((item) => (
                <tr key={`${item.side}:${item.path}`} data-testid={`compare-row-${item.path}`}>
                  <th scope="row" className="sv-table__td sv-compare-table__path">
                    {item.path}
                  </th>
                  <ActionCell action={cellAction(item, 'source')} />
                  <ActionCell action={cellAction(item, 'destination')} />
                  <td className="sv-table__td sv-compare-table__size">{formatBytes(item.size)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {preview.items.length > rows.length && (
            <button
              type="button"
              className="sv-btn sv-btn--ghost sv-btn--sm"
              onClick={() => setVisibleCount((c) => c + ROW_WINDOW_SIZE)}
              data-testid="compare-show-more"
            >
              {t('compareView.showMore', { shown: rows.length, total: preview.items.length })}
            </button>
          )}
        </div>
      )}

      <div className="sv-compare-action-bar">
        <p className="sv-compare-action-bar__summary" id={hintId}>
          {t('compareView.startHint')}
        </p>
        {startError && (
          <p className="sv-compare-start-error" role="alert">
            {startError}
          </p>
        )}
        <button
          type="button"
          className="sv-btn sv-btn--primary"
          onClick={() => void handleStartSync()}
          disabled={workCount === 0 || starting}
          aria-describedby={hintId}
        >
          {t('compareView.startSync')}
        </button>
      </div>
    </section>
  );
}
