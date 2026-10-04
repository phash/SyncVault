// ---------------------------------------------------------------------------
// SyncVault — app-level update notifications (APP-21)
// ---------------------------------------------------------------------------
// The Update page listened for `update:available` only while it was open, and
// nothing listened for `update:backup-failed` at all — the user never learned
// that the safety backup before an update had failed. This hook is mounted
// once in the AppShell and uses the preload's per-listener subscriptions, so
// it never tears down the Update page's own listeners (or vice versa).
// ---------------------------------------------------------------------------

import { useEffect, useState } from 'react';

export interface UpdateNotifications {
  /** Version of an available update, or null. */
  availableVersion: string | null;
  /** Message of a failed pre-update config backup, or null. */
  backupFailed: { version?: string; message?: string } | null;
  dismissBackupFailed: () => void;
}

export function useUpdateNotifications(): UpdateNotifications {
  const [availableVersion, setAvailableVersion] = useState<string | null>(null);
  const [backupFailed, setBackupFailed] = useState<UpdateNotifications['backupFailed']>(null);

  useEffect(() => {
    const update = window.syncvault?.update;
    const offAvailable = update?.onAvailable?.((info) => {
      setAvailableVersion(typeof info.version === 'string' ? info.version : '');
    });
    const offBackup = update?.onBackupFailed?.((info) => setBackupFailed(info));
    return () => {
      offAvailable?.();
      offBackup?.();
    };
  }, []);

  return { availableVersion, backupFailed, dismissBackupFailed: () => setBackupFailed(null) };
}
