// ---------------------------------------------------------------------------
// SyncVault — "Jetzt · Ø" line of a live transfer
// ---------------------------------------------------------------------------
//   Jetzt 48.2 MB/s · Ø 41.7 MB/s        normal
//   Jetzt ≈ 61.0 MB/s · Ø 41.7 MB/s      estimate (pack)
//   ▲ 0 B/s · seit 2 min                 stall — text AND warning colour
//   kopiere a.iso (4.0 GB)               one large file in flight
//   kopiere b.dat                        completion-counted stream, quiet < 60 s
//   ▲ seit 2 min keine Datei fertig      completion-counted stream, quiet ≥ 60 s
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
  /** File in flight of a completion-counted stream (no size known). */
  inFlight?: string | null;
  /** A completion-counted stream finished no file for this long. */
  noFileDoneForMs?: number | null;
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
  inFlight = null,
  noFileDoneForMs = null,
}: TransferStatsProps): React.JSX.Element {
  const { t } = useTranslation();

  if (bigFile !== null) {
    return (
      <p className="sv-transfer" data-testid="transfer-stats">
        {t('liveCard.bigFile', { name: bigFile.name, size: formatBytes(bigFile.bytes) })}
      </p>
    );
  }

  if (stalledForMs !== null || noFileDoneForMs !== null) {
    return (
      <p className="sv-transfer sv-transfer--stalled" data-testid="transfer-stats">
        <span className="sv-transfer__icon" aria-hidden="true">
          {'▲'}
        </span>{' '}
        {stalledForMs !== null
          ? t('liveCard.stalled', { duration: formatStallDuration(stalledForMs) })
          : t('liveCard.noFileDone', { duration: formatStallDuration(noFileDoneForMs ?? 0) })}
      </p>
    );
  }

  if (inFlight !== null) {
    return (
      <p className="sv-transfer" data-testid="transfer-stats">
        {t('liveCard.inFlight', { name: inFlight })}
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
