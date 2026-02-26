// ---------------------------------------------------------------------------
// SyncVault — Undo / Restore Page (Phase 5.2)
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
// Styles
// ---------------------------------------------------------------------------

const pageStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  height: '100%',
  gap: 'var(--sv-space-4, 16px)',
};

const headerStyle: React.CSSProperties = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  flexShrink: 0,
};

const tableContainerStyle: React.CSSProperties = {
  flex: 1,
  overflow: 'auto',
  border: '1px solid var(--sv-border-subtle, #e5e7eb)',
  borderRadius: 'var(--sv-radius-md, 8px)',
};

const tableStyle: React.CSSProperties = {
  width: '100%',
  borderCollapse: 'collapse',
  fontSize: 'var(--sv-font-size-sm, 14px)',
};

const thStyle: React.CSSProperties = {
  textAlign: 'left',
  padding: 'var(--sv-space-3, 12px) var(--sv-space-4, 16px)',
  borderBottom: '2px solid var(--sv-border-subtle, #e5e7eb)',
  background: 'var(--sv-surface-raised, #f9fafb)',
  fontWeight: 600,
  fontSize: 'var(--sv-font-size-xs, 12px)',
  textTransform: 'uppercase' as const,
  letterSpacing: '0.05em',
  color: 'var(--sv-text-secondary, #6b7280)',
  position: 'sticky' as const,
  top: 0,
  zIndex: 1,
};

const tdStyle: React.CSSProperties = {
  padding: 'var(--sv-space-2, 8px) var(--sv-space-4, 16px)',
  borderBottom: '1px solid var(--sv-border-subtle, #e5e7eb)',
};

const rowStyle = (selected: boolean): React.CSSProperties => ({
  background: selected ? 'var(--sv-accent-subtle, #e0e7ff)' : 'transparent',
  cursor: 'pointer',
});

const toolbarStyle: React.CSSProperties = {
  display: 'flex',
  gap: 'var(--sv-space-3, 12px)',
  alignItems: 'center',
  flexShrink: 0,
};

const cleanupSectionStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--sv-space-3, 12px)',
  padding: 'var(--sv-space-4, 16px)',
  border: '1px solid var(--sv-border-subtle, #e5e7eb)',
  borderRadius: 'var(--sv-radius-md, 8px)',
  background: 'var(--sv-surface-raised, #f9fafb)',
  flexShrink: 0,
};

const formRowStyle: React.CSSProperties = {
  display: 'flex',
  gap: 'var(--sv-space-4, 16px)',
  alignItems: 'center',
};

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
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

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
        setStatusMessage(t('undo.restoreSuccess'));
        setSelected((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        await loadItems();
      } catch {
        setStatusMessage(t('undo.restoreError'));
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
      setStatusMessage(t('undo.batchRestoreSuccess', { count: selected.size }));
      setSelected(new Set());
      await loadItems();
    } catch {
      setStatusMessage(t('undo.restoreError'));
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
      setStatusMessage(t('undo.cleanupSaved'));
    } catch {
      setStatusMessage(t('undo.cleanupSaveError'));
    } finally {
      setSavingCleanup(false);
    }
  }, [api, ageLimitDays, sizeLimitMb, t]);

  // -- Derived data ---------------------------------------------------------

  const totalSize = useMemo(
    () => items.reduce((sum, item) => sum + item.size, 0),
    [items],
  );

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
    <section className="sv-page sv-page--undo" style={pageStyle} data-testid="page-undo">
      {/* ── Header ──────────────────────────────────────────────────── */}
      <div style={headerStyle}>
        <h2 className="sv-page__title">{t('undo.title')}</h2>
        <span className="sv-text-muted" data-testid="undo-total-size">
          {t('undo.totalSize', { size: formatBytes(totalSize) })}
        </span>
      </div>

      {/* ── Status message ──────────────────────────────────────────── */}
      {statusMessage && (
        <div role="status" aria-live="polite" className="sv-status-message" data-testid="undo-status">
          {statusMessage}
        </div>
      )}

      {/* ── Table ───────────────────────────────────────────────────── */}
      {items.length === 0 ? (
        <EmptyState
          icon={'\u21B6'}
          title={t('emptyStates.noUndoTitle')}
          description={t('emptyStates.noUndoDescription')}
        />
      ) : (
        <div style={tableContainerStyle}>
          <table style={tableStyle} role="table" aria-label={t('undo.title')}>
            <thead>
              <tr>
                <th style={thStyle} scope="col">
                  <input
                    type="checkbox"
                    checked={allSelected}
                    onChange={handleSelectAll}
                    aria-label={t('undo.selectAll')}
                  />
                </th>
                <th style={thStyle} scope="col">{t('undo.fileName')}</th>
                <th style={thStyle} scope="col">{t('undo.originalPath')}</th>
                <th style={thStyle} scope="col">{t('undo.backupTime')}</th>
                <th style={thStyle} scope="col">{t('undo.size')}</th>
                <th style={thStyle} scope="col">{t('undo.action')}</th>
                <th style={thStyle} scope="col">{t('undo.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => {
                const isSelected = selected.has(item.id);
                return (
                  <tr
                    key={item.id}
                    style={rowStyle(isSelected)}
                    aria-selected={isSelected}
                    onClick={() => handleToggleSelect(item.id)}
                    data-testid={`undo-row-${item.id}`}
                  >
                    <td style={tdStyle}>
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => handleToggleSelect(item.id)}
                        aria-label={t('undo.selectItem', { name: fileName(item.originalPath) })}
                        onClick={(e) => e.stopPropagation()}
                      />
                    </td>
                    <td style={tdStyle}>{fileName(item.originalPath)}</td>
                    <td style={tdStyle} title={item.originalPath}>
                      <span style={{ fontFamily: 'monospace', fontSize: 'var(--sv-font-size-xs, 12px)' }}>
                        {item.originalPath}
                      </span>
                    </td>
                    <td style={tdStyle}>
                      <time dateTime={new Date(item.expiresAt).toISOString()}>
                        {formatDate(item.expiresAt)}
                      </time>
                    </td>
                    <td style={tdStyle}>{formatBytes(item.size)}</td>
                    <td style={tdStyle}>
                      <span className={`sv-badge sv-badge--${item.action}`}>
                        {item.action === 'overwrite'
                          ? t('undo.actionOverwrite')
                          : t('undo.actionDelete')}
                      </span>
                    </td>
                    <td style={tdStyle}>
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
      )}

      {/* ── Batch actions ───────────────────────────────────────────── */}
      {items.length > 0 && (
        <div style={toolbarStyle}>
          <span data-testid="undo-selected-count">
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
            {restoring ? t('common.loading') : t('undo.restoreSelected')}
          </button>
        </div>
      )}

      {/* ── Auto-cleanup settings ───────────────────────────────────── */}
      <div style={cleanupSectionStyle} data-testid="undo-cleanup">
        <h3 className="sv-section__title">{t('undo.cleanupTitle')}</h3>

        <div style={formRowStyle}>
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

        <div style={formRowStyle}>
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

        <div>
          <button
            type="button"
            className="sv-btn sv-btn--secondary"
            onClick={() => void handleSaveCleanup()}
            disabled={savingCleanup}
            aria-busy={savingCleanup}
          >
            {savingCleanup ? t('common.loading') : t('common.save')}
          </button>
        </div>
      </div>
    </section>
  );
}
