import React from 'react';
import { useTranslation } from 'react-i18next';
import type { WorkflowStep, WorkflowEdge } from '@syncvault/core';
import type { StepStatus } from '../hooks/useWorkflowProgress.js';
import { stepLabel } from '../utils/step-label.js';

interface LivePipelineGraphProps {
  steps: WorkflowStep[];
  edges: WorkflowEdge[];
  stepStatuses: Map<string, StepStatus>;
  /**
   * Review 2026-11-12 #126: the run is over — a step without a status never
   * ran ("nicht ausgeführt"), it is no longer waiting.
   */
  ended?: boolean;
}

const STATUS_ICONS: Record<StepStatus, string> = {
  pending: '○',
  running: '◉',
  success: '✓',
  error: '✗',
  cancelled: '⊘',
  skipped: '–',
};

/**
 * The steps of a Sicherung in order, each with its status as glyph and word.
 *
 * Review 2026-11-12 #95: the nodes showed the raw step type ("backup") and
 * status tokens ("pending"), while the live line of the same card named the
 * step in words. And `role="img"` made every node presentational, so a
 * screen reader heard only "Live Log". Now a list: one item per step, the
 * status spelled out in a visually hidden span.
 */
export const LivePipelineGraph = React.memo(function LivePipelineGraph({
  steps,
  edges,
  stepStatuses,
  ended = false,
}: LivePipelineGraphProps): React.JSX.Element {
  const { t } = useTranslation();
  // `edges` stays in the props for callers; the list follows the step order,
  // which is the order the executor reports them in. Memoised (#95): the
  // card hands over the same status Map while no status changed.
  void edges;

  return (
    <ol className="sv-live-pipeline" aria-label={t('liveLog.title')}>
      {steps.map((step, i) => {
        const status = stepStatuses.get(step.id) ?? (ended ? 'skipped' : 'pending');
        const hasNext = i < steps.length - 1;
        const name = stepLabel(t, step, step.type);
        const statusText = t(`liveLog.stepStatus.${status}`);

        return (
          <li key={step.id} className="sv-live-pipeline__item">
            <span
              className={`sv-live-pipeline__node sv-live-pipeline__node--${status}`}
              title={`${name} — ${statusText}`}
            >
              <span className="sv-live-pipeline__icon" aria-hidden="true">
                {STATUS_ICONS[status]}
              </span>
              <span className="sv-live-pipeline__type">{name}</span>
              <span className="sv-sr-only">: {statusText}</span>
            </span>
            {hasNext && (
              <span className="sv-live-pipeline__arrow" aria-hidden="true">
                →
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
});
