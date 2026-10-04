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

/** When to ask the main process again for unreachable job folders. */
const UNREACHABLE_RECHECK_MS = 5000;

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
  const [problem, setProblem] = useState<'cancelled' | 'failed' | 'unsupported-name' | null>(null);
  const [unreachable, setUnreachable] = useState<string[]>([]);
  // Opt-in per folder, nothing preselected: the list comes from jobs any
  // paired client may have written, so the user must pick each folder they
  // recognise as their own — one click must not open everything.
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());

  // SEC-6: once paired, the job folders the service cannot reach. The main
  // process finds them in the background after connecting, so ask again
  // shortly after mount. Listed, never granted silently.
  useEffect(() => {
    if (link !== 'paired') return;
    let alive = true;
    const ask = (): void => {
      void (window.syncvault?.service?.getUnreachableFolders?.() ?? Promise.resolve<string[]>([]))
        .then((folders) => {
          if (alive) setUnreachable(folders);
        })
        .catch(() => undefined);
    };
    ask();
    const timer = setTimeout(ask, UNREACHABLE_RECHECK_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [link]);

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

  if (link === 'unreachable') {
    // M14: the service is installed, so the app does NOT fall back to its own
    // server (that would show and run a different database). Say what is
    // wrong instead of a blank "service unavailable".
    return (
      <div
        className="sv-app-content__notice sv-pairing-notice"
        role="alert"
        data-testid="service-unreachable"
      >
        <span aria-hidden="true">⚠ </span>
        {t('servicePairing.serviceDown')}
      </div>
    );
  }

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
  if (link === 'paired' && unreachable.length > 0) {
    const grant = async (): Promise<void> => {
      setBusy(true);
      setProblem(null);
      try {
        const chosen = unreachable.filter((f) => selected.has(f));
        const result = await window.syncvault?.service?.grant?.(chosen);
        if (result?.ok === true) {
          setUnreachable((current) => current.filter((f) => !selected.has(f)));
          setSelected(new Set());
        } else
          setProblem(
            result?.error === 'cancelled'
              ? 'cancelled'
              : result?.error === 'unsupported-name'
                ? 'unsupported-name'
                : 'failed',
          );
      } catch {
        setProblem('failed');
      } finally {
        setBusy(false);
      }
    };
    return (
      <section
        className="sv-app-content__notice sv-pairing-notice"
        aria-labelledby="sv-unreachable-title"
        data-testid="service-unreachable-folders"
      >
        <h2 id="sv-unreachable-title" className="sv-pairing-notice__title">
          <span aria-hidden="true">⚠ </span>
          {t('servicePairing.unreachableTitle', { count: unreachable.length })}
        </h2>
        <p>{t('servicePairing.unreachableExplain')}</p>
        <ul className="sv-pairing-notice__folders">
          {unreachable.map((folder) => (
            <li key={folder}>
              <label>
                <input
                  type="checkbox"
                  checked={selected.has(folder)}
                  onChange={(e) => {
                    const next = new Set(selected);
                    if (e.target.checked) next.add(folder);
                    else next.delete(folder);
                    setSelected(next);
                  }}
                />{' '}
                <code>{folder}</code>
              </label>
            </li>
          ))}
        </ul>
        {problem !== null && (
          <p role="alert" className="sv-pairing-notice__problem">
            {t(
              problem === 'cancelled'
                ? 'servicePairing.grantCancelled'
                : problem === 'unsupported-name'
                  ? 'servicePairing.grantUnsupportedName'
                  : 'servicePairing.failed',
            )}
          </p>
        )}
        <Button
          variant="primary"
          loading={busy}
          disabled={busy || selected.size === 0}
          onClick={() => void grant()}
        >
          {t('servicePairing.grantAction', { count: selected.size })}
        </Button>
      </section>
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
      setProblem(result?.error === 'cancelled' ? 'cancelled' : 'failed');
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
