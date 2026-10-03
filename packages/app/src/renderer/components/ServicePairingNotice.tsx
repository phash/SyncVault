// ---------------------------------------------------------------------------
// ServicePairingNotice — one-time pairing with the Windows Service (SVC-6)
// ---------------------------------------------------------------------------
// When the SyncVault Windows Service owns port 7432, this app can only control
// it with its own client token, which an administrator approves once (UAC).
// Until then every request would fail; this notice says why and offers the
// pairing in one click instead of leaving the user with "service unavailable".
// ---------------------------------------------------------------------------

import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from './ui/Button.js';

type Link = 'embedded' | 'paired' | 'needs-pairing' | 'foreign' | 'unreachable';

export interface ServicePairingNoticeProps {
  /**
   * Called after a successful pairing. The default reloads the window so
   * every request AND the live WebSocket reconnect with the new token.
   */
  onPaired?: () => void;
}

export function ServicePairingNotice({
  onPaired = () => window.location.reload(),
}: ServicePairingNoticeProps): React.JSX.Element | null {
  const { t } = useTranslation();
  const [link, setLink] = useState<Link | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<'cancelled' | 'failed' | null>(null);

  useEffect(() => {
    let alive = true;
    void (window.syncvault?.service?.getLink?.() ?? Promise.resolve<Link>('embedded'))
      .then((state) => {
        if (alive) setLink(state);
      })
      .catch(() => {
        if (alive) setLink('embedded');
      });
    return () => {
      alive = false;
    };
  }, []);

  if (link === 'foreign') {
    return (
      <div
        className="sv-app-content__notice sv-pairing-notice"
        role="alert"
        data-testid="service-foreign"
      >
        <span aria-hidden="true">⚠ </span>
        {t('servicePairing.foreign')}
      </div>
    );
  }
  if (link !== 'needs-pairing') return null;

  const pair = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      const result = await window.syncvault?.service?.pair?.();
      if (result?.state === 'paired') {
        onPaired();
        return;
      }
      setProblem(result?.error ?? 'failed');
    } catch {
      setProblem('failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className="sv-app-content__notice sv-pairing-notice"
      aria-labelledby="sv-pairing-title"
      data-testid="service-pairing"
    >
      <h2 id="sv-pairing-title" className="sv-pairing-notice__title">
        <span aria-hidden="true">🔒 </span>
        {t('servicePairing.title')}
      </h2>
      <p>{t('servicePairing.explain')}</p>
      {problem !== null && (
        <p role="alert" className="sv-pairing-notice__problem">
          {t(problem === 'cancelled' ? 'servicePairing.cancelled' : 'servicePairing.failed')}
        </p>
      )}
      <Button variant="primary" loading={busy} disabled={busy} onClick={() => void pair()}>
        {t('servicePairing.action')}
      </Button>
    </section>
  );
}
