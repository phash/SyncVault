// ---------------------------------------------------------------------------
// SyncVault — speed curve of the recent minutes (job card, variant B)
// ---------------------------------------------------------------------------
// Inline SVG drawn by React (CSP: no inline <style>), aria-hidden: the numbers
// next to it carry the meaning. Scaled to the larger of the highest sample and
// the run average, which is drawn dashed. No animation — it simply redraws.
// ---------------------------------------------------------------------------

import React from 'react';

const WIDTH = 200;
const HEIGHT = 44;

interface SpeedCurveProps {
  samples: number[];
  averageBytesPerSecond: number | null;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

export function SpeedCurve({ samples, averageBytesPerSecond }: SpeedCurveProps): React.JSX.Element {
  const max = Math.max(0, averageBytesPerSecond ?? 0, ...samples);
  const y = (value: number): number => round(max > 0 ? HEIGHT - (value / max) * HEIGHT : HEIGHT);
  const step = samples.length > 1 ? WIDTH / (samples.length - 1) : 0;
  const points = samples.map((v, i) => `${round(i * step)},${y(v)}`).join(' ');
  const avgY = averageBytesPerSecond === null ? null : y(averageBytesPerSecond);

  return (
    <svg
      className="sv-speed-curve"
      aria-hidden="true"
      focusable="false"
      viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
      preserveAspectRatio="none"
      data-testid="speed-curve"
    >
      {samples.length > 0 && avgY !== null && (
        <line
          className="sv-speed-curve__avg"
          x1={0}
          y1={avgY}
          x2={WIDTH}
          y2={avgY}
          strokeDasharray="3 3"
          vectorEffect="non-scaling-stroke"
        />
      )}
      {samples.length > 0 && (
        <polyline
          className="sv-speed-curve__line"
          fill="none"
          points={points}
          vectorEffect="non-scaling-stroke"
        />
      )}
    </svg>
  );
}
