import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { LivePipelineGraph } from './LivePipelineGraph.js';
import type { WorkflowStep, WorkflowEdge } from '@syncvault/core';
import type { StepStatus } from '../hooks/useWorkflowProgress.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

const steps: WorkflowStep[] = [
  { id: 's1', type: 'source', config: { path: '/tmp' }, retryCount: 0, retryDelayMs: 0 },
  { id: 's2', type: 'copy', config: {}, retryCount: 0, retryDelayMs: 0 },
  { id: 's3', type: 'destination', config: { path: '/backup' }, retryCount: 0, retryDelayMs: 0 },
];

const edges: WorkflowEdge[] = [
  { id: 'e1', from: 's1', to: 's2', condition: 'always' },
  { id: 'e2', from: 's2', to: 's3', condition: 'always' },
];

describe('LivePipelineGraph', () => {
  it('renders all steps', () => {
    const statuses = new Map<string, StepStatus>();
    render(<LivePipelineGraph steps={steps} edges={edges} stepStatuses={statuses} />);
    expect(screen.getByText('source')).toBeInTheDocument();
    expect(screen.getByText('copy')).toBeInTheDocument();
    expect(screen.getByText('destination')).toBeInTheDocument();
  });

  it('applies running class for active steps', () => {
    const statuses = new Map<string, StepStatus>([['s2', 'running']]);
    const { container } = render(
      <LivePipelineGraph steps={steps} edges={edges} stepStatuses={statuses} />,
    );
    expect(container.querySelector('.sv-live-pipeline__node--running')).toBeInTheDocument();
  });

  it('applies success class for completed steps', () => {
    const statuses = new Map<string, StepStatus>([['s1', 'success']]);
    const { container } = render(
      <LivePipelineGraph steps={steps} edges={edges} stepStatuses={statuses} />,
    );
    expect(container.querySelector('.sv-live-pipeline__node--success')).toBeInTheDocument();
  });

  it('applies error class for failed steps', () => {
    const statuses = new Map<string, StepStatus>([['s1', 'error']]);
    const { container } = render(
      <LivePipelineGraph steps={steps} edges={edges} stepStatuses={statuses} />,
    );
    expect(container.querySelector('.sv-live-pipeline__node--error')).toBeInTheDocument();
  });

  it('renders arrows between nodes', () => {
    const statuses = new Map<string, StepStatus>();
    const { container } = render(
      <LivePipelineGraph steps={steps} edges={edges} stepStatuses={statuses} />,
    );
    const arrows = container.querySelectorAll('.sv-live-pipeline__arrow');
    expect(arrows).toHaveLength(2); // 3 nodes = 2 arrows
  });

  it('shows status icons', () => {
    const statuses = new Map<string, StepStatus>([
      ['s1', 'success'],
      ['s2', 'running'],
    ]);
    render(<LivePipelineGraph steps={steps} edges={edges} stepStatuses={statuses} />);
    expect(screen.getByText('✓')).toBeInTheDocument();
    expect(screen.getByText('◉')).toBeInTheDocument();
  });
});
