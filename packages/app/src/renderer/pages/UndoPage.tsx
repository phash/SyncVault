// ---------------------------------------------------------------------------
// SyncVault — Undo / Restore Page (Redesigned)
// ---------------------------------------------------------------------------
// Lists undo history items and allows individual or batch restore.
// Includes auto-cleanup settings for age and size limits.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { UndoItem } from '@syncvault/core';
import { useServiceApi } from '../hooks/useServiceApi.js';
import { EmptyState } from '../components/ui/EmptyState.js';
import { ErrorState } from '../components/ui/ErrorState.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const unit = units[i] ?? 'B';
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${unit}`;
}

function formatDate(ts: number): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(ts));
}

/** Extract filename from an original path. */
function fileName(originalPath: string): string {
  const segments = originalPath.replace(/\\/g, '/').split('/');
  return segments[segments.length - 1] ?? originalPath;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function UndoPage(): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();

  // -- State ----------------------------------------------------------------

  const [items, setItems] = useState<UndoItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [restoring, setRestoring] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ text: string; isError: boolean } | null>(
    null,
  );

  // Cleanup settings
  const [ageLimitDays, setAgeLimitDays] = useState(30);
  const [sizeLimitMb, setSizeLimitMb] = useState(1024);
  const [savingCleanup, setSavingCleanup] = useState(false);

  // -- Data fetching --------------------------------------------------------

  const loadItems = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.fetchUndoItems();
      setItems(data);
    } catch {
      setError(t('common.serviceUnavailable'));
    } finally {
      setLoading(false);
    }
  }, [api, t]);

  const loadCleanupSettings = useCallback(async () => {
    try {
      const settings = await api.fetchSettings();
      if (settings['undoAgeLimitDays']) {
        setAgeLimitDays(Number(settings['undoAgeLimitDays']));
      }
      if (settings['undoSizeLimitMb']) {
        setSizeLimitMb(Number(settings['undoSizeLimitMb']));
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

  const handleSelectAll = useCallback(() => {
    if (selected.size === items.length) {
      setSelected(new Set());
    } else {
      setSelected(new Set(items.map((item) => item.id)));
    }
  }, [items, selected.size]);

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
        await loadItems();
      } catch {
        setStatusMessage({ text: t('undo.restoreError'), isError: true });
      } finally {
        setRestoring(false);
      }
    },
    [api, loadItems, t],
  );

  const handleRestoreSelected = useCallback(async () => {
    if (selected.size === 0) return;
    setRestoring(true);
    setStatusMessage(null);
    try {
      for (const id of selected) {
        await api.restoreUndoItem(id);
      }
      setStatusMessage({
        text: t('undo.batchRestoreSuccess', { count: selected.size }),
        isError: false,
      });
      setSelected(new Set());
      await loadItems();
    } catch {
      setStatusMessage({ text: t('undo.restoreError'), isError: true });
    } finally {
      setRestoring(false);
    }
  }, [api, selected, loadItems, t]);

  const handleSaveCleanup = useCallback(async () => {
    setSavingCleanup(true);
    try {
      await api.updateSettings({
        undoAgeLimitDays: String(ageLimitDays),
        undoSizeLimitMb: String(sizeLimitMb),
      });
      setStatusMessage({ text: t('undo.cleanupSaved'), isError: false });
    } catch {
      setStatusMessage({ text: t('undo.cleanupSaveError'), isError: true });
    } finally {
      setSavingCleanup(false);
    }
  }, [api, ageLimitDays, sizeLimitMb, t]);

  // -- Derived data ---------------------------------------------------------

  const totalSize = useMemo(() => items.reduce((sum, item) => sum + item.size, 0), [items]);

  const allSelected = items.length > 0 && selected.size === items.length;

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
          onRetry={() => void loadItems()}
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
            {t('undo.totalSize', { size: formatBytes(totalSize) })}
          </p>
        </div>

        {/* Batch restore action */}
        {items.length > 0 && (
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
      {items.length === 0 ? (
        <EmptyState
          icon={'\u21B6'}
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
                  <th className="sv-table__th" scope="col">
                    {t('undo.backupTime')}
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
                {items.map((item) => {
                  const isSelected = selected.has(item.id);
                  return (
                    <tr
                      key={item.id}
                      className={`sv-table__row sv-table__row--clickable${isSelected ? ' sv-table__row--selected' : ''}`}
                      aria-selected={isSelected}
                      onClick={() => handleToggleSelect(item.id)}
                      data-testid={`undo-row-${item.id}`}
                    >
                      <td className="sv-table__td">
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => handleToggleSelect(item.id)}
                          aria-label={t('undo.selectItem', { name: fileName(item.originalPath) })}
                          onClick={(e) => e.stopPropagation()}
                        />
                      </td>
                      <td className="sv-table__td" style={{ fontWeight: 500 }}>
                        {fileName(item.originalPath)}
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
                        <time dateTime={new Date(item.expiresAt).toISOString()}>
                          {formatDate(item.expiresAt)}
                        </time>
                      </td>
                      <td
                        className="sv-table__td"
                        style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}
                      >
                        {formatBytes(item.size)}
                      </td>
                      <td className="sv-table__td">
                        <span className={`sv-badge sv-badge--${item.action}`}>
                          {item.action === 'overwrite'
                            ? t('undo.actionOverwrite')
                            : t('undo.actionDelete')}
                        </span>
                      </td>
                      <td className="sv-table__td sv-table__td--actions">
                        <button
                          type="button"
                          className="sv-btn sv-btn--secondary sv-btn--sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleRestoreItem(item.id);
                          }}
                          disabled={restoring}
                          aria-label={t('undo.restoreItem', { name: fileName(item.originalPath) })}
                        >
                          {t('undo.restore')}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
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
              onChange={(e) => setAgeLimitDays(Number(e.target.value))}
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
              onChange={(e) => setSizeLimitMb(Number(e.target.value))}
              aria-label={t('undo.sizeLimitMb')}
            />
          </div>
        </div>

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
