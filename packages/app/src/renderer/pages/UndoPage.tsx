// ---------------------------------------------------------------------------
// SyncVault — Undo / Restore Page (Redesigned)
// ---------------------------------------------------------------------------
// Lists undo history items and allows individual or batch restore.
// Includes auto-cleanup settings for age and size limits.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { UndoItem } from '@syncvault/core';
import { useServiceApi } from '../hooks/useServiceApi.js';
import { EmptyState } from '../components/ui/EmptyState.js';
import { ErrorState } from '../components/ui/ErrorState.js';
import { formatBytes, formatDate } from '../utils/format.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Review 2026-11-12 #14: the service pages (newest first) — one page at a
// time. Fetching the first 200 rows and paging them here left every entry
// past 200, the newest ones included, on no page.
const PAGE_SIZE = 20;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Extract filename from an original path. */
function fileName(originalPath: string): string {
  const segments = originalPath.replace(/\\/g, '/').split('/');
  return segments[segments.length - 1] ?? originalPath;
}

// ---------------------------------------------------------------------------
// Row sub-component (UI-01: memoized so a selection toggle only re-renders
// the affected row, not the whole list, and fileName is computed once)
// ---------------------------------------------------------------------------

interface UndoRowProps {
  item: UndoItem;
  isSelected: boolean;
  restoring: boolean;
  onToggleSelect: (id: string) => void;
  onRestore: (id: string) => void;
  t: TFunction;
}

const UndoRow = React.memo(function UndoRow({
  item,
  isSelected,
  restoring,
  onToggleSelect,
  onRestore,
  t,
}: UndoRowProps): React.JSX.Element {
  const name = useMemo(() => fileName(item.originalPath), [item.originalPath]);

  return (
    <tr
      className={`sv-table__row sv-table__row--clickable${isSelected ? ' sv-table__row--selected' : ''}`}
      aria-selected={isSelected}
      onClick={() => onToggleSelect(item.id)}
      data-testid={`undo-row-${item.id}`}
    >
      <td className="sv-table__td">
        <input
          type="checkbox"
          checked={isSelected}
          onChange={() => onToggleSelect(item.id)}
          aria-label={t('undo.selectItem', { name })}
          onClick={(e) => e.stopPropagation()}
        />
      </td>
      <td className="sv-table__td" style={{ fontWeight: 500 }}>
        {name}
      </td>
      <td className="sv-table__td" title={item.originalPath}>
        <span
          style={{
            fontFamily: 'var(--sv-font-mono)',
            fontSize: 'var(--sv-font-size-xs)',
            color: 'var(--sv-text-muted)',
            wordBreak: 'break-all',
          }}
        >
          {item.originalPath}
        </span>
      </td>
      <td className="sv-table__td" style={{ whiteSpace: 'nowrap' }}>
        <time dateTime={new Date(item.expiresAt).toISOString()}>{formatDate(item.expiresAt)}</time>
      </td>
      <td
        className="sv-table__td"
        style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}
      >
        {formatBytes(item.size)}
      </td>
      <td className="sv-table__td">
        <span className={`sv-badge sv-badge--${item.action}`}>
          {item.action === 'overwrite' ? t('undo.actionOverwrite') : t('undo.actionDelete')}
        </span>
      </td>
      <td className="sv-table__td sv-table__td--actions">
        <button
          type="button"
          className="sv-btn sv-btn--secondary sv-btn--sm"
          onClick={(e) => {
            e.stopPropagation();
            onRestore(item.id);
          }}
          disabled={restoring}
          aria-label={t('undo.restoreItem', { name })}
        >
          {t('undo.restore')}
        </button>
      </td>
    </tr>
  );
});

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function UndoPage(): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();

  // -- State ----------------------------------------------------------------

  const [items, setItems] = useState<UndoItem[]>([]);
  /** Number and size of ALL entries, as the service counts them. */
  const [total, setTotal] = useState(0);
  const [totalSize, setTotalSize] = useState(0);
  const loadedOnce = useRef(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [restoring, setRestoring] = useState(false);
  const [page, setPage] = useState(0);
  const [statusMessage, setStatusMessage] = useState<{ text: string; isError: boolean } | null>(
    null,
  );

  // Cleanup settings
  // Review 2026-11-12 #13: the service applies both. Kept as typed text so
  // an empty size can mean "no limit" (the default) and a bad value can be
  // named instead of silently becoming NaN.
  const [ageLimitDays, setAgeLimitDays] = useState('30');
  const [sizeLimitMb, setSizeLimitMb] = useState('');
  const [savingCleanup, setSavingCleanup] = useState(false);

  // -- Data fetching --------------------------------------------------------

  const loadItems = useCallback(
    async (targetPage = 0): Promise<void> => {
      // The full-page spinner is for the first load only; paging keeps the
      // table on screen until the next page arrives.
      if (!loadedOnce.current) setLoading(true);
      setError(null);
      try {
        let pageToShow = targetPage;
        let result = await api.fetchUndoPage({ limit: PAGE_SIZE, offset: pageToShow * PAGE_SIZE });
        // A restore can empty the last page: show the one before it.
        if (result.items.length === 0 && result.total > 0 && pageToShow > 0) {
          pageToShow = Math.max(0, Math.ceil(result.total / PAGE_SIZE) - 1);
          result = await api.fetchUndoPage({ limit: PAGE_SIZE, offset: pageToShow * PAGE_SIZE });
        }
        setItems(result.items);
        setTotal(result.total);
        setTotalSize(result.totalSize);
        setPage(pageToShow);
        loadedOnce.current = true;
      } catch {
        setError(t('common.serviceUnavailable'));
      } finally {
        setLoading(false);
      }
    },
    [api, t],
  );

  const goToPage = useCallback(
    (next: number) => {
      // A selection covers the visible page only (#81): rows of another page
      // are not on screen to confirm what a batch restore would touch.
      setSelected(new Set());
      void loadItems(next);
    },
    [loadItems],
  );

  const loadCleanupSettings = useCallback(async () => {
    try {
      const settings = await api.fetchSettings();
      if (settings['undoAgeLimitDays']) {
        setAgeLimitDays(settings['undoAgeLimitDays']);
      }
      if (settings['undoSizeLimitMb']) {
        setSizeLimitMb(settings['undoSizeLimitMb']);
      }
    } catch {
      // Use defaults
    }
  }, [api]);

  useEffect(() => {
    void loadItems();
    void loadCleanupSettings();
  }, [loadItems, loadCleanupSettings]);

  // -- Handlers -------------------------------------------------------------

  const handleToggleSelect = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  // The header checkbox acts on the visible page — `items` IS that page.
  const handleSelectAll = useCallback(() => {
    setSelected((prev) => {
      if (items.length > 0 && items.every((item) => prev.has(item.id))) return new Set();
      return new Set(items.map((item) => item.id));
    });
  }, [items]);

  const handleRestoreItem = useCallback(
    async (id: string) => {
      setRestoring(true);
      setStatusMessage(null);
      try {
        await api.restoreUndoItem(id);
        setStatusMessage({ text: t('undo.restoreSuccess'), isError: false });
        setSelected((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        await loadItems(page);
      } catch {
        setStatusMessage({ text: t('undo.restoreError'), isError: true });
      } finally {
        setRestoring(false);
      }
    },
    [api, loadItems, page, t],
  );

  // FUNC-S-55: resilient batch restore. Attempt every selected item even if
  // some fail (e.g. the documented 409 target-exists), report the real
  // success/failure counts, clear the succeeded ids, and ALWAYS reload.
  const handleRestoreSelected = useCallback(async () => {
    if (selected.size === 0) return;
    setRestoring(true);
    setStatusMessage(null);

    // APP-28: sequential, in a defined order. In parallel, two backups of the
    // same path raced and whichever rename landed last won. Newest first (the
    // undo item carries no creation time; `expiresAt` = creation + retention
    // orders them the same way), so the OLDEST backup of a path — the state
    // before the first of the syncs being undone — is what ends up on disk.
    const byId = new Map(items.map((item) => [item.id, item]));
    const ids = Array.from(selected).sort(
      (a, b) => (byId.get(b)?.expiresAt ?? 0) - (byId.get(a)?.expiresAt ?? 0),
    );

    const succeededIds: string[] = [];
    let failed = 0;
    for (const id of ids) {
      try {
        await api.restoreUndoItem(id);
        succeededIds.push(id);
      } catch {
        // Aggregate, don't abort: one 409 target-exists must not leave the
        // rest of the selection un-restored (FUNC-S-55).
        failed += 1;
      }
    }

    try {
      if (failed === 0) {
        setStatusMessage({
          text: t('undo.batchRestoreSuccess', { count: succeededIds.length }),
          isError: false,
        });
      } else {
        setStatusMessage({
          text: t('undo.partialRestoreResult', { restored: succeededIds.length, failed }),
          isError: true,
        });
      }

      // Drop only the ids that actually restored; keep failures selected so
      // the user can see/retry them after the reload.
      setSelected((prev) => {
        const next = new Set(prev);
        for (const id of succeededIds) next.delete(id);
        return next;
      });

      await loadItems(page);
    } finally {
      setRestoring(false);
    }
  }, [api, items, selected, loadItems, page, t]);

  const handleSaveCleanup = useCallback(async () => {
    const age = ageLimitDays.trim();
    const size = sizeLimitMb.trim();
    const whole = (v: string, max: number): boolean =>
      /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= max;
    if (!whole(age, 365) || (size !== '' && !whole(size, 102400))) {
      setStatusMessage({ text: t('undo.cleanupInvalid'), isError: true });
      return;
    }
    setSavingCleanup(true);
    try {
      await api.updateSettings({ undoAgeLimitDays: age, undoSizeLimitMb: size });
      setStatusMessage({ text: t('undo.cleanupSaved'), isError: false });
      // The service removes what no longer fits right away; show the result.
      void loadItems(page);
    } catch {
      setStatusMessage({ text: t('undo.cleanupSaveError'), isError: true });
    } finally {
      setSavingCleanup(false);
    }
  }, [api, ageLimitDays, sizeLimitMb, loadItems, page, t]);

  // -- Derived data ---------------------------------------------------------

  const allSelected = items.length > 0 && items.every((item) => selected.has(item.id));

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  // -- Render ---------------------------------------------------------------

  if (loading) {
    return (
      <section className="sv-page sv-page--undo" aria-busy="true" data-testid="page-undo">
        <div aria-live="polite" role="status">
          <p className="sv-loading">
            <span className="sv-spinner" aria-hidden="true" />
            {t('undo.loading')}
          </p>
        </div>
      </section>
    );
  }

  if (error) {
    return (
      <section className="sv-page sv-page--undo" data-testid="page-undo">
        <ErrorState
          message={error}
          onRetry={() => void loadItems(page)}
          retryLabel={t('common.retry')}
        />
      </section>
    );
  }

  return (
    <section className="sv-page sv-page--undo" aria-labelledby="undo-title" data-testid="page-undo">
      {/* Page header */}
      <div className="sv-page-header">
        <div>
          <h2 className="sv-page__title" id="undo-title">
            {t('undo.title')}
          </h2>
          <p className="sv-page__subtitle" data-testid="undo-total-size">
            {t('undo.totalSize', { size: formatBytes(totalSize), entries: total })}
          </p>
        </div>

        {/* Batch restore action */}
        {total > 0 && (
          <div className="sv-btn-group">
            <span
              className="sv-text-muted"
              data-testid="undo-selected-count"
              style={{ fontSize: 'var(--sv-font-size-sm)' }}
            >
              {t('undo.selectedCount', { count: selected.size })}
            </span>
            <button
              type="button"
              className="sv-btn sv-btn--primary"
              onClick={() => void handleRestoreSelected()}
              disabled={selected.size === 0 || restoring}
              aria-label={t('undo.restoreSelected')}
              aria-busy={restoring}
            >
              {restoring ? (
                <>
                  <span className="sv-spinner" aria-hidden="true" />
                  {t('common.loading')}
                </>
              ) : (
                t('undo.restoreSelected')
              )}
            </button>
          </div>
        )}
      </div>

      {/* Status message */}
      {statusMessage !== null && (
        <div
          role="status"
          aria-live="polite"
          className={`sv-status-message ${statusMessage.isError ? 'sv-status-message--error' : 'sv-status-message--success'}`}
          data-testid="undo-status"
          style={{ marginBottom: 'var(--sv-space-4)' }}
        >
          {statusMessage.text}
        </div>
      )}

      {/* Undo items table */}
      {total === 0 ? (
        <EmptyState
          icon={'↶'}
          title={t('emptyStates.noUndoTitle')}
          description={t('emptyStates.noUndoDescription')}
        />
      ) : (
        <div className="sv-section-card" style={{ padding: 0, overflow: 'hidden' }}>
          <div className="sv-table-wrapper">
            <table className="sv-table" role="table" aria-label={t('undo.title')}>
              <thead>
                <tr>
                  <th className="sv-table__th" scope="col" style={{ width: '40px' }}>
                    <input
                      type="checkbox"
                      checked={allSelected}
                      onChange={handleSelectAll}
                      aria-label={t('undo.selectAll')}
                    />
                  </th>
                  <th className="sv-table__th" scope="col">
                    {t('undo.fileName')}
                  </th>
                  <th className="sv-table__th" scope="col">
                    {t('undo.originalPath')}
                  </th>
                  {/* FUNC-S-53: the bound field is `expiresAt` (cleanup date),
                      so the header is now honestly labelled "Expires" rather
                      than "Backup Time". */}
                  <th className="sv-table__th" scope="col">
                    {t('undo.expiresAt')}
                  </th>
                  <th className="sv-table__th" scope="col">
                    {t('undo.size')}
                  </th>
                  <th className="sv-table__th" scope="col">
                    {t('undo.action')}
                  </th>
                  <th className="sv-table__th sv-table__td--actions" scope="col">
                    {t('undo.actions')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <UndoRow
                    key={item.id}
                    item={item}
                    isSelected={selected.has(item.id)}
                    restoring={restoring}
                    onToggleSelect={handleToggleSelect}
                    onRestore={(id) => void handleRestoreItem(id)}
                    t={t}
                  />
                ))}
              </tbody>
            </table>
          </div>

          {/* Pagination (UI-01) — mirrors the LogsPage pattern */}
          <nav
            className="sv-pagination"
            aria-label={t('logs.page', { current: page + 1, total: totalPages })}
            style={{ borderTop: '1px solid var(--sv-border-subtle)' }}
          >
            <button
              type="button"
              className="sv-btn sv-btn--secondary sv-btn--sm"
              disabled={page === 0}
              onClick={() => goToPage(Math.max(0, page - 1))}
              aria-label={t('logs.previous')}
            >
              {t('logs.previous')}
            </button>
            <span className="sv-pagination__info" aria-current="page">
              {t('logs.page', { current: page + 1, total: totalPages })}
            </span>
            <button
              type="button"
              className="sv-btn sv-btn--secondary sv-btn--sm"
              disabled={page >= totalPages - 1}
              onClick={() => goToPage(Math.min(totalPages - 1, page + 1))}
              aria-label={t('logs.next')}
            >
              {t('logs.next')}
            </button>
          </nav>
        </div>
      )}

      {/* Auto-cleanup settings */}
      <div className="sv-section-card" data-testid="undo-cleanup">
        <div className="sv-section-card__header">
          <h3 className="sv-section-card__title">{t('undo.cleanupTitle')}</h3>
        </div>

        <div className="sv-form-row" style={{ flexWrap: 'wrap' }}>
          <div className="sv-form-group sv-form-group--grow">
            <label htmlFor="undo-age-limit" className="sv-label">
              {t('undo.ageLimitDays')}
            </label>
            <input
              id="undo-age-limit"
              type="number"
              className="sv-input sv-input--narrow"
              min={1}
              max={365}
              value={ageLimitDays}
              onChange={(e) => setAgeLimitDays(e.target.value)}
              aria-label={t('undo.ageLimitDays')}
            />
          </div>

          <div className="sv-form-group sv-form-group--grow">
            <label htmlFor="undo-size-limit" className="sv-label">
              {t('undo.sizeLimitMb')}
            </label>
            <input
              id="undo-size-limit"
              type="number"
              className="sv-input sv-input--narrow"
              min={1}
              max={102400}
              value={sizeLimitMb}
              placeholder={t('undo.sizeUnlimited')}
              onChange={(e) => setSizeLimitMb(e.target.value)}
              aria-label={t('undo.sizeLimitMb')}
            />
          </div>
        </div>

        <p className="sv-help-text">{t('undo.cleanupHint')}</p>

        <div className="sv-btn-group">
          <button
            type="button"
            className="sv-btn sv-btn--secondary"
            onClick={() => void handleSaveCleanup()}
            disabled={savingCleanup}
            aria-busy={savingCleanup}
          >
            {savingCleanup ? (
              <>
                <span className="sv-spinner" aria-hidden="true" />
                {t('common.loading')}
              </>
            ) : (
              t('common.save')
            )}
          </button>
        </div>
      </div>
    </section>
  );
}
