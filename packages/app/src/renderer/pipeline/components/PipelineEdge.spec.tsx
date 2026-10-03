// ---------------------------------------------------------------------------
// SyncVault — PipelineEdge component tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import { PipelineEdge } from './PipelineEdge.js';
import type { EdgeProps } from '@xyflow/react';
import { Position } from '@xyflow/react';

// ---------------------------------------------------------------------------
// Mock @xyflow/react
// ---------------------------------------------------------------------------

const mockDeleteElements = vi.fn().mockResolvedValue(undefined);

vi.mock('@xyflow/react', () => ({
  BaseEdge: vi.fn(({ id, style }: { id: string; style: React.CSSProperties }) => (
    <path data-testid={`base-edge-${id}`} style={style} />
  )),
  EdgeLabelRenderer: vi.fn(({ children }: { children: React.ReactNode }) => <>{children}</>),
  getSmoothStepPath: vi.fn(() => ['M0,0L100,100', 50, 50]),
  useReactFlow: vi.fn(() => ({ deleteElements: mockDeleteElements })),
  Position: { Left: 'Left', Right: 'Right', Top: 'Top', Bottom: 'Bottom' },
}));

import React from 'react';
import i18n from '../../i18n/index.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeEdgeProps(selected = false): EdgeProps {
  return {
    id: 'edge-1',
    source: 'node-a',
    target: 'node-b',
    sourceX: 0,
    sourceY: 0,
    targetX: 100,
    targetY: 100,
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
    selected,
    animated: false,
    data: {},
    markerEnd: undefined,
    markerStart: undefined,
    style: {},
    label: undefined,
    labelStyle: undefined,
    labelShowBg: false,
    labelBgStyle: undefined,
    labelBgPadding: undefined,
    labelBgBorderRadius: undefined,
    interactionWidth: 20,
    zIndex: 0,
  } as unknown as EdgeProps;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PipelineEdge', () => {
  it('renders without crashing', () => {
    const { container } = render(
      <svg>
        <PipelineEdge {...makeEdgeProps()} />
      </svg>,
    );
    expect(container).toBeInTheDocument();
  });

  it('renders BaseEdge with a solid stroke color', () => {
    render(
      <svg>
        <PipelineEdge {...makeEdgeProps()} />
      </svg>,
    );
    const baseEdge = document.querySelector('[data-testid="base-edge-edge-1"]') as HTMLElement;
    expect(baseEdge).toBeInTheDocument();
    // Solid stroke — no url() gradient reference
    expect(baseEdge.style.stroke).not.toContain('url(');
  });

  it('uses green stroke for on-success condition', () => {
    const props = {
      ...makeEdgeProps(),
      data: { condition: 'on-success' },
    } as unknown as Parameters<typeof PipelineEdge>[0];
    render(
      <svg>
        <PipelineEdge {...props} />
      </svg>,
    );
    const baseEdge = document.querySelector('[data-testid="base-edge-edge-1"]') as HTMLElement;
    // Browser normalises hex to rgb()
    expect(baseEdge.style.stroke).toMatch(/22c55e|rgb\(34,\s*197,\s*94\)/);
  });

  it('applies thicker stroke when selected=true', () => {
    render(
      <svg>
        <PipelineEdge {...makeEdgeProps(true)} />
      </svg>,
    );
    const baseEdge = document.querySelector('[data-testid="base-edge-edge-1"]') as HTMLElement;
    expect(baseEdge).toBeInTheDocument();
    // The style should reflect strokeWidth=3 for selected
    expect(baseEdge.style.strokeWidth).toBe('3');
  });

  it('uses default stroke width of 2 when not selected', () => {
    render(
      <svg>
        <PipelineEdge {...makeEdgeProps(false)} />
      </svg>,
    );
    const baseEdge = document.querySelector('[data-testid="base-edge-edge-1"]') as HTMLElement;
    expect(baseEdge.style.strokeWidth).toBe('2');
  });

  it('renders animated flow circle', () => {
    const { container } = render(
      <svg>
        <PipelineEdge {...makeEdgeProps()} />
      </svg>,
    );
    const circle = container.querySelector('circle');
    expect(circle).toBeInTheDocument();
    expect(circle?.getAttribute('r')).toBe('3');
  });

  it('renders delete button via EdgeLabelRenderer', () => {
    render(
      <svg>
        <PipelineEdge {...makeEdgeProps()} />
      </svg>,
    );
    const deleteBtn = document.querySelector('[data-testid="edge-delete-edge-1"]');
    expect(deleteBtn).toBeInTheDocument();
  });

  it('calls deleteElements when delete button is clicked', () => {
    render(
      <svg>
        <PipelineEdge {...makeEdgeProps()} />
      </svg>,
    );
    const deleteBtn = document.querySelector('[data-testid="edge-delete-edge-1"]') as Element;
    fireEvent.click(deleteBtn);
    expect(mockDeleteElements).toHaveBeenCalledWith({ edges: [{ id: 'edge-1' }] });
  });

  // APP-29: the accessible names were hard-coded English in a German-first UI.
  it('gives the delete button a translated accessible name', async () => {
    await i18n.changeLanguage('de');
    render(
      <svg>
        <PipelineEdge {...makeEdgeProps()} />
      </svg>,
    );
    const deleteBtn = document.querySelector('[data-testid="edge-delete-edge-1"]');
    expect(deleteBtn).toHaveAttribute('aria-label', 'Verbindung löschen');
  });

  it('translates the condition label', async () => {
    await i18n.changeLanguage('de');
    const props = { ...makeEdgeProps(), data: { condition: 'on-failure' } };
    render(
      <svg>
        <PipelineEdge {...props} />
      </svg>,
    );
    expect(document.querySelector('.sv-pipeline-edge__label')).toHaveAttribute(
      'aria-label',
      'Bei Fehler',
    );
  });
});
