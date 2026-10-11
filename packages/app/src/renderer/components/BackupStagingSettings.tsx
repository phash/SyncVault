// packages/app/src/renderer/components/BackupStagingSettings.tsx
// ---------------------------------------------------------------------------
// SyncVault — Work folder for archives (Settings › Folders & access)
// ---------------------------------------------------------------------------
// 0.10.4 §C.1. Packed backups are built here, then copied to the destination
// in one piece and checked by hash. The service validates and stores the
// folder; the renderer never decides itself whether a folder is acceptable —
// one containment implementation, in the service (same reason as the
// allowlist check).
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ServiceApiError, useServiceApi } from '../hooks/useServiceApi.js';
import type { BackupStagingInfo } from '../hooks/useServiceApi.js';

async function pickFolder(): Promise<string | null> {
  try {
    return (await window.syncvault?.dialog?.openDirectory?.()) ?? null;
  } catch (err) {
    console.error('[BackupStagingSettings] openDirectory failed:', err);
    return null;
  }
}

/** Names of the jobs a refused folder collides with, from the 400 body. */
function conflictNames(err: ServiceApiError): string[] {
  const details = err.body?.['details'];
  if (!Array.isArray(details)) return [];
  const names: string[] = [];
  for (const entry of details as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const name = (entry as Record<string, unknown>)['name'];
    if (typeof name === 'string') names.push(name);
  }
  return names;
}

export function BackupStagingSettings(): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();
  const [info, setInfo] = useState<BackupStagingInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    try {
      setInfo(await api.fetchBackupStaging());
      setError(null);
    } catch {
      setInfo(null);
      setError(t('settings.staging.errorLoad'));
    }
  }, [api, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = useCallback(
    async (next: string | null): Promise<void> => {
      setBusy(true);
      try {
        await api.saveBackupStaging(next);
        await load();
      } catch (err) {
        if (err instanceof ServiceApiError && err.code === 'staging-inside-job-folder') {
          setError(
            t('settings.staging.errorInsideJob', {
              path: next ?? '',
              jobs: conflictNames(err).join(', '),
            }),
          );
        } else if (
          err instanceof ServiceApiError &&
          (err.code === 'staging-not-usable' || err.code === 'staging-not-absolute')
        ) {
          setError(t('settings.staging.errorNotUsable', { path: next ?? '' }));
        } else if (err instanceof ServiceApiError && err.code === 'staging-no-access') {
          setError(t('settings.staging.errorNoAccess', { path: next ?? '' }));
        } else {
          setError(t('settings.staging.errorSave'));
        }
      } finally {
        setBusy(false);
      }
    },
    [api, load, t],
  );

  const handlePick = useCallback(async (): Promise<void> => {
    const dir = await pickFolder();
    if (!dir) return;
    await save(dir);
  }, [save]);

  return (
    <div className="sv-section-card" data-testid="backup-staging">
      <h3 className="sv-section-card__title">{t('settings.staging.title')}</h3>
      <p className="sv-help-text">{t('settings.staging.intro')}</p>

      {error && (
        <p
          className="sv-status-message sv-status-message--error"
          role="alert"
          data-testid="backup-staging-error"
        >
          {error}
          {info === null && (
            <>
              {' '}
              <button
                type="button"
                className="sv-btn sv-btn--secondary sv-btn--sm"
                onClick={() => void load()}
                data-testid="backup-staging-retry"
              >
                {t('common.retry')}
              </button>
            </>
          )}
        </p>
      )}

      {info !== null && (
        <ul className="sv-allowed-roots">
          <li className="sv-allowed-roots__item">
            <span className="sv-allowed-roots__path" data-testid="backup-staging-path">
              {info.effective}
            </span>
            {info.stored === null && (
              <span className="sv-badge" data-testid="backup-staging-default">
                {t('settings.staging.defaultBadge')}
              </span>
            )}
          </li>
        </ul>
      )}

      <button
        type="button"
        className="sv-btn sv-btn--primary"
        onClick={() => void handlePick()}
        disabled={busy || info === null}
        data-testid="backup-staging-pick"
      >
        {t('settings.staging.pick')}
      </button>
      {info !== null && info.stored !== null && (
        <>
          {' '}
          <button
            type="button"
            className="sv-btn sv-btn--secondary"
            onClick={() => void save(null)}
            disabled={busy}
            data-testid="backup-staging-reset"
          >
            {t('settings.staging.reset')}
          </button>
        </>
      )}
    </div>
  );
}
