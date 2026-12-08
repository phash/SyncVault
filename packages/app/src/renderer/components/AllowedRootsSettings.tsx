// ---------------------------------------------------------------------------
// SyncVault — Allowed roots settings
// ---------------------------------------------------------------------------
// The user-facing half of `FilePathPolicy`. Until this existed the allowlist
// could only be changed through `PUT /api/settings/allowed-roots`, which no
// screen and no CLI command called — so a backup onto an external drive was
// unreachable without hand-editing the settings DB, and the failure only
// surfaced once the job had already run.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { shareRootOf } from '../utils/network-shares.js';
import { useServiceApi } from '../hooks/useServiceApi.js';
import type { AllowedRootUsage, PathCheck } from '../hooks/useServiceApi.js';
import { allowlistFullMax, isDriveUnreachable } from '../hooks/folder-access.js';
import { useServiceLink } from '../hooks/useServiceLink.js';
import { isUncPath, sameFolder } from '../utils/folders.js';
import { ConfirmDialog } from './ConfirmDialog.js';

async function pickFolder(): Promise<string | null> {
  try {
    return (await window.syncvault?.dialog?.openDirectory?.()) ?? null;
  } catch (err) {
    console.error('[AllowedRootsSettings] openDirectory failed:', err);
    return null;
  }
}

export interface AllowedRootsSettingsProps {
  /**
   * WP10 10c: a picked folder lies on a network share nobody registered yet.
   * Called with its `\\server\share` root so the Netzwerkfreigaben section
   * below opens prefilled.
   */
  onRegisterShare?: (uncRoot: string) => void;
}

export function AllowedRootsSettings({
  onRegisterShare,
}: AllowedRootsSettingsProps = {}): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();

  const [roots, setRoots] = useState<string[]>([]);
  const [usage, setUsage] = useState<AllowedRootUsage[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** Review 2026-11-12 #124: a non-error answer to "add", e.g. already listed. */
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingRemoval, setPendingRemoval] = useState<string | null>(null);
  /**
   * APP-2: add/remove stay disabled until a GET succeeded. With a failed load
   * `roots` is `[]`, and "add" used to PUT `[newDir]` — which REPLACES the
   * whole list and silently revoked Documents and Desktop.
   */
  const [loadedOk, setLoadedOk] = useState(false);

  /**
   * Review 2026-11-12 #80: can SyncVault (in service mode: the service
   * account) really use each root? Only the check endpoint answers that; the
   * answer is advisory and never blocks the list or the add button. A failed
   * or unknown check shows nothing. Stored roots are probed only in service
   * mode (each check creates and removes a probe file); a newly added folder
   * is checked in every mode.
   */
  const [access, setAccess] = useState<Record<string, PathCheck>>({});
  const [grantingRoot, setGrantingRoot] = useState<string | null>(null);
  const [grantError, setGrantError] = useState<{ root: string; message: string } | null>(null);
  const link = useServiceLink();
  const serviceMode = link === 'paired' || link === 'needs-pairing';
  const checkRound = useRef(0);
  const [userSees, setUserSees] = useState<Record<string, boolean>>({});

  const checkRoots = useCallback(
    async (list: readonly string[]): Promise<void> => {
      const round = ++checkRound.current;
      const answers = await Promise.all(
        list.map(async (root) => [root, await api.checkPath(root)] as const),
      );
      if (round !== checkRound.current) return;
      setAccess((current) => ({ ...current, ...Object.fromEntries(answers) }));
      // Review 2026-11-12 #80: in service mode a folder the service does not
      // find may be a drive letter mapped only in the user's session (M:).
      // Only an existence hint, like FolderAccessNotice (#78).
      if (!serviceMode) return;
      const seen = await Promise.all(
        answers
          .filter(([, a]) => a.access === 'missing')
          .map(
            async ([root]) =>
              [
                root,
                await (window.syncvault?.fs?.existsForUser?.(root) ?? Promise.resolve(false)).catch(
                  () => false,
                ),
              ] as const,
          ),
      );
      if (round !== checkRound.current || seen.length === 0) return;
      setUserSees((current) => ({ ...current, ...Object.fromEntries(seen) }));
    },
    [api, serviceMode],
  );

  useEffect(() => {
    if (!serviceMode || !loadedOk || roots.length === 0) return;
    void checkRoots(roots);
  }, [checkRoots, loadedOk, roots, serviceMode]);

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
      // A notice about the list as it was no longer holds once it changes.
      setNotice(null);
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
          isDriveUnreachable(err)
            ? t('simpleJob.access.driveUnreachable')
            : max === null
              ? t('settings.paths.errorSave')
              : t('settings.paths.errorFull', { max }),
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
    setNotice(null);
    // Review 2026-11-12 #124 / #156: a folder already listed (in any case)
    // is not stored again — and the user is told, instead of nothing at all.
    const listed = roots.find((root) => sameFolder(root, dir));
    if (listed !== undefined) {
      setError(null);
      // Allowed is not "nothing more to do" while the row says the folder
      // cannot be used (service access, a missing folder): asked again now.
      let answer: Awaited<ReturnType<typeof api.checkPath>> | null = null;
      try {
        answer = await api.checkPath(listed);
        const fresh = answer;
        setAccess((current) => ({ ...current, [listed]: fresh }));
      } catch {
        answer = null;
      }
      const usable =
        answer === null || (answer.access !== 'missing' && answer.access !== 'no-access');
      setNotice(
        t(usable ? 'settings.paths.alreadyAllowed' : 'settings.paths.alreadyAllowedSeeNote', {
          path: listed,
        }),
      );
      return;
    }

    // Ask the service rather than deciding here: a folder the OS denylist
    // protects would be stored as a root and grant nothing, because the
    // denylist runs before the allowlist inside `resolveSafePath`.
    // One request answers both the policy verdict and the access (#80).
    const answer = await api.checkPath(dir);
    // Review 2026-11-12 #0: the drive did not reply — the grant would be refused.
    if (answer.status === 'unreachable') {
      setError(t('simpleJob.access.driveUnreachable'));
      return;
    }
    if (answer.status === 'denied') {
      // WP10 10c: an unregistered share is registered with its credentials
      // in the section below — handed over prefilled.
      const shareRoot =
        answer.reason === 'network-path' && answer.hint === 'register-share'
          ? shareRootOf(dir)
          : null;
      if (shareRoot !== null && onRegisterShare !== undefined) {
        setError(null);
        setNotice(t('settings.paths.networkShareBelow'));
        onRegisterShare(shareRoot);
        return;
      }
      // Review 2026-11-12 #17: a network share is not a system folder — say
      // what works instead, as the job builder does.
      setError(
        answer.reason === 'network-path'
          ? t('simpleJob.access.networkPath')
          : t('settings.paths.errorDenied', { path: dir }),
      );
      return;
    }

    const saved = await save((current) =>
      current.some((root) => sameFolder(root, dir)) ? current : [...current, dir],
    );
    if (!saved) return;
    // Review 2026-11-12 #153: outside the allowlist the service only lists a
    // folder (it writes nothing into a folder nobody granted), so ask again
    // now that it is granted — that answer carries the write half.
    const granted = await api.checkPath(dir);
    setAccess((current) => ({ ...current, [dir]: granted }));
  }, [api, loadedOk, onRegisterShare, roots, save, t]);

  const handleServiceGrant = useCallback(
    async (root: string): Promise<void> => {
      setGrantingRoot(root);
      setGrantError(null);
      try {
        const result = await window.syncvault?.service?.grant?.([root]);
        if (result?.ok === true) {
          const answer = await api.checkPath(root);
          setAccess((current) => ({ ...current, [root]: answer }));
        } else {
          setGrantError({
            root,
            message:
              result?.error === 'cancelled'
                ? t('simpleJob.access.serviceGrantCancelled')
                : result?.error === 'refused'
                  ? t('simpleJob.access.serviceGrantRefused')
                  : result?.error === 'mapped-drive'
                    ? t('simpleJob.access.serviceCannotSeeDrive')
                    : t('simpleJob.access.grantError'),
          });
        }
      } catch {
        setGrantError({ root, message: t('simpleJob.access.grantError') });
      } finally {
        setGrantingRoot(null);
      }
    },
    [api, t],
  );

  /** The row's access note, or null when there is nothing to say. */
  const accessNote = (root: string): string | null => {
    const answer = access[root];
    if (!answer) return null;
    if (answer.access === 'missing') {
      return serviceMode && userSees[root] === true
        ? t('simpleJob.access.serviceCannotSeeDrive')
        : t('settings.paths.accessMissing');
    }
    if (answer.access !== 'no-access') return null;
    if (answer.readable === true) return t('settings.paths.accessReadOnly');
    return serviceMode ? t('simpleJob.access.serviceNoAccess') : t('simpleJob.access.noPermission');
  };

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

      {notice && (
        <p className="sv-status-message" role="status" data-testid="allowed-roots-notice">
          <span aria-hidden="true">ⓘ </span>
          {notice}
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
              {accessNote(root) !== null && (
                <span className="sv-allowed-roots__access" data-testid="allowed-root-access">
                  <span aria-hidden="true">⚠ </span>
                  {accessNote(root)}
                </span>
              )}
              {serviceMode && access[root]?.access === 'no-access' && !isUncPath(root) && (
                <button
                  type="button"
                  className="sv-btn sv-btn--secondary sv-btn--sm"
                  onClick={() => void handleServiceGrant(root)}
                  disabled={grantingRoot !== null}
                  aria-busy={grantingRoot === root}
                  data-testid="allowed-root-service-grant"
                >
                  {grantingRoot === root
                    ? t('simpleJob.access.granting')
                    : t('simpleJob.access.serviceGrant')}
                </button>
              )}
              {grantError?.root === root && (
                <span role="alert" data-testid="allowed-root-grant-error">
                  {grantError.message}
                </span>
              )}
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
