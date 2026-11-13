// ---------------------------------------------------------------------------
// SyncVault — Photo Sync Page (Redesigned)
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { OrganizePlan } from '@syncvault/core';
import { ServiceApiError, useServiceApi } from '../hooks/useServiceApi.js';
import { FolderAccessNotice } from '../components/FolderAccessNotice.js';
import { useUnsavedWork } from '../context/NavigationContext.js';
import { Tabs } from '../components/ui/Tabs.js';
import type { TabItem } from '../components/ui/Tabs.js';
import { chunkPhotoMoves, photoExecuteTiming } from './photo-execute-chunks.js';

type ResultTab = 'moves' | 'duplicates' | 'noExif' | 'failed';

// UI-08: cap the number of rows rendered at once per result table. A photo
// scan can return thousands of moves; rendering them all up-front blocks the
// first paint. We reveal incrementally (consistent with the CompareView /
// Undo windowing) rather than adding a virtualization dependency.
const ROW_WINDOW_SIZE = 100;

/**
 * The text for a failed scan or apply (review 2026-11-12 #76). A folder the
 * allowlist refuses gets a sentence that names the way out; any other refusal
 * shows the service's own `error` text — never the raw response body.
 */
function photoErrorText(err: unknown, t: (key: string) => string): string {
  if (err instanceof ServiceApiError) {
    if (err.code === 'PATH_POLICY') return t('photoSync.errorPathNotAllowed');
    // Review 2026-11-12 #73: a relative path is not a missing grant.
    if (err.code === 'PATH_RELATIVE') return t('photoSync.errorPathRelative');
    // Review 2026-11-12 #3: never the service's English "Request body is too large".
    if (err.status === 413) return t('photoSync.errorTooLarge');
    const text = err.body?.['error'];
    if (typeof text === 'string' && text !== '') return text;
  }
  return err instanceof Error ? err.message : String(err);
}

export function PhotoSyncPage(): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();

  const [sourceDir, setSourceDir] = useState('');
  const [destDir, setDestDir] = useState('');
  // Folders picked in the dialog: their notice grants them on the spot (the
  // pick is the consent); a typed folder keeps the grant button.
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const rememberPick = useCallback((dir: string) => {
    setPicked((prev) => (prev.has(dir) ? prev : new Set(prev).add(dir)));
  }, []);
  const [pattern, setPattern] = useState('{year}/{month}/{filename}');
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<OrganizePlan | null>(null);
  // Review 2026-11-12 #52: the inputs the plan was made from. Its targets
  // follow them; a plan applied after a change copied into the old folder.
  const [planInputs, setPlanInputs] = useState<{
    source: string;
    dest: string;
    pattern: string;
  } | null>(null);
  const [activeTab, setActiveTab] = useState<ResultTab>('moves');
  // UI-08: per-view row cap. Reset when the tab changes or a new scan runs.
  const [visibleRows, setVisibleRows] = useState(ROW_WINDOW_SIZE);

  // FS2 (audit v0.4.2): execute state — separate from scan state so the user
  // sees per-step progress and can re-scan after applying.
  const [executing, setExecuting] = useState(false);
  const [executeResult, setExecuteResult] = useState<{
    total: number;
    copied: number;
    skipped: number;
    failed: number;
  } | null>(null);
  // Review 2026-11-12 #3: the plan is applied in parts; this is how far it got.
  const [executeProgress, setExecuteProgress] = useState<{ done: number; total: number } | null>(
    null,
  );
  const [executeCancelled, setExecuteCancelled] = useState<{ done: number; total: number } | null>(
    null,
  );
  const cancelExecuteRef = useRef(false);
  // Leaving the page stops the parts still to be sent: nothing would show
  // their progress. Review 2026-11-12 #53: the user is asked first.
  useEffect(
    () => (): void => {
      cancelExecuteRef.current = true;
    },
    [],
  );

  const planStale =
    plan !== null &&
    planInputs !== null &&
    (planInputs.source !== sourceDir.trim() ||
      planInputs.dest !== destDir.trim() ||
      planInputs.pattern !== pattern.trim());

  // Review 2026-11-12 #53: leaving stopped a running apply after the current
  // part and threw away a scanned plan — without a word. Now it asks.
  const { setUnsavedWork } = useUnsavedWork();
  const planPending = plan !== null && plan.moves.length > 0 && executeResult === null;
  useEffect(() => {
    setUnsavedWork(
      executing
        ? t('photoSync.leaveWhileExecuting')
        : scanning || planPending
          ? t('photoSync.leaveDiscardsPlan')
          : null,
    );
  }, [executing, scanning, planPending, setUnsavedWork, t]);
  useEffect(() => (): void => setUnsavedWork(null), [setUnsavedWork]);

  // Review 2026-11-12 #73: the destination is required — without it the plan
  // held relative targets that the service resolved against its own folder.
  const canScan =
    sourceDir.trim().length > 0 &&
    destDir.trim().length > 0 &&
    pattern.trim().length > 0 &&
    !scanning &&
    // A new scan while a plan is applied would show the old plan's results
    // under the new one, and plan copies of files still being written.
    !executing;

  const handleBrowseSource = useCallback(() => {
    window.syncvault.dialog
      .openDirectory()
      .then((dir) => {
        if (dir === null) return;
        rememberPick(dir);
        setSourceDir(dir);
      })
      .catch((err: unknown) => {
        console.error('[PhotoSyncPage] openDirectory failed:', err);
      });
  }, [rememberPick]);

  const handleBrowseDest = useCallback(() => {
    window.syncvault.dialog
      .openDirectory()
      .then((dir) => {
        if (dir === null) return;
        rememberPick(dir);
        setDestDir(dir);
      })
      .catch((err: unknown) => {
        console.error('[PhotoSyncPage] openDirectory failed:', err);
      });
  }, [rememberPick]);

  const handleScan = useCallback(async () => {
    if (!canScan) return;
    setScanning(true);
    setError(null);
    setPlan(null);
    setExecuteResult(null);
    const inputs = { source: sourceDir.trim(), dest: destDir.trim(), pattern: pattern.trim() };
    try {
      const result = await api.fetchPhotoSyncPlan(inputs.source, inputs.pattern, inputs.dest);
      setPlan(result);
      setPlanInputs(inputs);
      setActiveTab('moves');
      setVisibleRows(ROW_WINDOW_SIZE);
    } catch (err: unknown) {
      setError(photoErrorText(err, t));
    } finally {
      setScanning(false);
    }
  }, [api, canScan, sourceDir, destDir, pattern, t]);

  // FS2 (audit v0.4.2): apply the computed moves via /photo-sync/execute.
  // The server re-validates every path; the client does not need to retry
  // or hash-check — a failed move is reported in the summary below.
  const handleExecute = useCallback(async () => {
    if (!plan || plan.moves.length === 0 || executing || planStale) return;
    setExecuting(true);
    setError(null);
    setExecuteResult(null);
    setExecuteCancelled(null);
    cancelExecuteRef.current = false;
    // Review 2026-11-12 #3: one request per plan passed the service's body
    // limit at a few thousand photos and nothing was copied. Send the plan in
    // parts, one after another, and add up what each part reports.
    const total = plan.moves.length;
    const sums = { total: 0, copied: 0, skipped: 0, failed: 0 };
    setExecuteProgress({ done: 0, total });
    try {
      for (const chunk of chunkPhotoMoves(plan.moves)) {
        if (cancelExecuteRef.current) break;
        let result: Awaited<ReturnType<typeof api.executePhotoSyncMoves>> | undefined;
        for (let attempt = 0; result === undefined; attempt++) {
          try {
            result = await api.executePhotoSyncMoves(chunk);
          } catch (err) {
            // Too many parts a minute: wait and send the same part again.
            const limited = err instanceof ServiceApiError && err.status === 429;
            if (!limited || attempt >= photoExecuteTiming.rateLimitRetries) throw err;
            await new Promise((r) => setTimeout(r, photoExecuteTiming.rateLimitWaitMs));
            if (cancelExecuteRef.current) break;
          }
        }
        if (result === undefined) break;
        sums.total += result.total;
        sums.copied += result.copied;
        sums.skipped += result.skipped;
        sums.failed += result.failed;
        setExecuteResult({ ...sums });
        setExecuteProgress({ done: sums.total, total });
      }
      if (cancelExecuteRef.current && sums.total < total) {
        setExecuteCancelled({ done: sums.total, total });
      }
    } catch (err: unknown) {
      const reason = photoErrorText(err, t);
      setError(
        sums.total > 0
          ? t('photoSync.executeStopped', { done: sums.total, total, error: reason })
          : reason,
      );
    } finally {
      setExecuting(false);
      setExecuteProgress(null);
    }
  }, [api, plan, planStale, executing, t]);

  const handleCancelExecute = useCallback(() => {
    cancelExecuteRef.current = true;
  }, []);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') void handleScan();
    },
    [handleScan],
  );

  const resultTabs: TabItem[] = plan
    ? [
        {
          key: 'moves',
          label: t('photoSync.tab.moves'),
          badge: plan.moves.length,
          badgeLabel: `${plan.moves.length} ${t('photoSync.tab.moves')}`,
        },
        {
          key: 'duplicates',
          label: t('photoSync.tab.duplicates'),
          badge: plan.duplicates.length,
          badgeLabel: `${plan.duplicates.length} ${t('photoSync.tab.duplicates')}`,
        },
        {
          key: 'noExif',
          label: t('photoSync.tab.noExif'),
          badge: plan.noExif.length,
          badgeLabel: `${plan.noExif.length} ${t('photoSync.tab.noExif')}`,
        },
        // CORE-23: unreadable photos are listed, never silently dropped.
        ...(plan.failed.length > 0
          ? [
              {
                key: 'failed',
                label: t('photoSync.tab.failed'),
                badge: plan.failed.length,
                badgeLabel: `${plan.failed.length} ${t('photoSync.tab.failed')}`,
              },
            ]
          : []),
      ]
    : [];

  return (
    <section
      className="sv-page sv-page--photo-sync"
      aria-labelledby="photo-sync-title"
      data-testid="page-photo-sync"
    >
      {/* Page header */}
      <div className="sv-page-header">
        <div>
          <h2 className="sv-page__title" id="photo-sync-title">
            {t('photoSync.title')}
          </h2>
          <p className="sv-page__subtitle">{t('photoSync.subtitle')}</p>
        </div>
      </div>

      {/* Scan form */}
      <div className="sv-section-card" aria-label={t('photoSync.formSection')}>
        <div className="sv-section-card__header">
          <h3 className="sv-section-card__title">{t('photoSync.scanSettings')}</h3>
        </div>

        <div className="sv-form-group">
          <label htmlFor="photo-source-dir" className="sv-label">
            {t('photoSync.sourceDir')}
          </label>
          <div className="sv-input-with-browse">
            <input
              id="photo-source-dir"
              type="text"
              value={sourceDir}
              onChange={(e) => setSourceDir(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={t('photoSync.sourceDirPlaceholder')}
              className="sv-input"
              aria-describedby="photo-source-hint"
              data-testid="photo-source-input"
            />
            <button
              type="button"
              className="sv-btn sv-btn--ghost sv-input-with-browse__btn"
              aria-label={t('photoSync.browse')}
              onClick={handleBrowseSource}
              data-testid="photo-source-browse"
            >
              {t('photoSync.browse')}
            </button>
          </div>
          <span id="photo-source-hint" className="sv-help-text">
            {t('photoSync.sourceDirHint')}
          </span>
          <FolderAccessNotice
            path={sourceDir.trim()}
            autoGrant={picked.has(sourceDir.trim())}
            purpose="source"
            needsWrite={false}
          />
        </div>

        <div className="sv-form-group">
          <label htmlFor="photo-dest-dir" className="sv-label">
            {t('photoSync.destDir')}
          </label>
          <div className="sv-input-with-browse">
            <input
              id="photo-dest-dir"
              type="text"
              value={destDir}
              onChange={(e) => setDestDir(e.target.value)}
              placeholder={t('photoSync.destDirPlaceholder')}
              className="sv-input"
              aria-describedby="photo-dest-hint"
              data-testid="photo-dest-input"
            />
            <button
              type="button"
              className="sv-btn sv-btn--ghost sv-input-with-browse__btn"
              aria-label={t('photoSync.browse')}
              onClick={handleBrowseDest}
              data-testid="photo-dest-browse"
            >
              {t('photoSync.browse')}
            </button>
          </div>
          <span id="photo-dest-hint" className="sv-help-text">
            {t('photoSync.destDirHint')}
          </span>
          <FolderAccessNotice
            path={destDir.trim()}
            autoGrant={picked.has(destDir.trim())}
            purpose="destination"
          />
        </div>

        <div className="sv-form-group">
          <label htmlFor="photo-pattern" className="sv-label">
            {t('photoSync.pattern')}
          </label>
          <input
            id="photo-pattern"
            type="text"
            value={pattern}
            onChange={(e) => setPattern(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="{year}/{month}/{filename}"
            className="sv-input"
            aria-describedby="photo-pattern-hint"
            data-testid="photo-pattern-input"
          />
          <span id="photo-pattern-hint" className="sv-help-text">
            {t('photoSync.patternHint')}
          </span>
        </div>

        <div className="sv-btn-group" style={{ marginTop: 'var(--sv-space-2)' }}>
          <button
            type="button"
            className="sv-btn sv-btn--primary"
            disabled={!canScan}
            onClick={() => void handleScan()}
            aria-busy={scanning}
            data-testid="scan-button"
          >
            {scanning ? (
              <>
                <span className="sv-spinner" aria-hidden="true" />
                {t('photoSync.scanning')}
              </>
            ) : (
              t('photoSync.scan')
            )}
          </button>
        </div>
      </div>

      {/* Error */}
      {error !== null && (
        <div
          role="alert"
          className="sv-status-message sv-status-message--error"
          data-testid="error-message"
          style={{ marginBottom: 'var(--sv-space-4)' }}
        >
          <span aria-hidden="true">⚠</span>
          {error}
        </div>
      )}

      {/* Results */}
      {plan !== null && (
        <div className="sv-section-card" aria-label={t('photoSync.results')}>
          <div className="sv-section-card__header">
            <h3 className="sv-section-card__title">{t('photoSync.results')}</h3>
            <div className="sv-btn-group">
              <span className="sv-badge sv-badge--info">
                {plan.moves.length +
                  plan.duplicates.length +
                  plan.noExif.length +
                  plan.failed.length}{' '}
                {t('photoSync.totalFiles')}
              </span>
            </div>
          </div>

          {plan.failed.length > 0 && (
            <p
              className="sv-status-message sv-status-message--warning"
              role="status"
              data-testid="photo-failed-notice"
            >
              <span aria-hidden="true">⚠ </span>
              {t('photoSync.failedNotice', { count: plan.failed.length })}
            </p>
          )}

          {/* FS2 (audit v0.4.2): Execute controls */}
          {plan.moves.length > 0 && (
            <div
              className="sv-form-group"
              style={{ marginBottom: 'var(--sv-space-3)' }}
              data-testid="execute-controls"
            >
              {planStale && (
                <p
                  className="sv-status-message sv-status-message--warning"
                  role="status"
                  id="photo-plan-stale"
                  data-testid="plan-stale"
                >
                  <span aria-hidden="true">⚠ </span>
                  {t('photoSync.planStale')}
                </p>
              )}
              <div className="sv-btn-group">
                <button
                  type="button"
                  className="sv-btn sv-btn--primary"
                  disabled={executing || plan.moves.length === 0 || planStale}
                  aria-describedby={planStale ? 'photo-plan-stale' : undefined}
                  onClick={() => void handleExecute()}
                  aria-busy={executing}
                  data-testid="execute-button"
                >
                  {executing ? (
                    <>
                      <span className="sv-spinner" aria-hidden="true" />
                      {t('photoSync.executing')}
                    </>
                  ) : (
                    t('photoSync.execute', { count: plan.moves.length })
                  )}
                </button>
                {executing && (
                  <button
                    type="button"
                    className="sv-btn sv-btn--ghost"
                    onClick={handleCancelExecute}
                    data-testid="execute-cancel"
                  >
                    {t('photoSync.cancelExecute')}
                  </button>
                )}
              </div>
              {executeProgress && (
                <p className="sv-help-text" role="status" data-testid="execute-progress">
                  {t('photoSync.executeProgress', executeProgress)}
                </p>
              )}
              {executeCancelled && (
                <p
                  className="sv-status-message sv-status-message--warning"
                  role="status"
                  data-testid="execute-cancelled"
                >
                  <span aria-hidden="true">⚠ </span>
                  {t('photoSync.executeCancelled', executeCancelled)}
                </p>
              )}
              {executeResult && (
                <div
                  role="status"
                  className={`sv-status-message ${
                    executeResult.failed > 0
                      ? 'sv-status-message--warning'
                      : 'sv-status-message--success'
                  }`}
                  data-testid="execute-result"
                  style={{ marginTop: 'var(--sv-space-3)' }}
                >
                  {t('photoSync.executeResult', {
                    copied: executeResult.copied,
                    skipped: executeResult.skipped,
                    failed: executeResult.failed,
                    total: executeResult.total,
                  })}
                </div>
              )}
            </div>
          )}

          <Tabs
            tabs={resultTabs}
            activeTab={activeTab}
            onTabChange={(key) => {
              setActiveTab(key as ResultTab);
              setVisibleRows(ROW_WINDOW_SIZE);
            }}
          >
            {/* Moves */}
            {activeTab === 'moves' && (
              <div data-testid="tab-panel-moves">
                {plan.moves.length === 0 ? (
                  <p className="sv-empty">{t('photoSync.noMoves')}</p>
                ) : (
                  <div className="sv-table-wrapper">
                    <table className="sv-table" aria-label={t('photoSync.tab.moves')}>
                      <thead>
                        <tr>
                          <th className="sv-table__th">{t('photoSync.from')}</th>
                          <th className="sv-table__th">{t('photoSync.to')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {plan.moves.slice(0, visibleRows).map((m, i) => (
                          <tr key={i} className="sv-table__row">
                            <td className="sv-table__td sv-table__td--path">{m.from}</td>
                            <td className="sv-table__td sv-table__td--path">{m.to}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {plan.moves.length > visibleRows && (
                      <div className="sv-btn-group" style={{ marginTop: 'var(--sv-space-2)' }}>
                        <button
                          type="button"
                          className="sv-btn sv-btn--ghost sv-btn--sm"
                          onClick={() => setVisibleRows((c) => c + ROW_WINDOW_SIZE)}
                          data-testid="photo-show-more"
                        >
                          {t('photoSync.showMore', {
                            shown: Math.min(visibleRows, plan.moves.length),
                            total: plan.moves.length,
                          })}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Duplicates */}
            {activeTab === 'duplicates' && (
              <div data-testid="tab-panel-duplicates">
                {plan.duplicates.length === 0 ? (
                  <p className="sv-empty">{t('photoSync.noDuplicates')}</p>
                ) : (
                  <div className="sv-table-wrapper">
                    <table className="sv-table" aria-label={t('photoSync.tab.duplicates')}>
                      <thead>
                        <tr>
                          <th className="sv-table__th">{t('photoSync.duplicate')}</th>
                          <th className="sv-table__th">{t('photoSync.existingFile')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {plan.duplicates.slice(0, visibleRows).map((d, i) => (
                          <tr key={i} className="sv-table__row">
                            <td className="sv-table__td sv-table__td--path">{d.file}</td>
                            <td className="sv-table__td sv-table__td--path">{d.existingFile}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {plan.duplicates.length > visibleRows && (
                      <div className="sv-btn-group" style={{ marginTop: 'var(--sv-space-2)' }}>
                        <button
                          type="button"
                          className="sv-btn sv-btn--ghost sv-btn--sm"
                          onClick={() => setVisibleRows((c) => c + ROW_WINDOW_SIZE)}
                          data-testid="photo-show-more"
                        >
                          {t('photoSync.showMore', {
                            shown: Math.min(visibleRows, plan.duplicates.length),
                            total: plan.duplicates.length,
                          })}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* No EXIF */}
            {activeTab === 'noExif' && (
              <div data-testid="tab-panel-noExif">
                {plan.noExif.length === 0 ? (
                  <p className="sv-empty">{t('photoSync.noNoExif')}</p>
                ) : (
                  <div className="sv-table-wrapper">
                    <table className="sv-table" aria-label={t('photoSync.tab.noExif')}>
                      <thead>
                        <tr>
                          <th className="sv-table__th">{t('photoSync.file')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {plan.noExif.slice(0, visibleRows).map((f, i) => (
                          <tr key={i} className="sv-table__row">
                            <td className="sv-table__td sv-table__td--path">{f}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {plan.noExif.length > visibleRows && (
                      <div className="sv-btn-group" style={{ marginTop: 'var(--sv-space-2)' }}>
                        <button
                          type="button"
                          className="sv-btn sv-btn--ghost sv-btn--sm"
                          onClick={() => setVisibleRows((c) => c + ROW_WINDOW_SIZE)}
                          data-testid="photo-show-more"
                        >
                          {t('photoSync.showMore', {
                            shown: Math.min(visibleRows, plan.noExif.length),
                            total: plan.noExif.length,
                          })}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
            {/* Unreadable photos (CORE-23) */}
            {activeTab === 'failed' && (
              <div data-testid="tab-panel-failed">
                <div className="sv-table-wrapper">
                  <table className="sv-table" aria-label={t('photoSync.tab.failed')}>
                    <thead>
                      <tr>
                        <th className="sv-table__th">{t('photoSync.file')}</th>
                        <th className="sv-table__th">{t('photoSync.failedReason')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {plan.failed.slice(0, visibleRows).map((f, i) => (
                        <tr key={i} className="sv-table__row">
                          <td className="sv-table__td sv-table__td--path">{f.file}</td>
                          <td className="sv-table__td">{f.error}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {plan.failed.length > visibleRows && (
                    <div className="sv-btn-group" style={{ marginTop: 'var(--sv-space-2)' }}>
                      <button
                        type="button"
                        className="sv-btn sv-btn--ghost sv-btn--sm"
                        onClick={() => setVisibleRows((c) => c + ROW_WINDOW_SIZE)}
                      >
                        {t('photoSync.showMore', {
                          shown: Math.min(visibleRows, plan.failed.length),
                          total: plan.failed.length,
                        })}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}
          </Tabs>
        </div>
      )}
    </section>
  );
}
