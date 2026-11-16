// ---------------------------------------------------------------------------
// SyncVault — Update Page (Redesigned)
// ---------------------------------------------------------------------------

import React, { useState, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { PROJECT_DOWNLOAD_URL, projectReleaseUrl } from '../../shared/project-links.js';
import { formatBytes } from '../utils/format.js';
import { ANNOUNCE_INTERVAL_MS, useThrottledText } from '../components/WorkflowLiveStatus.js';
import { ErrorReportDialog } from '../components/ErrorReportDialog.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type UpdateErrorCategory = 'signature' | 'checksum' | 'network' | 'not-found' | 'unknown';

type UpdateStatus =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'not-available' }
  // #27: `manual` — Linux; the update comes from the download page.
  | { kind: 'available'; version: string; releaseDate: string; manual?: boolean }
  | {
      kind: 'downloading';
      percent: number;
      transferred: number;
      total: number;
      bytesPerSecond: number;
    }
  | { kind: 'ready'; version: string }
  | { kind: 'error'; message: string; category?: UpdateErrorCategory };

// Where users can grab the installer by hand when the auto-updater can't finish
// (e.g. the downloaded build fails code-signature verification). This is the
// website's download page, not the raw feed directory.
const WEBSITE_DOWNLOAD_URL = PROJECT_DOWNLOAD_URL;

// Maps an error category to its actionable i18n key. 'unknown' (and a missing
// category) fall through to showing the raw electron-updater message.
const ERROR_CATEGORY_KEY: Record<Exclude<UpdateErrorCategory, 'unknown'>, string> = {
  signature: 'update.errorSignature',
  checksum: 'update.errorChecksum',
  network: 'update.errorNetwork',
  'not-found': 'update.errorNotFound',
};

/**
 * Turn an error status into a user-facing message and an optional technical
 * detail line. Known categories get a friendly, actionable message and keep the
 * raw text as detail; unknown errors show the raw text directly.
 */
function describeError(
  status: { message: string; category?: UpdateErrorCategory },
  t: (key: string) => string,
): { message: string; detail?: string } {
  if (status.category && status.category !== 'unknown') {
    return {
      message: t(ERROR_CATEGORY_KEY[status.category]),
      detail: status.message || undefined,
    };
  }
  return { message: status.message || t('update.unknownError') };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function statusCardClass(status: UpdateStatus): string {
  switch (status.kind) {
    case 'not-available':
    case 'ready':
      return 'sv-update-status-card--success';
    case 'available':
    case 'downloading':
      return 'sv-update-status-card--info';
    case 'error':
      return 'sv-update-status-card--error';
    default:
      return '';
  }
}

// ---------------------------------------------------------------------------
// SVG Icons
// ---------------------------------------------------------------------------

function IconRefresh(): React.JSX.Element {
  return (
    <svg
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points="23 4 23 10 17 10" />
      <polyline points="1 20 1 14 7 14" />
      <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
    </svg>
  );
}

function IconCheck(): React.JSX.Element {
  return (
    <svg
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

function IconDownload(): React.JSX.Element {
  return (
    <svg
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </svg>
  );
}

function IconAlertCircle(): React.JSX.Element {
  return (
    <svg
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="8" x2="12" y2="12" />
      <line x1="12" y1="16" x2="12.01" y2="16" />
    </svg>
  );
}

function IconPackage(): React.JSX.Element {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <line x1="16.5" y1="9.4" x2="7.5" y2="4.21" />
      <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
      <polyline points="3.27 6.96 12 12.01 20.73 6.96" />
      <line x1="12" y1="22.08" x2="12" y2="12" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

/** #47: the one-line announcement of a state (not of download progress). */
function statusAnnouncement(
  status: UpdateStatus,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  switch (status.kind) {
    case 'checking':
      return t('update.checking');
    case 'not-available':
      return t('update.upToDate');
    case 'available':
      return t('update.available.version', { version: status.version });
    case 'ready':
      return t('update.ready', { version: status.version });
    case 'error':
      return t('update.errorTitle');
    default:
      return '';
  }
}

export function UpdatePage(): React.JSX.Element {
  const { t } = useTranslation();

  const [status, setStatus] = useState<UpdateStatus>({ kind: 'idle' });
  const [reportOpen, setReportOpen] = useState(false);
  // Review 2026-11-12 #47: the card was a live region, so every progress
  // event (about once a second) re-read it — percent, bytes and speed. Only
  // this short text is announced: a state change at once, the download in
  // 10 % steps at most every ANNOUNCE_INTERVAL_MS.
  const progressBucket =
    status.kind === 'downloading' ? Math.floor(Math.min(100, status.percent) / 10) * 10 : null;
  const progressAnnouncement = useThrottledText(
    progressBucket === null
      ? ''
      : progressBucket === 0
        ? t('update.downloading')
        : t('update.downloadProgress', { percent: progressBucket }),
    ANNOUNCE_INTERVAL_MS,
  );
  const announcement =
    status.kind === 'downloading' ? progressAnnouncement : statusAnnouncement(status, t);
  const [currentVersion, setCurrentVersion] = useState<string>('');
  /** #153: null until the main process answered (or without the bridge). */
  const [autoCheck, setAutoCheck] = useState<boolean | null>(null);

  useEffect(() => {
    let alive = true;
    void window.syncvault?.update
      ?.getAutoCheck?.()
      .then((value) => {
        if (alive) setAutoCheck(value);
      })
      .catch(() => undefined);
    return (): void => {
      alive = false;
    };
  }, []);

  const handleAutoCheck = useCallback((enabled: boolean): void => {
    setAutoCheck(enabled);
    void window.syncvault?.update?.setAutoCheck?.(enabled).catch(() => {
      setAutoCheck(!enabled);
    });
  }, []);

  // -- Initialise & event wiring ------------------------------------------

  useEffect(() => {
    if (window.syncvault?.update) {
      void window.syncvault.update.getStatus().then((s) => {
        setStatus(s as UpdateStatus);
      });
    }
    if (window.syncvault?.app) {
      void window.syncvault.app.getVersion().then(setCurrentVersion);
    }

    const onNotAvailable = (): void => {
      setStatus({ kind: 'not-available' });
    };

    const onAvailable = (info: {
      version: string;
      releaseDate?: string;
      manual?: boolean;
    }): void => {
      setStatus({
        kind: 'available',
        version: info.version,
        releaseDate: info.releaseDate ?? '',
        ...(info.manual === true ? { manual: true } : {}),
      });
    };

    const onProgress = (...args: unknown[]): void => {
      const p = args[0] as {
        percent: number;
        transferred: number;
        total: number;
        bytesPerSecond: number;
      };
      setStatus({
        kind: 'downloading',
        percent: p.percent,
        transferred: p.transferred,
        total: p.total,
        bytesPerSecond: p.bytesPerSecond,
      });
    };

    const onDownloaded = (info: { version: string }): void => {
      setStatus({ kind: 'ready', version: info.version });
    };

    const onError = (...args: unknown[]): void => {
      const payload = args[0];
      if (payload && typeof payload === 'object' && 'message' in payload) {
        const p = payload as { message: unknown; category?: unknown };
        setStatus({
          kind: 'error',
          message: typeof p.message === 'string' ? p.message : t('update.unknownError'),
          category:
            typeof p.category === 'string' ? (p.category as UpdateErrorCategory) : 'unknown',
        });
      } else {
        // Defensive fallback for a legacy/string payload.
        const msg = typeof payload === 'string' ? payload : t('update.unknownError');
        setStatus({ kind: 'error', message: msg, category: 'unknown' });
      }
    };

    window.syncvault?.on('update:not-available', onNotAvailable);
    // APP-21: per-listener subscriptions for the channels the app shell also
    // listens on — `removeAllListeners` would tear down its sidebar badge.
    const offAvailable = window.syncvault?.update?.onAvailable?.(onAvailable);
    const offDownloaded = window.syncvault?.update?.onDownloaded?.(onDownloaded);
    window.syncvault?.on('update:download-progress', onProgress);
    window.syncvault?.on('update:error', onError);

    return (): void => {
      window.syncvault?.removeAllListeners('update:not-available');
      offAvailable?.();
      offDownloaded?.();
      window.syncvault?.removeAllListeners('update:download-progress');
      window.syncvault?.removeAllListeners('update:error');
    };
  }, [t]);

  // -- Actions ------------------------------------------------------------

  // The main-process 'update:error' event is the authoritative, categorised
  // source of an update failure and fires for every electron-updater error.
  // The catch blocks below must therefore NOT overwrite an error already on
  // screen — doing so was the reported bug, where the descriptive
  // "…not signed…" message got replaced by a generic "download failed".
  const handleCheck = useCallback(async (): Promise<void> => {
    setStatus({ kind: 'checking' });
    try {
      await window.syncvault?.update?.checkForUpdates();
    } catch {
      setStatus((prev) =>
        prev.kind === 'error'
          ? prev
          : { kind: 'error', message: t('update.checkError'), category: 'unknown' },
      );
    }
  }, [t]);

  const handleInstall = useCallback((): void => {
    void window.syncvault?.update?.installAndRestart();
  }, []);

  const handleDownload = useCallback(async (): Promise<void> => {
    try {
      await window.syncvault?.update?.downloadUpdate();
    } catch {
      setStatus((prev) =>
        prev.kind === 'error'
          ? prev
          : { kind: 'error', message: t('update.downloadError'), category: 'unknown' },
      );
    }
  }, [t]);

  const handleManualDownload = useCallback((): void => {
    void window.syncvault?.shell?.openExternal(WEBSITE_DOWNLOAD_URL);
  }, []);

  // A release signed with the self-signed SyncVault certificate is rejected
  // on every PC that does not trust it yet; the website explains the
  // one-time fix (download.html#zertifikat).
  const handleCertificateGuide = useCallback((): void => {
    void window.syncvault?.shell?.openExternal(`${WEBSITE_DOWNLOAD_URL}#zertifikat`);
  }, []);

  // -- Render -------------------------------------------------------------

  return (
    <section
      className="sv-page sv-page--update"
      aria-labelledby="update-title"
      data-testid="page-update"
    >
      {/* Page header */}
      <div className="sv-page-header">
        <div>
          <h2 className="sv-page__title" id="update-title">
            {t('update.title')}
          </h2>
          <p className="sv-page__subtitle">{t('update.subtitle')}</p>
        </div>
      </div>

      {/* Installed version card */}
      <div className="sv-section-card">
        <div className="sv-section-card__header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--sv-space-3)' }}>
            <div className="sv-stats-card__icon-wrap sv-stats-card__icon-wrap--blue">
              <IconPackage />
            </div>
            <div>
              <h3 className="sv-section-card__title">{t('update.installedVersion')}</h3>
              <p className="sv-section-card__subtitle">SyncVault</p>
            </div>
          </div>
          <span className="sv-badge sv-badge--info" data-testid="version-badge">
            {currentVersion || t('common.unknown')}
          </span>
        </div>
      </div>

      {/* Dynamic status card */}
      <div
        className={`sv-section-card sv-update-status-card ${statusCardClass(status)}`}
        role="region"
        aria-label={t('update.statusLabel')}
        data-testid="update-status-card"
      >
        {status.kind === 'idle' && (
          <div className="sv-update-status-content">
            <div className="sv-update-status-icon sv-update-status-icon--neutral">
              <IconRefresh />
            </div>
            <div className="sv-update-status-body">
              <p className="sv-update-status-title">{t('update.checkTitle')}</p>
              <p className="sv-update-status-desc">{t('update.checkDesc')}</p>
            </div>
            <div className="sv-btn-group">
              <button
                type="button"
                className="sv-btn sv-btn--primary"
                onClick={() => void handleCheck()}
              >
                {t('update.checkNow')}
              </button>
            </div>
          </div>
        )}

        {status.kind === 'checking' && (
          <div className="sv-update-status-content">
            <div className="sv-update-status-icon sv-update-status-icon--neutral">
              <span
                className="sv-spinner"
                aria-hidden="true"
                style={{ width: '24px', height: '24px' }}
              />
            </div>
            <div className="sv-update-status-body">
              <p className="sv-update-status-title">{t('update.checking')}</p>
            </div>
          </div>
        )}

        {status.kind === 'not-available' && (
          <div className="sv-update-status-content">
            <div className="sv-update-status-icon sv-update-status-icon--success">
              <IconCheck />
            </div>
            <div className="sv-update-status-body">
              <p className="sv-update-status-title">{t('update.upToDate')}</p>
              <p className="sv-update-status-desc">{t('update.upToDateDesc')}</p>
            </div>
            <div className="sv-btn-group">
              <button
                type="button"
                className="sv-btn sv-btn--secondary"
                onClick={() => void handleCheck()}
              >
                {t('update.checkAgain')}
              </button>
            </div>
          </div>
        )}

        {status.kind === 'available' && (
          <div className="sv-update-status-content">
            <div className="sv-update-status-icon sv-update-status-icon--info">
              <IconDownload />
            </div>
            <div className="sv-update-status-body">
              <p className="sv-update-status-title">{t('update.available.title')}</p>
              <p className="sv-update-status-desc">
                {t('update.available.version', { version: status.version })}
              </p>
              {status.releaseDate && (
                <p className="sv-update-status-meta">
                  {t('update.releaseDate', {
                    date: new Date(status.releaseDate).toLocaleDateString(),
                  })}
                </p>
              )}
              {status.manual === true && (
                <p className="sv-update-status-meta">{t('update.available.manualHint')}</p>
              )}
            </div>
            <div className="sv-btn-group">
              <button
                type="button"
                className="sv-btn sv-btn--ghost"
                onClick={() =>
                  void window.syncvault?.shell?.openExternal(projectReleaseUrl(status.version))
                }
              >
                {t('update.available.releaseNotes')}
              </button>
              {status.manual === true ? (
                <button
                  type="button"
                  className="sv-btn sv-btn--primary"
                  onClick={handleManualDownload}
                >
                  {t('update.available.manualButton')}
                </button>
              ) : (
                <button
                  type="button"
                  className="sv-btn sv-btn--primary"
                  onClick={() => void handleDownload()}
                >
                  {t('update.available.downloadButton')}
                </button>
              )}
            </div>
          </div>
        )}

        {status.kind === 'downloading' && (
          <div className="sv-update-status-content sv-update-status-content--column">
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--sv-space-3)' }}>
              <div className="sv-update-status-icon sv-update-status-icon--info">
                <IconDownload />
              </div>
              <div className="sv-update-status-body">
                <p className="sv-update-status-title">{t('update.downloading')}</p>
              </div>
            </div>
            <div
              className="sv-progress"
              role="progressbar"
              aria-valuenow={Math.round(status.percent)}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label={t('update.downloadProgress', {
                percent: Math.round(status.percent),
              })}
            >
              <div
                className="sv-progress__fill"
                style={{ width: `${Math.min(100, status.percent)}%` }}
              />
            </div>
            <p className="sv-update-status-meta">
              {t('liveCard.percent', { percent: Math.round(status.percent) })} —{' '}
              {formatBytes(status.transferred)} / {formatBytes(status.total)} (
              {formatBytes(status.bytesPerSecond)}/s)
            </p>
          </div>
        )}

        {status.kind === 'ready' && (
          <div className="sv-update-status-content">
            <div className="sv-update-status-icon sv-update-status-icon--success">
              <IconCheck />
            </div>
            <div className="sv-update-status-body">
              <p className="sv-update-status-title">
                {t('update.ready', { version: status.version })}
              </p>
              <p className="sv-update-status-desc">{t('update.readyDesc')}</p>
            </div>
            <div className="sv-btn-group">
              <button type="button" className="sv-btn sv-btn--primary" onClick={handleInstall}>
                {t('update.installAndRestart')}
              </button>
            </div>
          </div>
        )}

        {status.kind === 'error' &&
          ((): React.JSX.Element => {
            const { message, detail } = describeError(status, t);
            return (
              <div className="sv-update-status-content">
                <div className="sv-update-status-icon sv-update-status-icon--error">
                  <IconAlertCircle />
                </div>
                <div className="sv-update-status-body">
                  <p className="sv-update-status-title">{t('update.errorTitle')}</p>
                  <p className="sv-update-status-desc">{message}</p>
                  {detail && <p className="sv-update-status-meta">{detail}</p>}
                </div>
                <div className="sv-btn-group">
                  <button
                    type="button"
                    className="sv-btn sv-btn--secondary"
                    onClick={() => void handleCheck()}
                  >
                    {t('common.retry')}
                  </button>
                  {status.category === 'signature' && (
                    <button
                      type="button"
                      className="sv-btn sv-btn--secondary"
                      onClick={handleCertificateGuide}
                    >
                      {t('update.trustCertificate')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="sv-btn sv-btn--primary"
                    onClick={handleManualDownload}
                  >
                    {t('update.manualDownload')}
                  </button>
                  {/* 0.11.2: update failures are the main reason to report. */}
                  <button
                    type="button"
                    className="sv-btn sv-btn--secondary"
                    data-testid="update-report-open"
                    onClick={() => setReportOpen(true)}
                  >
                    {t('errorReport.open')}
                  </button>
                </div>
              </div>
            );
          })()}
      </div>

      <p className="sv-sr-only" role="status" aria-live="polite" data-testid="update-announcement">
        {announcement}
      </p>

      {/* #153: an offline machine (air-gapped DC, blocking proxy) can stop
          looking by itself; the manual check above stays. */}
      {autoCheck !== null && (
        <div className="sv-form-group">
          <label className="sv-checkbox-label">
            <input
              type="checkbox"
              checked={autoCheck}
              aria-describedby="update-auto-check-hint"
              onChange={(e) => handleAutoCheck(e.target.checked)}
            />
            <span>{t('update.autoCheck')}</span>
          </label>
          <p id="update-auto-check-hint" className="sv-help-text">
            {t('update.autoCheckHint')}
          </p>
        </div>
      )}

      {/* Persistent manual-download escape hatch — always reachable, e.g. when
          the auto-updater can't finish (signature rejection, server down). */}
      <p className="sv-update-manual">
        <span className="sv-update-manual__hint">{t('update.manualDownloadHint')}</span>{' '}
        <button type="button" className="sv-btn sv-btn--ghost" onClick={handleManualDownload}>
          {t('update.manualDownload')}
        </button>
      </p>
      <ErrorReportDialog open={reportOpen} onClose={() => setReportOpen(false)} />
    </section>
  );
}
