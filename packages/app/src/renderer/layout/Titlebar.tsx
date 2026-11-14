import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SyncVaultIcon } from '../components/icons/SyncVaultIcon.js';

export function Titlebar(): React.JSX.Element {
  const { t } = useTranslation();
  // Review 2026-11-12 #180: the middle button toggles, so on a maximized
  // window it restores — and has to say so.
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const bridge = window.syncvault?.window;
    if (bridge?.onMaximizedChange === undefined) return undefined;
    let active = true;
    const off = bridge.onMaximizedChange((next) => setMaximized(next));
    void bridge
      .isMaximized()
      .then((initial): void => {
        if (active) setMaximized(initial);
      })
      .catch((): void => undefined);
    return (): void => {
      active = false;
      off();
    };
  }, []);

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
      <div className="sv-titlebar__controls" role="group" aria-label={t('common.windowControls')}>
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
          aria-label={maximized ? t('common.restoreWindow') : t('common.maximize')}
          type="button"
          data-testid="window-maximize"
          onClick={() => void window.syncvault.window.maximize()}
        >
          {maximized ? (
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
              <rect x="0.5" y="2.5" width="7" height="7" stroke="currentColor" />
              <path d="M2.5 2.5V0.5H9.5V7.5H7.5" stroke="currentColor" />
            </svg>
          ) : (
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
              <rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" />
            </svg>
          )}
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
