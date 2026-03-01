import React from 'react';
import { useTranslation } from 'react-i18next';
import { SyncVaultIcon } from '../components/icons/SyncVaultIcon.js';

export function Titlebar(): React.JSX.Element {
  const { t } = useTranslation();

  return (
    <header className="sv-titlebar" role="banner" data-testid="titlebar">
      {/* Drag region (covers most of the bar) */}
      <div className="sv-titlebar__drag" aria-hidden="true">
        <div className="sv-titlebar__brand">
          <SyncVaultIcon className="sv-titlebar__logo" aria-hidden="true" width={18} height={18} />
          <span className="sv-titlebar__title">SyncVault</span>
        </div>
      </div>

      {/* Window controls — no-drag region */}
      <div className="sv-titlebar__controls" aria-label={t('common.windowControls')}>
        <button
          className="sv-titlebar__btn sv-titlebar__btn--minimize"
          aria-label={t('common.minimize')}
          type="button"
          data-testid="window-minimize"
          onClick={() => void window.syncvault.window.minimize()}
        >
          <svg width="10" height="1" viewBox="0 0 10 1" fill="currentColor" aria-hidden="true">
            <rect width="10" height="1" />
          </svg>
        </button>
        <button
          className="sv-titlebar__btn sv-titlebar__btn--maximize"
          aria-label={t('common.maximize')}
          type="button"
          data-testid="window-maximize"
          onClick={() => void window.syncvault.window.maximize()}
        >
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
            <rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" />
          </svg>
        </button>
        <button
          className="sv-titlebar__btn sv-titlebar__btn--close"
          aria-label={t('common.close')}
          type="button"
          data-testid="window-close"
          onClick={() => void window.syncvault.window.close()}
        >
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
            <line x1="0" y1="0" x2="10" y2="10" stroke="currentColor" strokeWidth="1.2" />
            <line x1="10" y1="0" x2="0" y2="10" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        </button>
      </div>
    </header>
  );
}
