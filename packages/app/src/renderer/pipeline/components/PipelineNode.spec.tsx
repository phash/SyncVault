// ---------------------------------------------------------------------------
// SyncVault — PipelineNode component tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../../i18n/index.js';
import { PipelineNode } from './PipelineNode.js';
import type { NodeProps } from '@xyflow/react';

// ---------------------------------------------------------------------------
// Mock @xyflow/react
// ---------------------------------------------------------------------------

vi.mock('@xyflow/react', () => ({
  Handle: vi.fn(({ type, position }: { type: string; position: string }) => (
    <div data-testid={`handle-${type}-${position}`} />
  )),
  Position: { Left: 'Left', Right: 'Right' },
  memo: (c: unknown) => c,
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function Wrapper({ children }: { children: ReactNode }) {
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}

function makeProps(
  overrides: Partial<{
    category: string;
    icon: string;
    isConfigured: boolean;
    selected: boolean;
  }> = {},
): NodeProps {
  return {
    id: 'node-1',
    data: {
      category: overrides.category ?? 'source',
      label: 'pipeline.node.source',
      icon: overrides.icon ?? 'folder',
      isConfigured: overrides.isConfigured ?? true,
    },
    selected: overrides.selected ?? false,
    type: 'custom',
    zIndex: 1,
    isConnectable: true,
    positionAbsoluteX: 0,
    positionAbsoluteY: 0,
    dragging: false,
  } as unknown as NodeProps;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PipelineNode', () => {
  // ── Rendering ────────────────────────────────────────────────────────────

  it('renders button role elements (node + delete button)', () => {
    render(<PipelineNode {...makeProps()} />, { wrapper: Wrapper });
    expect(screen.getAllByRole('button').length).toBeGreaterThanOrEqual(1);
  });

  it('renders configured badge when isConfigured=true', () => {
    render(<PipelineNode {...makeProps({ isConfigured: true })} />, { wrapper: Wrapper });
    // Configured badge has aria-label
    const configured = document.querySelector('.sv-pipeline-node__badge--ok');
    expect(configured).toBeInTheDocument();
  });

  it('renders unconfigured warning badge when isConfigured=false', () => {
    render(<PipelineNode {...makeProps({ isConfigured: false })} />, { wrapper: Wrapper });
    const badge = document.querySelector('.sv-pipeline-node__badge--warning');
    expect(badge).toBeInTheDocument();
  });

  it('applies selected class when selected=true', () => {
    render(<PipelineNode {...makeProps({ selected: true })} />, { wrapper: Wrapper });
    const node = document.querySelector('.sv-pipeline-node--selected');
    expect(node).toBeInTheDocument();
  });

  // ── Category classes ──────────────────────────────────────────────────────

  it.each(['source', 'action', 'destination', 'unknown'])(
    'applies correct category class for "%s"',
    (category) => {
      render(<PipelineNode {...makeProps({ category })} />, { wrapper: Wrapper });
      const expectedClass =
        category === 'unknown' ? 'sv-pipeline-node' : `sv-pipeline-node--${category}`;
      if (category === 'unknown') {
        // Default case: no category modifier, just base class
        expect(document.querySelector('.sv-pipeline-node')).toBeInTheDocument();
      } else {
        expect(document.querySelector(`.${expectedClass}`)).toBeInTheDocument();
      }
    },
  );

  // ── Handles ──────────────────────────────────────────────────────────────

  it('does not render target handle for source nodes', () => {
    render(<PipelineNode {...makeProps({ category: 'source' })} />, { wrapper: Wrapper });
    expect(document.querySelector('[data-testid="handle-target-Left"]')).not.toBeInTheDocument();
  });

  it('does not render source handle for destination nodes', () => {
    render(<PipelineNode {...makeProps({ category: 'destination' })} />, { wrapper: Wrapper });
    expect(document.querySelector('[data-testid="handle-source-Right"]')).not.toBeInTheDocument();
  });

  it('renders both handles for action nodes', () => {
    render(<PipelineNode {...makeProps({ category: 'action' })} />, { wrapper: Wrapper });
    expect(document.querySelector('[data-testid="handle-target-Left"]')).toBeInTheDocument();
    expect(document.querySelector('[data-testid="handle-source-Right"]')).toBeInTheDocument();
  });

  // ── Icons ─────────────────────────────────────────────────────────────────

  it.each(['folder', 'server', 'lock', 'filter', 'shield', 'layers', 'unknown-icon'])(
    'renders SVG icon for "%s"',
    (icon) => {
      render(<PipelineNode {...makeProps({ icon })} />, { wrapper: Wrapper });
      // Each case renders an SVG
      expect(document.querySelector('svg')).toBeInTheDocument();
    },
  );
});
