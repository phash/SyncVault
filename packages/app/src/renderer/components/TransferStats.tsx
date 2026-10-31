// ---------------------------------------------------------------------------
// SyncVault — "Jetzt · Ø" line of a live transfer
// ---------------------------------------------------------------------------
//   Jetzt 48.2 MB/s · Ø 41.7 MB/s        normal
//   Jetzt ≈ 61.0 MB/s · Ø 41.7 MB/s      estimate (pack)
//   ▲ 0 B/s · seit 2 min                 stall — text AND warning colour
//   kopiere a.iso (4.0 GB)               one large file in flight
// ---------------------------------------------------------------------------

import React from 'react';
import { useTranslation } from 'react-i18next';
import { formatBytes } from '../utils/format.js';
import { formatStallDuration } from '../utils/live-transfer.js';

interface TransferStatsProps {
  current: number | null;
  average: number | null;
  approximate: boolean;
  stalledForMs: number | null;
  bigFile: { name: string; bytes: number } | null;
}

function speed(value: number | null): string {
  return value === null ? '—' : `${formatBytes(value)}/s`;
}

export function TransferStats({
  current,
  average,
  approximate,
  stalledForMs,
  bigFile,
}: TransferStatsProps): React.JSX.Element {
  const { t } = useTranslation();

  if (bigFile !== null) {
    return (
      <p className="sv-transfer" data-testid="transfer-stats">
        {t('liveCard.bigFile', { name: bigFile.name, size: formatBytes(bigFile.bytes) })}
      </p>
    );
  }

  if (stalledForMs !== null) {
    return (
      <p className="sv-transfer sv-transfer--stalled" data-testid="transfer-stats">
        <span className="sv-transfer__icon" aria-hidden="true">
          {'▲'}
        </span>{' '}
        {t('liveCard.stalled', { duration: formatStallDuration(stalledForMs) })}
      </p>
    );
  }

  return (
    <p className="sv-transfer" data-testid="transfer-stats">
      <span>
        {t(approximate ? 'liveCard.speedNowApprox' : 'liveCard.speedNow', {
          speed: speed(current),
        })}
      </span>
      {' · '}
      <span>{t('liveCard.speedAvg', { speed: speed(average) })}</span>
    </p>
  );
}
