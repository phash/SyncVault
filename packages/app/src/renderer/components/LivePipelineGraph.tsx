import React from 'react';
import { useTranslation } from 'react-i18next';
import type { WorkflowStep, WorkflowEdge } from '@syncvault/core';
import type { StepStatus } from '../hooks/useWorkflowProgress.js';

interface LivePipelineGraphProps {
  steps: WorkflowStep[];
  edges: WorkflowEdge[];
  stepStatuses: Map<string, StepStatus>;
}

const STATUS_ICONS: Record<StepStatus, string> = {
  pending: '○',
  running: '◉',
  success: '✓',
  error: '✗',
};

export function LivePipelineGraph({
  steps,
  edges,
  stepStatuses,
}: LivePipelineGraphProps): React.JSX.Element {
  const { t } = useTranslation();

  // Build adjacency: find which steps connect to which
  const edgeMap = new Map<string, string[]>();
  for (const edge of edges) {
    const list = edgeMap.get(edge.from) ?? [];
    list.push(edge.to);
    edgeMap.set(edge.from, list);
  }

  return (
    <div className="sv-live-pipeline" role="img" aria-label={t('liveLog.title')}>
      {steps.map((step, i) => {
        const status = stepStatuses.get(step.id) ?? 'pending';
        const hasNext = i < steps.length - 1;

        return (
          <React.Fragment key={step.id}>
            <div
              className={`sv-live-pipeline__node sv-live-pipeline__node--${status}`}
              title={`${step.type} — ${status}`}
              aria-label={`${step.type}: ${status}`}
            >
              <span className="sv-live-pipeline__icon">{STATUS_ICONS[status]}</span>
              <span className="sv-live-pipeline__type">{step.type}</span>
            </div>
            {hasNext && (
              <span className="sv-live-pipeline__arrow" aria-hidden="true">
                →
              </span>
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
}
