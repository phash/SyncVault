// ---------------------------------------------------------------------------
// SyncVault — Page Skeleton (Suspense fallback)
// ---------------------------------------------------------------------------
// Shown while a lazy-loaded page chunk is being fetched.
// ---------------------------------------------------------------------------

import React from 'react';
import { useTranslation } from 'react-i18next';

export function PageSkeleton(): React.JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="sv-page-skeleton" role="status" aria-live="polite">
      <div className="sv-page-skeleton__spinner" aria-hidden="true" />
      <p className="sv-page-skeleton__label">{t('common.loading', 'Lade …')}</p>
    </div>
  );
}
