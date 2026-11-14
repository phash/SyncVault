// ---------------------------------------------------------------------------
// ServicePairingNotice — one-time pairing with the Windows Service (SVC-6)
// ---------------------------------------------------------------------------
// When the SyncVault Windows Service owns port 7432, this app can only control
// it with its own client token, which an administrator approves once (UAC).
// Until then every request would fail; this notice says why and offers the
// pairing in one click instead of leaving the user with "service unavailable".
// ---------------------------------------------------------------------------

import { dismissFolderSet, dismissedFolderSet, folderSetKey } from './unreachable-dismissal.js';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from './ui/Button.js';
import { useServiceLink, type ServiceLink } from '../hooks/useServiceLink.js';
import { dedupeFolders, isUncPath } from '../utils/folders.js';
import { useUnsavedWork } from '../context/NavigationContext.js';

/** Links in which nothing worked yet — becoming 'paired' from there reloads. */
const UNUSABLE: ReadonlySet<ServiceLink> = new Set(['unreachable', 'needs-pairing']);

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
  // F4 / H-2: follows every change main pushes, not only the mount-time answer.
  const link = useServiceLink();
  const previousLink = useRef<ServiceLink | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<
    | 'cancelled'
    | 'refused'
    | 'failed'
    | 'unsupported-name'
    | 'mapped-drive'
    | 'harden-first'
    | 'dir-foreign'
    | null
  >(null);
  // Review 2026-11-12 #1: what the "Jetzt härten" offered after a refused
  // pairing came back with.
  const [hardenResult, setHardenResult] = useState<
    | 'done'
    | 'not-ready'
    | 'subfolders-not-ready'
    | 'cancelled'
    | 'failed'
    | 'left-stopped'
    | 'account-unknown'
    | 'busy'
    | null
  >(null);
  const [unreachable, setUnreachable] = useState<string[]>([]);
  /** #149: the folder set the user hid the notice for. */
  const [dismissedSet, setDismissedSet] = useState<string | null>(() => dismissedFolderSet());
  // Opt-in per folder, nothing preselected: the list comes from jobs any
  // paired client may have written, so the user must pick each folder they
  // recognise as their own — one click must not open everything.
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  // Review 2026-11-12 #79: the reload wiped a job the user was building while
  // the service started or before pairing. With unsaved input it waits until
  // the input is saved or discarded (requests fetch the token per call, so
  // Save works without the reload), or until the user asks for it.
  const { unsavedWork } = useUnsavedWork();
  const [reloadPending, setReloadPending] = useState(false);
  const requestReload = useCallback(() => {
    if (unsavedWork) setReloadPending(true);
    else onPaired();
  }, [onPaired, unsavedWork]);

  useEffect(() => {
    if (!reloadPending || unsavedWork) return;
    setReloadPending(false);
    onPaired();
  }, [reloadPending, unsavedWork, onPaired]);

  // H-2: the service came up (or a pairing appeared) after the app started.
  // Everything loaded so far failed without a token — start over cleanly,
  // exactly like after a pairing from this notice.
  useEffect(() => {
    const before = previousLink.current;
    previousLink.current = link;
    if (link === 'paired' && before !== null && UNUSABLE.has(before)) requestReload();
  }, [link, requestReload]);

  // SEC-6: once paired, the job folders the service cannot reach. The main
  // process scans in the background after connecting — however long that
  // takes, it pushes the result (F8). Listed, never granted silently.
  useEffect(() => {
    if (link !== 'paired') return;
    let alive = true;
    let pushed = false;
    const show = (folders: string[]): void => {
      if (alive) setUnreachable(dedupeFolders(folders));
    };
    const off = window.syncvault?.service?.onUnreachableFoldersChanged?.((folders) => {
      pushed = true;
      show(folders);
    });
    void (window.syncvault?.service?.getUnreachableFolders?.() ?? Promise.resolve<string[]>([]))
      .then((folders) => {
        if (!pushed) show(folders);
      })
      .catch(() => undefined);
    return (): void => {
      alive = false;
      off?.();
    };
  }, [link]);

  if (reloadPending) {
    return (
      <div
        className="sv-app-content__notice sv-pairing-notice"
        role="status"
        data-testid="service-reload-deferred"
      >
        <span aria-hidden="true">✓ </span>
        {t('servicePairing.reloadDeferred')}{' '}
        <Button variant="secondary" onClick={onPaired}>
          {t('servicePairing.reloadNow')}
        </Button>
      </div>
    );
  }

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
  if (link === 'paired' && unreachable.length > 0 && folderSetKey(unreachable) !== dismissedSet) {
    const dismiss = (): void => {
      dismissFolderSet(unreachable);
      setDismissedSet(folderSetKey(unreachable));
    };
    const grant = async (): Promise<void> => {
      setBusy(true);
      setProblem(null);
      try {
        const chosen = unreachable.filter((f) => selected.has(f) && !isUncPath(f));
        const result = await window.syncvault?.service?.grant?.(chosen);
        if (result?.ok === true) {
          setUnreachable((current) => current.filter((f) => !selected.has(f)));
          setSelected(new Set());
        } else
          setProblem(
            result?.error === 'cancelled'
              ? 'cancelled'
              : result?.error === 'refused'
                ? 'refused'
                : result?.error === 'unsupported-name'
                  ? 'unsupported-name'
                  : result?.error === 'mapped-drive'
                    ? 'mapped-drive'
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
          {unreachable.map((folder) =>
            // F11: the service account cannot be granted a share from here
            // (service:grant refuses it) — say so instead of a checkbox that
            // can only fail.
            isUncPath(folder) ? (
              <li key={folder}>
                <code>{folder}</code> <span aria-hidden="true">⚠</span>{' '}
                <span>{t('servicePairing.networkNotGrantable')}</span>
              </li>
            ) : (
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
            ),
          )}
        </ul>
        {problem !== null && (
          <p role="alert" className="sv-pairing-notice__problem">
            {t(
              problem === 'cancelled'
                ? 'servicePairing.grantCancelled'
                : problem === 'refused'
                  ? 'servicePairing.grantRefused'
                  : problem === 'unsupported-name'
                    ? 'servicePairing.grantUnsupportedName'
                    : problem === 'mapped-drive'
                      ? 'simpleJob.access.serviceCannotSeeDrive'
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
        </Button>{' '}
        <Button variant="secondary" disabled={busy} onClick={dismiss}>
          {t('servicePairing.unreachableDismiss')}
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
        requestReload();
        return;
      }
      setProblem(
        result?.error === 'cancelled' ||
          result?.error === 'refused' ||
          result?.error === 'harden-first' ||
          result?.error === 'dir-foreign'
          ? result.error
          : 'failed',
      );
    } catch {
      setProblem('failed');
    } finally {
      setBusy(false);
    }
  };

  // `service reconfigure` needs no pairing — only an administrator's consent.
  const harden = async (): Promise<void> => {
    setBusy(true);
    setHardenResult(null);
    try {
      const result = await window.syncvault?.service?.harden?.();
      setHardenResult(result?.result ?? 'failed');
      if (result?.result === 'done') setProblem(null);
    } catch {
      setHardenResult('failed');
    } finally {
      setBusy(false);
    }
  };

  const hardenProblemKey =
    hardenResult === 'not-ready'
      ? 'servicePairing.hardenNotReady'
      : hardenResult === 'subfolders-not-ready'
        ? 'serviceHardening.problem.subfolders-not-ready'
        : hardenResult === 'cancelled'
          ? 'serviceHardening.problem.cancelled'
          : hardenResult === 'failed' ||
              hardenResult === 'left-stopped' ||
              hardenResult === 'account-unknown' ||
              hardenResult === 'busy'
            ? `serviceHardening.problem.${hardenResult}`
            : null;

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
          {t(
            problem === 'cancelled'
              ? 'servicePairing.cancelled'
              : problem === 'refused'
                ? 'servicePairing.pairRefused'
                : problem === 'harden-first'
                  ? 'servicePairing.hardenFirst'
                  : problem === 'dir-foreign'
                    ? 'servicePairing.pairDirForeign'
                    : 'servicePairing.failed',
          )}
          {problem === 'harden-first' && hardenProblemKey !== null && <> {t(hardenProblemKey)}</>}
        </p>
      )}
      {hardenResult === 'done' && (
        <p role="status">
          <span aria-hidden="true">✓ </span>
          {t('servicePairing.hardened')}
        </p>
      )}
      {problem === 'harden-first' && (
        <Button variant="secondary" loading={busy} disabled={busy} onClick={() => void harden()}>
          {t('serviceHardening.harden')}
        </Button>
      )}{' '}
      <Button variant="primary" loading={busy} disabled={busy} onClick={() => void pair()}>
        {t('servicePairing.action')}
      </Button>
    </section>
  );
}
