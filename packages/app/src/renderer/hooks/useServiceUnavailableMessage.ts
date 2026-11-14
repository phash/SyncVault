// ---------------------------------------------------------------------------
// useServiceUnavailableMessage — "not reachable" in the words of the mode
// (review 2026-11-12 #99)
// ---------------------------------------------------------------------------
// A first load that failed said "Service nicht erreichbar. Bitte starten Sie
// den SyncVault-Dienst." — also in the default (embedded) mode, where there
// is no Windows service to start: SyncVault runs its engine itself and is
// usually still starting. Linked to the Windows Service the old advice holds.
//
// The pages keep storing `common.serviceUnavailable` as their error; this
// maps it at render time, so a page's load callback does not change identity
// (and reload) when the link answer arrives.
// ---------------------------------------------------------------------------

import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useServiceLink } from './useServiceLink.js';

/** Maps the stored "service unavailable" text to the one for this mode. */
export function useServiceUnavailableMessage(): (message: string) => string {
  const { t } = useTranslation();
  const link = useServiceLink();
  const usesWindowsService = link !== null && link !== 'embedded';
  return useCallback(
    (message: string): string =>
      message === t('common.serviceUnavailable') && !usesWindowsService
        ? t('common.appServiceUnavailable')
        : message,
    [t, usesWindowsService],
  );
}
