// ---------------------------------------------------------------------------
// SyncVault — Folder access notice
// ---------------------------------------------------------------------------
// Sits under a folder field in the job builder and answers, before the job is
// ever saved, whether SyncVault may actually use the chosen folder.
//
// Without it the answer arrived only after a run had failed: the picker
// accepted any folder, `validateSimpleForm` never consulted the allowlist, and
// `PATH_NOT_ALLOWED` surfaced in the live log of a job the user believed was
// working. For a backup tool that delay is the whole problem.
//
// The component is advisory. When the check cannot be made it renders nothing
// — the sync engine enforces the policy regardless, and a false warning on a
// good folder costs more trust than a missing hint.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useServiceApi } from '../hooks/useServiceApi.js';
import type { PathCheckStatus } from '../hooks/useServiceApi.js';

export interface FolderAccessNoticeProps {
  /** The folder to check. Empty / undefined means "nothing chosen yet". */
  path: string | null | undefined;
}

/** Delay between the last change of `path` and the allowlist check. */
const CHECK_DEBOUNCE_MS = 400;

/** A verdict, tagged with the folder it is about. */
interface Verdict {
  path: string;
  status: PathCheckStatus;
}

export function FolderAccessNotice({ path }: FolderAccessNoticeProps): React.JSX.Element | null {
  const { t } = useTranslation();
  const api = useServiceApi();

  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [granting, setGranting] = useState(false);
  const [failure, setFailure] = useState<{ path: string; message: string } | null>(null);

  useEffect(() => {
    if (!path) return;
    let cancelled = false;

    // APP-25: debounced — a typed path changes on every keystroke, and one
    // check per keystroke flooded the service with checks for half-typed
    // folders. A pick from the dialog waits the same short moment.
    const timer = setTimeout(() => {
      void api.checkPathAllowed(path).then((status) => {
        // The user can pick another folder while this is in flight; a late
        // answer about the previous one would contradict the field.
        if (!cancelled) setVerdict({ path, status });
      });
    }, CHECK_DEBOUNCE_MS);

    return (): void => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, path]);

  const handleGrant = useCallback(async () => {
    if (!path) return;
    setGranting(true);
    setFailure(null);
    try {
      const current = await api.fetchAllowedRoots();
      // Append. `PUT` replaces the whole list, so sending just this folder
      // would revoke every root the user already had.
      await api.saveAllowedRoots(current.includes(path) ? current : [...current, path]);
      setVerdict({ path, status: await api.checkPathAllowed(path) });
    } catch {
      setFailure({ path, message: t('simpleJob.access.grantError') });
    } finally {
      setGranting(false);
    }
  }, [api, path, t]);

  // Both pieces of state are keyed by the folder they describe, and anything
  // about a different folder is ignored rather than cleared in an effect. The
  // warning names no path, so a verdict left over from the previously chosen
  // folder would read as a verdict about the current one — for the window
  // between the field changing and the new check returning.
  const status: PathCheckStatus = path && verdict?.path === path ? verdict.status : 'unknown';
  const error = path && failure?.path === path ? failure.message : null;

  if (status === 'allowed' || status === 'unknown') return null;

  return (
    <div className="sv-folder-access" data-testid="folder-access-notice">
      <p className="sv-error-text" role="alert">
        {status === 'denied' ? t('simpleJob.access.denied') : t('simpleJob.access.notAllowed')}
      </p>

      {/* No button for a protected folder: granting it would be stored and
          still refused, because the denylist runs before the allowlist. */}
      {status === 'not-allowed' && (
        <button
          type="button"
          className="sv-btn sv-btn--secondary"
          onClick={() => void handleGrant()}
          disabled={granting}
          data-testid="folder-access-grant"
        >
          {granting ? t('simpleJob.access.granting') : t('simpleJob.access.grant')}
        </button>
      )}

      {error && (
        <p className="sv-error-text" role="alert" data-testid="folder-access-error">
          {error}
        </p>
      )}
    </div>
  );
}
