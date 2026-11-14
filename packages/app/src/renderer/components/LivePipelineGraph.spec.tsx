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
    // Review 2026-11-12 #95: the step names in words, as on the live line.
    expect(screen.getByText('liveCard.step.source')).toBeInTheDocument();
    expect(screen.getByText('liveCard.step.copy')).toBeInTheDocument();
    expect(screen.getByText('liveCard.step.destination')).toBeInTheDocument();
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

describe('LivePipelineGraph — words and list semantics (#95)', () => {
  it('names a backup step like the live line, not by its raw type', () => {
    const backup: WorkflowStep[] = [
      { id: 'b1', type: 'backup', config: {}, retryCount: 0, retryDelayMs: 0 },
    ];
    render(<LivePipelineGraph steps={backup} edges={[]} stepStatuses={new Map()} />);
    expect(screen.getByText('liveCard.step.backupPacked')).toBeInTheDocument();
    expect(screen.queryByText('backup')).toBeNull();
  });

  it('is a list with one item per step that states its status in words', () => {
    const statuses = new Map<string, StepStatus>([['s2', 'running']]);
    const { container } = render(
      <LivePipelineGraph steps={steps} edges={edges} stepStatuses={statuses} />,
    );
    expect(container.querySelector('[role="img"]')).toBeNull();
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items[1]).toHaveTextContent('liveLog.stepStatus.running');
    expect(items[0]).toHaveTextContent('liveLog.stepStatus.pending');
  });

  // Review 2026-11-12 #126
  it('after the run, a step without status reads "nicht ausgeführt"', () => {
    const statuses = new Map<string, StepStatus>([['s1', 'success']]);
    const { container } = render(
      <LivePipelineGraph steps={steps} edges={edges} stepStatuses={statuses} ended />,
    );
    expect(container.querySelectorAll('.sv-live-pipeline__node--skipped')).toHaveLength(2);
    expect(screen.getAllByText(/liveLog\.stepStatus\.skipped/)).toHaveLength(2);
  });

  it('a cancelled step reads "abgebrochen" with its own glyph', () => {
    const statuses = new Map<string, StepStatus>([['s2', 'cancelled']]);
    const { container } = render(
      <LivePipelineGraph steps={steps} edges={edges} stepStatuses={statuses} ended />,
    );
    const node = container.querySelector('.sv-live-pipeline__node--cancelled');
    expect(node).toHaveTextContent('⊘');
    expect(node).toHaveTextContent('liveLog.stepStatus.cancelled');
  });

  it('while the run goes, a step without status is still waiting', () => {
    const { container } = render(
      <LivePipelineGraph steps={steps} edges={edges} stepStatuses={new Map()} />,
    );
    expect(container.querySelectorAll('.sv-live-pipeline__node--pending')).toHaveLength(3);
  });
});
