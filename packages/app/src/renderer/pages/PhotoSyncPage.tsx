// ---------------------------------------------------------------------------
// SyncVault — Photo Sync Page (Phase 5.4)
// ---------------------------------------------------------------------------
// Scans a source directory, reads EXIF metadata, and presents an organize
// plan (moves, duplicates, files without EXIF date).
// ---------------------------------------------------------------------------

import React, { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { OrganizePlan } from '@syncvault/core';
import { useServiceApi } from '../hooks/useServiceApi.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type ResultTab = 'moves' | 'duplicates' | 'noExif';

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
  alignItems: 'center',
  justifyContent: 'space-between',
  flexShrink: 0,
};

const titleStyle: React.CSSProperties = {
  fontSize: 'var(--sv-font-size-xl, 20px)',
  fontWeight: 600,
  color: 'var(--sv-text-primary)',
  margin: 0,
};

const cardStyle: React.CSSProperties = {
  background: 'var(--sv-surface-card)',
  border: '1px solid var(--sv-border-subtle)',
  borderRadius: 'var(--sv-radius-md, 8px)',
  padding: 'var(--sv-space-4, 16px)',
};

const formRowStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--sv-space-2, 8px)',
  marginBottom: 'var(--sv-space-3, 12px)',
};

const labelStyle: React.CSSProperties = {
  fontSize: 'var(--sv-font-size-sm, 13px)',
  fontWeight: 500,
  color: 'var(--sv-text-primary)',
};

const inputStyle: React.CSSProperties = {
  padding: 'var(--sv-space-2, 8px) var(--sv-space-3, 12px)',
  border: '1px solid var(--sv-border-subtle)',
  borderRadius: 'var(--sv-radius-sm, 4px)',
  background: 'var(--sv-surface-input)',
  color: 'var(--sv-text-primary)',
  fontSize: 'var(--sv-font-size-md, 14px)',
  fontFamily: 'var(--sv-font-family)',
  width: '100%',
  boxSizing: 'border-box',
};

const hintStyle: React.CSSProperties = {
  fontSize: 'var(--sv-font-size-xs, 11px)',
  color: 'var(--sv-text-muted)',
};

const scanButtonStyle = (disabled: boolean): React.CSSProperties => ({
  padding: 'var(--sv-space-2, 8px) var(--sv-space-5, 20px)',
  background: disabled ? 'var(--sv-surface-muted)' : 'var(--sv-accent)',
  color: disabled ? 'var(--sv-text-muted)' : 'var(--sv-on-accent, #fff)',
  border: 'none',
  borderRadius: 'var(--sv-radius-sm, 4px)',
  fontFamily: 'var(--sv-font-family)',
  fontSize: 'var(--sv-font-size-md, 14px)',
  fontWeight: 500,
  cursor: disabled ? 'not-allowed' : 'pointer',
  alignSelf: 'flex-start',
});

const tabBarStyle: React.CSSProperties = {
  display: 'flex',
  gap: 'var(--sv-space-1, 4px)',
  borderBottom: '1px solid var(--sv-border-subtle)',
  marginBottom: 'var(--sv-space-3, 12px)',
};

const tabStyle = (active: boolean): React.CSSProperties => ({
  padding: 'var(--sv-space-2, 8px) var(--sv-space-4, 16px)',
  border: 'none',
  borderBottom: active ? '2px solid var(--sv-accent)' : '2px solid transparent',
  background: 'transparent',
  color: active ? 'var(--sv-accent)' : 'var(--sv-text-secondary)',
  fontFamily: 'var(--sv-font-family)',
  fontSize: 'var(--sv-font-size-md, 14px)',
  fontWeight: active ? 600 : 400,
  cursor: 'pointer',
  marginBottom: '-1px',
});

const tableStyle: React.CSSProperties = {
  width: '100%',
  borderCollapse: 'collapse',
  fontSize: 'var(--sv-font-size-sm, 13px)',
};

const thStyle: React.CSSProperties = {
  textAlign: 'left',
  padding: 'var(--sv-space-2, 8px)',
  borderBottom: '1px solid var(--sv-border-subtle)',
  color: 'var(--sv-text-muted)',
  fontWeight: 500,
};

const tdStyle: React.CSSProperties = {
  padding: 'var(--sv-space-2, 8px)',
  borderBottom: '1px solid var(--sv-border-faint)',
  color: 'var(--sv-text-primary)',
  wordBreak: 'break-all',
};

const errorStyle: React.CSSProperties = {
  padding: 'var(--sv-space-3, 12px)',
  background: 'var(--sv-status-error-bg)',
  color: 'var(--sv-status-error)',
  borderRadius: 'var(--sv-radius-sm, 4px)',
  fontSize: 'var(--sv-font-size-sm, 13px)',
};

const emptyStyle: React.CSSProperties = {
  padding: 'var(--sv-space-5, 20px)',
  textAlign: 'center',
  color: 'var(--sv-text-muted)',
  fontSize: 'var(--sv-font-size-sm, 13px)',
};

const badgeStyle = (count: number): React.CSSProperties => ({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  minWidth: '18px',
  padding: '0 5px',
  height: '18px',
  borderRadius: '9px',
  background: count > 0 ? 'var(--sv-accent-subtle)' : 'var(--sv-surface-muted)',
  color: count > 0 ? 'var(--sv-accent)' : 'var(--sv-text-muted)',
  fontSize: '11px',
  fontWeight: 600,
  marginLeft: '6px',
});

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function PhotoSyncPage(): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();

  const [sourceDir, setSourceDir] = useState('');
  const [pattern, setPattern] = useState('{year}/{month}/{filename}');
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<OrganizePlan | null>(null);
  const [activeTab, setActiveTab] = useState<ResultTab>('moves');

  const canScan = sourceDir.trim().length > 0 && pattern.trim().length > 0 && !scanning;

  const handleScan = useCallback(async () => {
    if (!canScan) return;
    setScanning(true);
    setError(null);
    setPlan(null);

    try {
      const result = await api.fetchPhotoSyncPlan(sourceDir.trim(), pattern.trim());
      setPlan(result);
      setActiveTab('moves');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  }, [api, canScan, sourceDir, pattern]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') void handleScan();
    },
    [handleScan],
  );

  return (
    <main style={pageStyle} className="sv-page sv-page--photo-sync" aria-labelledby="photo-sync-title">
      {/* Header */}
      <header style={headerStyle}>
        <h1 id="photo-sync-title" style={titleStyle}>
          {t('photoSync.title')}
        </h1>
      </header>

      {/* Scan Form */}
      <section style={cardStyle} aria-label={t('photoSync.formSection')}>
        <div style={formRowStyle}>
          <label htmlFor="photo-source-dir" style={labelStyle}>
            {t('photoSync.sourceDir')}
          </label>
          <input
            id="photo-source-dir"
            type="text"
            value={sourceDir}
            onChange={(e) => setSourceDir(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t('photoSync.sourceDirPlaceholder')}
            style={inputStyle}
            aria-describedby="photo-source-hint"
            data-testid="photo-source-input"
          />
          <span id="photo-source-hint" style={hintStyle}>
            {t('photoSync.sourceDirHint')}
          </span>
        </div>

        <div style={formRowStyle}>
          <label htmlFor="photo-pattern" style={labelStyle}>
            {t('photoSync.pattern')}
          </label>
          <input
            id="photo-pattern"
            type="text"
            value={pattern}
            onChange={(e) => setPattern(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="{year}/{month}/{filename}"
            style={inputStyle}
            aria-describedby="photo-pattern-hint"
            data-testid="photo-pattern-input"
          />
          <span id="photo-pattern-hint" style={hintStyle}>
            {t('photoSync.patternHint')}
          </span>
        </div>

        <button
          type="button"
          style={scanButtonStyle(!canScan)}
          disabled={!canScan}
          onClick={() => void handleScan()}
          aria-busy={scanning}
          data-testid="scan-button"
        >
          {scanning ? t('photoSync.scanning') : t('photoSync.scan')}
        </button>
      </section>

      {/* Error */}
      {error !== null && (
        <div role="alert" style={errorStyle} data-testid="error-message">
          {error}
        </div>
      )}

      {/* Results */}
      {plan !== null && (
        <section style={cardStyle} aria-label={t('photoSync.results')}>
          {/* Tab bar */}
          <div style={tabBarStyle} role="tablist" aria-label={t('photoSync.results')}>
            {(['moves', 'duplicates', 'noExif'] as ResultTab[]).map((tab) => {
              const count =
                tab === 'moves'
                  ? plan.moves.length
                  : tab === 'duplicates'
                    ? plan.duplicates.length
                    : plan.noExif.length;
              return (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === tab}
                  style={tabStyle(activeTab === tab)}
                  onClick={() => setActiveTab(tab)}
                  data-testid={`tab-${tab}`}
                >
                  {t(`photoSync.tab.${tab}`)}
                  <span style={badgeStyle(count)} aria-label={`${count} ${t(`photoSync.tab.${tab}`)}`}>
                    {count}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Moves tab */}
          {activeTab === 'moves' && (
            <div role="tabpanel" aria-label={t('photoSync.tab.moves')} data-testid="tab-panel-moves">
              {plan.moves.length === 0 ? (
                <p style={emptyStyle}>{t('photoSync.noMoves')}</p>
              ) : (
                <table style={tableStyle} aria-label={t('photoSync.tab.moves')}>
                  <thead>
                    <tr>
                      <th style={thStyle}>{t('photoSync.from')}</th>
                      <th style={thStyle}>{t('photoSync.to')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {plan.moves.map((m, i) => (
                      <tr key={i}>
                        <td style={tdStyle}>{m.from}</td>
                        <td style={tdStyle}>{m.to}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {/* Duplicates tab */}
          {activeTab === 'duplicates' && (
            <div role="tabpanel" aria-label={t('photoSync.tab.duplicates')} data-testid="tab-panel-duplicates">
              {plan.duplicates.length === 0 ? (
                <p style={emptyStyle}>{t('photoSync.noDuplicates')}</p>
              ) : (
                <table style={tableStyle} aria-label={t('photoSync.tab.duplicates')}>
                  <thead>
                    <tr>
                      <th style={thStyle}>{t('photoSync.duplicate')}</th>
                      <th style={thStyle}>{t('photoSync.existingFile')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {plan.duplicates.map((d, i) => (
                      <tr key={i}>
                        <td style={tdStyle}>{d.file}</td>
                        <td style={tdStyle}>{d.existingFile}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {/* No EXIF tab */}
          {activeTab === 'noExif' && (
            <div role="tabpanel" aria-label={t('photoSync.tab.noExif')} data-testid="tab-panel-noExif">
              {plan.noExif.length === 0 ? (
                <p style={emptyStyle}>{t('photoSync.noNoExif')}</p>
              ) : (
                <table style={tableStyle} aria-label={t('photoSync.tab.noExif')}>
                  <thead>
                    <tr>
                      <th style={thStyle}>{t('photoSync.file')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {plan.noExif.map((f, i) => (
                      <tr key={i}>
                        <td style={tdStyle}>{f}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </section>
      )}
    </main>
  );
}
