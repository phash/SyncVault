// ---------------------------------------------------------------------------
// SyncVault — Allowed roots settings
// ---------------------------------------------------------------------------
// The user-facing half of `FilePathPolicy`. Until this existed the allowlist
// could only be changed through `PUT /api/settings/allowed-roots`, which no
// screen and no CLI command called — so a backup onto an external drive was
// unreachable without hand-editing the settings DB, and the failure only
// surfaced once the job had already run.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useServiceApi } from '../hooks/useServiceApi.js';
import type { AllowedRootUsage } from '../hooks/useServiceApi.js';
import { allowlistFullMax } from '../hooks/folder-access.js';
import { ConfirmDialog } from './ConfirmDialog.js';

async function pickFolder(): Promise<string | null> {
  try {
    return (await window.syncvault?.dialog?.openDirectory?.()) ?? null;
  } catch (err) {
    console.error('[AllowedRootsSettings] openDirectory failed:', err);
    return null;
  }
}

export function AllowedRootsSettings(): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();

  const [roots, setRoots] = useState<string[]>([]);
  const [usage, setUsage] = useState<AllowedRootUsage[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingRemoval, setPendingRemoval] = useState<string | null>(null);
  /**
   * APP-2: add/remove stay disabled until a GET succeeded. With a failed load
   * `roots` is `[]`, and "add" used to PUT `[newDir]` — which REPLACES the
   * whole list and silently revoked Documents and Desktop.
   */
  const [loadedOk, setLoadedOk] = useState(false);

  const load = useCallback(async () => {
    try {
      setRoots(await api.fetchAllowedRoots());
      setError(null);
      setLoadedOk(true);
    } catch {
      setError(t('settings.paths.errorLoad'));
      setLoadedOk(false);
      return;
    }
    try {
      setUsage(await api.fetchAllowedRootsUsage());
    } catch {
      // Usage is advisory — it only enriches the removal confirmation. Failing
      // to load it must not block the list or the add button.
      setUsage([]);
    }
  }, [api, t]);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * Writes the full list, never a delta. `GET` answers with the computed
   * defaults while nothing is stored and the first `PUT` freezes whatever it
   * receives, so sending only the added entry would silently drop the user's
   * Documents and Desktop roots.
   *
   * APP-2: the list is re-fetched right before the PUT and `change` is applied
   * to THAT, so an edit made elsewhere since this screen loaded (another
   * window, the job builder's "grant" button) is not lost. If the re-fetch
   * fails nothing is written.
   */
  const save = useCallback(
    async (change: (current: string[]) => string[]): Promise<boolean> => {
      setBusy(true);
      let next: string[];
      try {
        next = change(await api.fetchAllowedRoots());
      } catch {
        setError(t('settings.paths.errorLoad'));
        setBusy(false);
        return false;
      }
      try {
        await api.saveAllowedRoots(next);
        setRoots(next);
        setError(null);
        // Names shown in the removal dialog come from here; keep them current.
        try {
          setUsage(await api.fetchAllowedRootsUsage());
        } catch {
          setUsage([]);
        }
        return true;
      } catch (err) {
        // Review 2026-11-12 #107: a full list is fixable here — say so.
        const max = allowlistFullMax(err);
        setError(
          max === null ? t('settings.paths.errorSave') : t('settings.paths.errorFull', { max }),
        );
        return false;
      } finally {
        setBusy(false);
      }
    },
    [api, t],
  );

  const handleAdd = useCallback(async () => {
    if (!loadedOk) return;
    const dir = await pickFolder();
    if (!dir) return;
    if (roots.includes(dir)) return;

    // Ask the service rather than deciding here: a folder the OS denylist
    // protects would be stored as a root and grant nothing, because the
    // denylist runs before the allowlist inside `resolveSafePath`.
    const status = await api.checkPathAllowed(dir);
    if (status === 'denied') {
      setError(t('settings.paths.errorDenied', { path: dir }));
      return;
    }

    await save((current) => (current.includes(dir) ? current : [...current, dir]));
  }, [api, loadedOk, roots, save, t]);

  const confirmRemoval = useCallback(async () => {
    const target = pendingRemoval;
    setPendingRemoval(null);
    if (!target || !loadedOk) return;
    await save((current) => current.filter((root) => root !== target));
  }, [pendingRemoval, loadedOk, save]);

  const affectedNames = (root: string): string[] =>
    (usage.find((entry) => entry.root === root)?.entities ?? []).map((entity) => entity.name);

  const removalMessage = (root: string): string => {
    const names = affectedNames(root);
    const consequence =
      names.length > 0
        ? t('settings.paths.removeAffected', { jobs: names.join(', ') })
        : t('settings.paths.removeNone');
    return `${t('settings.paths.removeMessage', { path: root })} ${consequence}`;
  };

  return (
    <div className="sv-section-card" data-testid="allowed-roots">
      <h3 className="sv-section-card__title">{t('settings.paths.title')}</h3>
      <p className="sv-help-text">{t('settings.paths.intro')}</p>

      {error && (
        <p
          className="sv-status-message sv-status-message--error"
          role="alert"
          data-testid="allowed-roots-error"
        >
          {error}
          {!loadedOk && (
            <>
              {' '}
              <button
                type="button"
                className="sv-btn sv-btn--secondary sv-btn--sm"
                onClick={() => void load()}
                data-testid="allowed-roots-retry"
              >
                {t('common.retry')}
              </button>
            </>
          )}
        </p>
      )}

      {!loadedOk ? null : roots.length === 0 ? (
        <p className="sv-help-text" data-testid="allowed-roots-empty">
          {t('settings.paths.empty')}
        </p>
      ) : (
        <ul className="sv-allowed-roots">
          {roots.map((root) => (
            <li key={root} className="sv-allowed-roots__item" data-testid="allowed-root-row">
              <span className="sv-allowed-roots__path">{root}</span>
              <button
                type="button"
                className="sv-btn sv-btn--ghost"
                onClick={() => setPendingRemoval(root)}
                disabled={busy || !loadedOk}
                aria-label={t('settings.paths.removeAria', { path: root })}
                data-testid="allowed-root-remove"
              >
                <span aria-hidden="true">✕</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      <button
        type="button"
        className="sv-btn sv-btn--primary"
        onClick={() => void handleAdd()}
        disabled={busy || !loadedOk}
        data-testid="allowed-roots-add"
      >
        {t('settings.paths.add')}
      </button>

      {pendingRemoval && (
        <ConfirmDialog
          title={t('settings.paths.removeTitle')}
          message={removalMessage(pendingRemoval)}
          confirmLabel={t('settings.paths.removeConfirm')}
          cancelLabel={t('settings.paths.removeCancel')}
          variant="danger"
          onConfirm={() => void confirmRemoval()}
          onCancel={() => setPendingRemoval(null)}
        />
      )}
    </div>
  );
}
