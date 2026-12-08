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

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from './ui/Button.js';
import { useServiceLink } from '../hooks/useServiceLink.js';
import {
  announceHardeningChanged,
  dismissHardening,
  HARDENING_REOPEN_EVENT,
  isHardeningDismissed,
} from './hardening-dismissal.js';

type FolderState =
  | 'granted'
  | 'needs-grant'
  | 'missing'
  | 'network'
  | 'network-share'
  | 'network-share-password'
  | 'mapped-drive';
interface Status {
  offer: boolean;
  folders: Array<{ path: string; state: FolderState }>;
}
type Problem =
  | 'not-ready'
  | 'subfolders-not-ready'
  | 'cancelled'
  | 'failed'
  | 'left-stopped'
  | 'account-unknown'
  | 'busy'
  | 'grant-failed'
  | 'grant-cancelled'
  | 'grant-refused'
  | 'grant-mapped-drive';

/**
 * Folder states the elevated switch refuses whatever is granted (#79): the
 * CLI exits "not ready" for a missing folder or a network path, so asking an
 * administrator for UAC first could never succeed. `needs-grant` is not one —
 * the elevated step grants admin-owned folders itself.
 */
const BLOCKING_STATES: ReadonlySet<FolderState> = new Set(['missing', 'network', 'mapped-drive']);

/** A refused grant → what to say (#79; the same answers as the job builder's). */
function grantProblem(error: string | undefined): Problem {
  switch (error) {
    case 'cancelled':
      return 'grant-cancelled';
    case 'refused':
      return 'grant-refused';
    case 'mapped-drive':
      return 'grant-mapped-drive';
    default:
      return 'grant-failed';
  }
}

export function ServiceHardeningPanel(): React.JSX.Element | null {
  const { t } = useTranslation();
  const [status, setStatus] = useState<Status | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  // #79: "Später" holds across starts; Settings › Dienst can undo it.
  const [dismissed, setDismissed] = useState(() => isHardeningDismissed());
  /** F10: the switch succeeded — said out loud instead of silently vanishing. */
  const [done, setDone] = useState(false);
  // F4 / F10: main offers the switch only to a PAIRED app (it needs the job
  // list), and the link can change after mount — ask again on every change.
  const link = useServiceLink();

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const next = await window.syncvault?.service?.getHardening?.();
      const status = next ?? { offer: false, folders: [] };
      // F11: one row per folder, case-insensitively (first spelling wins).
      const seen = new Set<string>();
      const folders = status.folders.filter((f) => {
        const key = f.path.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      setStatus({ offer: status.offer, folders });
    } catch {
      setStatus({ offer: false, folders: [] });
    }
  }, []);

  // Review 2026-11-12 #15: while "Später" holds nothing is shown, so the
  // status — a PowerShell probe per job folder in main — is not asked for.
  // Reopening asks.
  const dismissedRef = useRef(dismissed);
  useEffect(() => {
    dismissedRef.current = dismissed;
  }, [dismissed]);

  useEffect(() => {
    if (!dismissedRef.current) void refresh();
  }, [refresh]);

  useEffect(() => {
    const reopen = (): void => {
      dismissedRef.current = false;
      setDismissed(false);
      void refresh();
    };
    window.addEventListener(HARDENING_REOPEN_EVENT, reopen);
    return (): void => window.removeEventListener(HARDENING_REOPEN_EVENT, reopen);
  }, [refresh]);

  // Re-ask only on a real CHANGE of a known link — the first answer arriving
  // is not one (the mount already asked).
  const lastLink = useRef(link);
  useEffect(() => {
    const before = lastLink.current;
    lastLink.current = link;
    if (before !== null && link !== null && before !== link && !dismissedRef.current) {
      void refresh();
    }
  }, [link, refresh]);

  if (dismissed) return null;

  if (done) {
    return (
      <section
        className="sv-app-content__notice sv-pairing-notice"
        aria-labelledby="sv-hardening-title"
        data-testid="service-hardening-done"
      >
        <h2 id="sv-hardening-title" className="sv-pairing-notice__title">
          <span aria-hidden="true">🛡 </span>
          {t('serviceHardening.title')}
        </h2>
        <p role="status">
          <span aria-hidden="true">✓ </span>
          {t('serviceHardening.done')}
        </p>
        <Button variant="ghost" onClick={() => setDismissed(true)}>
          {t('common.close')}
        </Button>
      </section>
    );
  }

  if (status === null || !status.offer) return null;

  const grant = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      const result = await window.syncvault?.service?.grant?.([...selected]);
      if (result?.ok !== true) setProblem(grantProblem(result?.error));
      setSelected(new Set());
      await refresh();
    } catch {
      // F9: a rejected IPC call was an unhandled rejection with no feedback.
      setProblem('grant-failed');
    } finally {
      setBusy(false);
    }
  };

  const harden = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      const result = await window.syncvault?.service?.harden?.();
      if (result?.result === 'done') {
        setDone(true);
        // #155: Settings › Dienst still offered the switch.
        announceHardeningChanged();
        await refresh();
      } else setProblem(result?.result ?? 'failed');
    } catch {
      setProblem('failed');
    } finally {
      setBusy(false);
    }
  };

  const blocked = status.folders.some((f) => BLOCKING_STATES.has(f.state));

  const stateText: Record<FolderState, string> = {
    granted: t('serviceHardening.state.granted'),
    'needs-grant': t('serviceHardening.state.needsGrant'),
    missing: t('serviceHardening.state.missing'),
    network: t('serviceHardening.state.network'),
    'network-share': t('serviceHardening.state.networkShare'),
    'network-share-password': t('serviceHardening.state.networkSharePassword'),
    'mapped-drive': t('serviceHardening.state.mappedDrive'),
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
              <span aria-hidden="true">
                {folder.state === 'granted' ? '✓' : folder.state === 'network-share' ? 'ℹ' : '⚠'}
              </span>{' '}
              <span>{stateText[folder.state]}</span>
            </li>
          ))}
        </ul>
      )}
      {blocked && (
        <p id="sv-hardening-blocked" data-testid="service-hardening-blocked">
          <span aria-hidden="true">⚠ </span>
          {t('serviceHardening.blocked')}
        </p>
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
        <Button
          variant="primary"
          loading={busy}
          disabled={busy || blocked}
          aria-describedby={blocked ? 'sv-hardening-blocked' : undefined}
          onClick={() => void harden()}
        >
          {t('serviceHardening.harden')}
        </Button>{' '}
        <Button
          variant="ghost"
          disabled={busy}
          onClick={() => {
            dismissHardening();
            setDismissed(true);
          }}
        >
          {t('serviceHardening.later')}
        </Button>
      </div>
    </section>
  );
}
