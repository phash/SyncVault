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
import type { PathAccess, PathCheck, PathCheckStatus } from '../hooks/useServiceApi.js';
import { useServiceLink } from '../hooks/useServiceLink.js';
import { allowlistFullMax, grantFolder, isDriveUnreachable } from '../hooks/folder-access.js';
import { shareRootOf } from '../utils/network-shares.js';
import { NetworkShareForm } from './NetworkSharesSettings.js';
import { Modal } from './ui/Modal.js';

export interface FolderAccessNoticeProps {
  /** The folder to check. Empty / undefined means "nothing chosen yet". */
  path: string | null | undefined;
  /**
   * The user picked `path` in the folder dialog. That pick is the consent, so
   * a folder outside the allowlist is granted on the spot instead of waiting
   * for a second click the user did not know they still owed — the backup
   * then failed at night with PATH_NOT_ALLOWED. Never set for a typed path.
   * A protected (`denied`) folder is never granted; a failed grant is tried
   * once and then leaves the button and the error, as a manual one does.
   */
  autoGrant?: boolean;
  /**
   * What the folder is for (review 2026-11-12 #78). A missing SOURCE is a
   * typo or an absent drive and every run would fail; a missing DESTINATION
   * is created on the first run. Defaults to `destination`.
   */
  purpose?: 'source' | 'destination';
  /**
   * Whether the job writes into this folder. A one-way job only reads its
   * source, so a readable but read-only source is fine. Defaults to true.
   */
  needsWrite?: boolean;
}

/** Delay between the last change of `path` and the allowlist check. */
const CHECK_DEBOUNCE_MS = 400;

/** A verdict, tagged with the folder it is about. */
interface Verdict {
  path: string;
  status: PathCheckStatus;
  /** Only asked for an allowed folder: can the service itself reach it? */
  access?: PathAccess;
  /** Why a denied folder is denied. */
  reason?: PathCheck['reason'];
  /** WP10: an unregistered network share — offer to register it. */
  hint?: PathCheck['hint'];
  /** WP10: the folder lies on a registered share (never probed). */
  onShare?: boolean;
  readable?: boolean;
  writable?: boolean;
  /** Service mode, folder missing for the service: does the USER see it? */
  userSees?: boolean;
}

export function FolderAccessNotice({
  path,
  autoGrant = false,
  purpose = 'destination',
  needsWrite = true,
}: FolderAccessNoticeProps): React.JSX.Element | null {
  const { t } = useTranslation();
  const api = useServiceApi();

  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [granting, setGranting] = useState(false);
  const [failure, setFailure] = useState<{ path: string; message: string } | null>(null);
  /** WP10 10c: the share root the "Freigabe einrichten" dialog registers. */
  const [shareDialogRoot, setShareDialogRoot] = useState<string | null>(null);
  // F4: follows link changes pushed by main (null until the first answer).
  const link = useServiceLink();

  /**
   * The policy verdict plus, for an allowed folder, the service's own access —
   * one request (review 2026-11-12 #100): each check creates and removes a
   * probe file in the folder, and counts against the rate limit.
   */
  const serviceMode = link === 'paired' || link === 'needs-pairing';
  const check = useCallback(
    async (p: string): Promise<Verdict> => {
      const { status, access, reason, hint, onShare, readable, writable } = await api.checkPath(p);
      if (status === 'denied') {
        return {
          path: p,
          status,
          ...(reason === undefined ? {} : { reason }),
          ...(hint === undefined ? {} : { hint }),
        };
      }
      // WP10 10c: a folder on a registered share is never probed (no access
      // to a share before the run's credentialed connect).
      if (onShare === true) return { path: p, status, onShare: true };
      // #78: in service mode, a folder the service does not find may be one
      // only the user sees (a drive letter mapped in their session).
      const userSees =
        serviceMode && access === 'missing'
          ? await (window.syncvault?.fs?.existsForUser?.(p) ?? Promise.resolve(false)).catch(
              () => false,
            )
          : undefined;
      return {
        path: p,
        status,
        access,
        ...(readable === undefined ? {} : { readable }),
        ...(writable === undefined ? {} : { writable }),
        ...(userSees === undefined ? {} : { userSees }),
      };
    },
    [api, serviceMode],
  );

  /** Append `p` to the allowlist — the FULL list goes out (`PUT` replaces). */
  const grant = useCallback((p: string): Promise<void> => grantFolder(api, p), [api]);

  /** A refused grant: name a full list (#107), else the generic failure. */
  const grantFailure = useCallback(
    (err: unknown): string => {
      if (isDriveUnreachable(err)) return t('simpleJob.access.driveUnreachable');
      const max = allowlistFullMax(err);
      return max === null
        ? t('simpleJob.access.grantError')
        : t('simpleJob.access.grantListFull', { max });
    },
    [t],
  );

  useEffect(() => {
    if (!path) return;
    let cancelled = false;

    // APP-25: debounced — a typed path changes on every keystroke, and one
    // check per keystroke flooded the service with checks for half-typed
    // folders. A pick from the dialog waits the same short moment.
    const timer = setTimeout(() => {
      void (async (): Promise<void> => {
        let next = await check(path);
        // The user can pick another folder while this is in flight; a late
        // answer about the previous one would contradict the field.
        if (cancelled) return;
        // Once per check: a failed grant does not re-run this effect, so it
        // cannot turn into a retry loop.
        if (autoGrant && next.status === 'not-allowed') {
          setGranting(true);
          try {
            await grant(path);
            next = await check(path);
          } catch (err) {
            if (!cancelled) setFailure({ path, message: grantFailure(err) });
          } finally {
            setGranting(false);
          }
          if (cancelled) return;
        }
        setVerdict(next);
      })();
    }, CHECK_DEBOUNCE_MS);

    return (): void => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [autoGrant, check, grant, grantFailure, path]);

  // SEC-6: grant the SERVICE ACCOUNT access through an administrator's
  // consent (UAC) — `syncvault service grant <folder>`.
  const handleServiceGrant = useCallback(async () => {
    if (!path) return;
    setGranting(true);
    setFailure(null);
    try {
      // Review B1: the right this field needs travels with the folder.
      const result = await window.syncvault?.service?.grant?.([{ path, needsWrite }]);
      if (result?.ok === true) {
        setVerdict(await check(path));
      } else {
        setFailure({
          path,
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
      setFailure({ path, message: t('simpleJob.access.grantError') });
    } finally {
      setGranting(false);
    }
  }, [check, needsWrite, path, t]);

  /** The drive did not answer: check again (and grant a picked folder). */
  const handleRecheck = useCallback(async () => {
    if (!path) return;
    setGranting(true);
    setFailure(null);
    try {
      let next = await check(path);
      if (autoGrant && next.status === 'not-allowed') {
        try {
          await grant(path);
          next = await check(path);
        } catch (err) {
          setFailure({ path, message: grantFailure(err) });
        }
      }
      setVerdict(next);
    } finally {
      setGranting(false);
    }
  }, [autoGrant, check, grant, grantFailure, path]);

  const handleGrant = useCallback(async () => {
    if (!path) return;
    setGranting(true);
    setFailure(null);
    try {
      await grant(path);
      setVerdict(await check(path));
    } catch (err) {
      setFailure({ path, message: grantFailure(err) });
    } finally {
      setGranting(false);
    }
  }, [check, grant, grantFailure, path]);

  /** WP10 10c: the share was registered — the folder is checked again. */
  const handleShareSaved = useCallback(async () => {
    setShareDialogRoot(null);
    if (!path) return;
    setVerdict(await check(path));
  }, [check, path]);

  // Both pieces of state are keyed by the folder they describe, and anything
  // about a different folder is ignored rather than cleared in an effect. The
  // warning names no path, so a verdict left over from the previously chosen
  // folder would read as a verdict about the current one — for the window
  // between the field changing and the new check returning.
  const status: PathCheckStatus = path && verdict?.path === path ? verdict.status : 'unknown';
  const access = path && verdict?.path === path ? verdict.access : undefined;
  const current = path && verdict?.path === path ? verdict : null;
  const reason = current?.reason;
  const error = path && failure?.path === path ? failure.message : null;

  // #78: a folder that does not exist (for the service). No grant button: a
  // grant cannot create a folder or show the service a user's drive letter.
  if (access === 'missing' && (status === 'allowed' || status === 'not-allowed')) {
    const message =
      serviceMode && current?.userSees === true
        ? t('simpleJob.access.serviceCannotSeeDrive')
        : purpose === 'source'
          ? t('simpleJob.access.sourceMissing')
          : null;
    if (message !== null) {
      return (
        <div className="sv-folder-access" data-testid="folder-access-notice">
          <p className="sv-error-text" role="alert">
            <span aria-hidden="true">⚠</span> {message}
          </p>
        </div>
      );
    }
  }

  // Review 2026-11-12 #0: the folder's drive did not reply. No grant button:
  // the service did not look at the folder, and a grant would not wake it.
  // Picking the same folder again changes no prop, so the check is offered
  // here once the drive is back.
  if (status === 'unreachable') {
    return (
      <div className="sv-folder-access" data-testid="folder-access-notice">
        <p className="sv-error-text" role="alert">
          <span aria-hidden="true">⚠</span> {t('simpleJob.access.driveUnreachable')}
        </p>
        <button
          type="button"
          className="sv-btn sv-btn--secondary"
          onClick={() => void handleRecheck()}
          disabled={granting}
          data-testid="folder-access-recheck"
        >
          {t('simpleJob.access.recheck')}
        </button>
      </div>
    );
  }

  // #78: a source a one-way job only reads may be read-only.
  const readOnlyIsFine = !needsWrite && current?.readable === true && current.writable === false;

  if (status === 'allowed' && access === 'no-access' && !readOnlyIsFine) {
    return (
      <div className="sv-folder-access" data-testid="folder-access-notice">
        <p className="sv-error-text" role="alert">
          {serviceMode ? t('simpleJob.access.serviceNoAccess') : t('simpleJob.access.noPermission')}
        </p>
        {serviceMode && (
          <button
            type="button"
            className="sv-btn sv-btn--secondary"
            onClick={() => void handleServiceGrant()}
            disabled={granting}
            data-testid="folder-access-service-grant"
          >
            {granting ? t('simpleJob.access.serviceGranting') : t('simpleJob.access.serviceGrant')}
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

  // WP10 10c: a folder on a registered share. Not a warning — the service
  // connects with the stored credentials at the start of every run.
  if (status === 'allowed' && current?.onShare === true) {
    return (
      <p className="sv-help-text" role="status" data-testid="folder-access-share-info">
        {t('simpleJob.access.networkShareInfo')}
      </p>
    );
  }

  if (status === 'allowed' || status === 'unknown') return null;

  // WP10 10c: an unregistered share. The way out is registering it with the
  // NAS user and password — never a drive letter the service cannot see.
  const registerRoot =
    status === 'denied' && reason === 'network-path' && current?.hint === 'register-share' && path
      ? shareRootOf(path)
      : null;
  if (registerRoot !== null) {
    return (
      <div className="sv-folder-access" data-testid="folder-access-notice">
        <p className="sv-error-text" role="alert">
          <span aria-hidden="true">⚠</span> {t('simpleJob.access.networkShareRegister')}
        </p>
        <button
          type="button"
          className="sv-btn sv-btn--secondary"
          onClick={() => setShareDialogRoot(registerRoot)}
          data-testid="folder-access-register-share"
        >
          {t('simpleJob.access.networkShareSetUp')}
        </button>
        <Modal
          open={shareDialogRoot !== null}
          onClose={() => setShareDialogRoot(null)}
          title={t('settings.shares.dialogTitle')}
        >
          <NetworkShareForm
            initialRoot={shareDialogRoot ?? registerRoot}
            focusFirst
            onSaved={() => void handleShareSaved()}
          />
        </Modal>
      </div>
    );
  }

  return (
    <div className="sv-folder-access" data-testid="folder-access-notice">
      <p className="sv-error-text" role="alert">
        {status === 'denied'
          ? reason === 'network-path'
            ? t('simpleJob.access.networkPath')
            : t('simpleJob.access.denied')
          : t('simpleJob.access.notAllowed')}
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
