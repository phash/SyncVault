// ---------------------------------------------------------------------------
// EmbeddedModeNotice — "backups only run while this app is open" (WP8)
// ---------------------------------------------------------------------------
// Field feedback 2026-12 #3: without the Windows service, the app's own
// embedded server runs the schedules — only while someone is signed in and
// the app is open. Nobody noticed until a backup was missing. This slim,
// calm notice says so on every start and leads to Settings › Dienst, where
// the way to the service is described (no second install path here).
//
// - Only in embedded mode: any other link means a service is registered.
// - Only where a Windows service exists (main's `getInstallOffer`).
// - "Ausblenden" lasts this session (sessionStorage): the next start shows it
//   again — the point is that it is not forgotten.
// ---------------------------------------------------------------------------

import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from './ui/Button.js';
import { useServiceLink } from '../hooks/useServiceLink.js';

export const EMBEDDED_NOTICE_DISMISS_KEY = 'sv.embeddedNotice.dismissed';

function dismissedThisSession(): boolean {
  try {
    return window.sessionStorage.getItem(EMBEDDED_NOTICE_DISMISS_KEY) !== null;
  } catch {
    return false;
  }
}

export interface EmbeddedModeNoticeProps {
  /** Opens Settings › Dienst. */
  onSetUpService: () => void;
}

export function EmbeddedModeNotice({
  onSetUpService,
}: EmbeddedModeNoticeProps): React.JSX.Element | null {
  const { t } = useTranslation();
  const link = useServiceLink();
  const [available, setAvailable] = useState(false);
  const [dismissed, setDismissed] = useState(dismissedThisSession);

  useEffect(() => {
    let alive = true;
    void (window.syncvault?.service?.getInstallOffer?.() ?? Promise.resolve(null))
      .then((offer) => {
        if (alive) setAvailable(offer?.available === true);
      })
      .catch(() => undefined);
    return (): void => {
      alive = false;
    };
  }, []);

  if (link !== 'embedded' || !available || dismissed) return null;

  const dismiss = (): void => {
    try {
      window.sessionStorage.setItem(EMBEDDED_NOTICE_DISMISS_KEY, '1');
    } catch {
      /* hides for this view only */
    }
    setDismissed(true);
  };

  return (
    <div
      className="sv-app-content__notice sv-embedded-notice"
      role="status"
      data-testid="embedded-mode-notice"
    >
      <span className="sv-embedded-notice__icon" aria-hidden="true">
        ⓘ
      </span>
      <span className="sv-embedded-notice__text">{t('embeddedNotice.text')}</span>
      <Button variant="secondary" size="sm" onClick={onSetUpService}>
        {t('embeddedNotice.action')}
      </Button>
      <Button variant="ghost" size="sm" onClick={dismiss}>
        {t('embeddedNotice.dismiss')}
      </Button>
    </div>
  );
}
