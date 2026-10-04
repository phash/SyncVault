// ---------------------------------------------------------------------------
// ServiceHardeningPanel — opt-in switch to the virtual service account
// ---------------------------------------------------------------------------
// Owner decision 2026-10-03: an update leaves an existing Windows Service on
// LocalSystem, because switching it to NT SERVICE\syncvault.exe would break
// every job whose folder the restricted account cannot reach. This panel
// shows each job folder and what it still needs, lets the user grant their
// own folders, and then runs the elevated switch — which refuses (and says
// so here) while anything would still break.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from './ui/Button.js';

type FolderState = 'granted' | 'needs-grant' | 'missing' | 'network';
interface Status {
  offer: boolean;
  folders: Array<{ path: string; state: FolderState }>;
}
type Problem = 'not-ready' | 'cancelled' | 'failed' | 'grant-failed';

export function ServiceHardeningPanel(): React.JSX.Element | null {
  const { t } = useTranslation();
  const [status, setStatus] = useState<Status | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [dismissed, setDismissed] = useState(false);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const next = await window.syncvault?.service?.getHardening?.();
      setStatus(next ?? { offer: false, folders: [] });
    } catch {
      setStatus({ offer: false, folders: [] });
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (dismissed || status === null || !status.offer) return null;

  const grant = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      const result = await window.syncvault?.service?.grant?.([...selected]);
      if (result?.ok !== true) setProblem('grant-failed');
      setSelected(new Set());
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const harden = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      const result = await window.syncvault?.service?.harden?.();
      if (result?.result === 'done') await refresh();
      else setProblem(result?.result ?? 'failed');
    } catch {
      setProblem('failed');
    } finally {
      setBusy(false);
    }
  };

  const stateText: Record<FolderState, string> = {
    granted: t('serviceHardening.state.granted'),
    'needs-grant': t('serviceHardening.state.needsGrant'),
    missing: t('serviceHardening.state.missing'),
    network: t('serviceHardening.state.network'),
  };

  return (
    <section
      className="sv-app-content__notice sv-pairing-notice"
      aria-labelledby="sv-hardening-title"
      data-testid="service-hardening"
    >
      <h2 id="sv-hardening-title" className="sv-pairing-notice__title">
        <span aria-hidden="true">🛡 </span>
        {t('serviceHardening.title')}
      </h2>
      <p>{t('serviceHardening.explain')}</p>
      {status.folders.length > 0 && (
        <ul className="sv-pairing-notice__folders">
          {status.folders.map((folder) => (
            <li key={folder.path}>
              {folder.state === 'needs-grant' ? (
                <label>
                  <input
                    type="checkbox"
                    checked={selected.has(folder.path)}
                    onChange={(e) => {
                      const next = new Set(selected);
                      if (e.target.checked) next.add(folder.path);
                      else next.delete(folder.path);
                      setSelected(next);
                    }}
                  />{' '}
                  <code>{folder.path}</code>
                </label>
              ) : (
                <code>{folder.path}</code>
              )}{' '}
              <span aria-hidden="true">{folder.state === 'granted' ? '✓' : '⚠'}</span>{' '}
              <span>{stateText[folder.state]}</span>
            </li>
          ))}
        </ul>
      )}
      {problem !== null && (
        <p role="alert" className="sv-pairing-notice__problem">
          {t(`serviceHardening.problem.${problem}`)}
        </p>
      )}
      <div className="sv-pairing-notice__actions">
        {status.folders.some((f) => f.state === 'needs-grant') && (
          <Button
            variant="secondary"
            disabled={busy || selected.size === 0}
            onClick={() => void grant()}
          >
            {t('serviceHardening.grant', { count: selected.size })}
          </Button>
        )}{' '}
        <Button variant="primary" loading={busy} disabled={busy} onClick={() => void harden()}>
          {t('serviceHardening.harden')}
        </Button>{' '}
        <Button variant="ghost" disabled={busy} onClick={() => setDismissed(true)}>
          {t('serviceHardening.later')}
        </Button>
      </div>
    </section>
  );
}
