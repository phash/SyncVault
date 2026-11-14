// ---------------------------------------------------------------------------
// SyncVault — PipelineNode component tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../../i18n/index.js';
import { PipelineNode, PipelineEditorContext } from './PipelineNode.js';
import type { PipelineEditorContextValue } from './PipelineNode.js';
import type { NodeProps } from '@xyflow/react';
import { axe } from 'jest-axe';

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

// Mock the node registry so inline-config tests can control the configFields.
vi.mock('../node-registry.js', () => ({
  getNodeDefinition: vi.fn(),
}));
import { getNodeDefinition } from '../node-registry.js';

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
    nodeType: string;
    config: Record<string, unknown>;
  }> = {},
): NodeProps {
  return {
    id: 'node-1',
    data: {
      category: overrides.category ?? 'source',
      nodeType: overrides.nodeType ?? 'local-source',
      label: 'pipeline.node.source',
      icon: overrides.icon ?? 'folder',
      isConfigured: overrides.isConfigured ?? true,
      config: overrides.config ?? {},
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

/** Build a context that expands `node-1` so the inline config is rendered. */
function makeExpandedContext(
  overrides: Partial<PipelineEditorContextValue> = {},
): PipelineEditorContextValue {
  return {
    onDeleteNode: vi.fn(),
    unconnectedNodeIds: new Set(),
    expandedNodeId: 'node-1',
    onExpandNode: vi.fn(),
    onNodeConfigUpdate: vi.fn(),
    onNodeConfigCancel: vi.fn(),
    hiddenConfigKeys: new Set(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PipelineNode', () => {
  // ── Rendering ────────────────────────────────────────────────────────────

  it('renders the delete button', () => {
    render(<PipelineNode {...makeProps()} />, { wrapper: Wrapper });
    expect(screen.getAllByRole('button').length).toBeGreaterThanOrEqual(1);
  });

  // Review 2026-11-12 (2) #69: the node was a role=button that did nothing on
  // Enter, named with the English category id, and held the delete button
  // and the config form (nested interactive content).
  it('is a named group, not a button, with the translated category', () => {
    render(<PipelineNode {...makeProps({ category: 'source' })} />, { wrapper: Wrapper });
    const node = screen.getByRole('group');
    expect(node).toHaveAccessibleName(/Quelle/);
    expect(node).not.toHaveAttribute('tabindex');
    for (const button of screen.getAllByRole('button')) {
      expect(button.getAttribute('aria-label') ?? '').not.toMatch(/source|action|destination/);
    }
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

  // ── Inline config editing (regression guard for expanded-mode state) ─────
  // Regression guard: the inline-config path used to pass `onChange={() => {}}`
  // to NodeConfigFields, so every keystroke and every folder-picker result was
  // silently dropped — and clicking "Übernehmen" persisted the unchanged
  // config. Users saw "picker doesn't accept my folders". See
  // PipelineNode.tsx expanded-mode subtree.
  describe('inline config editing (expanded mode)', () => {
    beforeEach(() => {
      vi.mocked(getNodeDefinition).mockReturnValue({
        type: 'local-source',
        category: 'source',
        labelKey: 'pipeline.nodes.localSource',
        descriptionKey: 'pipeline.nodes.localSourceDesc',
        icon: 'folder',
        configFields: [
          { key: 'path', labelKey: 'pipeline.config.path', type: 'path', required: true },
        ],
        validPredecessors: [],
        validSuccessors: [],
      });
    });

    function renderExpanded(ctxOverrides: Partial<PipelineEditorContextValue> = {}) {
      const ctx = makeExpandedContext(ctxOverrides);
      render(
        <PipelineEditorContext.Provider value={ctx}>
          <PipelineNode
            {...makeProps({
              category: 'source',
              nodeType: 'local-source',
              isConfigured: false,
              config: {},
            })}
          />
        </PipelineEditorContext.Provider>,
        { wrapper: Wrapper },
      );
      return ctx;
    }

    it('puts the focus on the first field when it opens', async () => {
      renderExpanded();
      await waitFor(() => expect(document.getElementById('cfg-node-1-path')).toHaveFocus());
    });

    it('Escape closes the form like Abbrechen', () => {
      const ctx = renderExpanded();
      const input = document.getElementById('cfg-node-1-path');
      if (!input) throw new Error('no path input');
      fireEvent.keyDown(input, { key: 'Escape' });
      expect(ctx.onNodeConfigCancel).toHaveBeenCalledWith('node-1');
    });

    it('reflects typed path in the input value (state is bound, not read-only)', () => {
      renderExpanded();
      const input = document.getElementById('cfg-node-1-path') as HTMLInputElement;
      expect(input).toBeInTheDocument();
      fireEvent.change(input, { target: { value: 'C:\\Users\\manue\\Pictures' } });
      expect(input.value).toBe('C:\\Users\\manue\\Pictures');
    });

    it('passes the edited path to onNodeConfigUpdate when Übernehmen is clicked', () => {
      const ctx = renderExpanded();
      const input = document.getElementById('cfg-node-1-path') as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'C:\\Users\\manue\\Pictures' } });
      fireEvent.click(screen.getByText('Übernehmen'));
      expect(ctx.onNodeConfigUpdate).toHaveBeenCalledWith('node-1', {
        path: 'C:\\Users\\manue\\Pictures',
      });
    });

    it('captures a folder-picker result and persists it on save', async () => {
      const openDirectory = vi.fn().mockResolvedValue('D:\\Backup\\Photos');
      (
        window as unknown as { syncvault: { dialog: { openDirectory: typeof openDirectory } } }
      ).syncvault = { dialog: { openDirectory } };
      const ctx = renderExpanded();
      const browseBtn = document.querySelector(
        '.sv-node-config-panel__browse',
      ) as HTMLButtonElement;
      expect(browseBtn).toBeInTheDocument();
      fireEvent.click(browseBtn);
      // Wait for the async IPC promise + React state update
      await waitFor(() => {
        const input = document.getElementById('cfg-node-1-path') as HTMLInputElement;
        expect(input.value).toBe('D:\\Backup\\Photos');
      });
      fireEvent.click(screen.getByText('Übernehmen'));
      expect(ctx.onNodeConfigUpdate).toHaveBeenCalledWith('node-1', {
        path: 'D:\\Backup\\Photos',
      });
    });

    it('does NOT call onNodeConfigUpdate when validation fails (path still empty)', () => {
      const ctx = renderExpanded();
      fireEvent.click(screen.getByText('Übernehmen'));
      expect(ctx.onNodeConfigUpdate).not.toHaveBeenCalled();
    });
  });

  // The editor hides the per-step retry fields while the graph would be saved
  // through the Job API (a Job has no retry). PipelineNode must forward the
  // editor's hidden keys to the inline config, or the dead fields reappear.
  describe('hidden config keys from the editor context', () => {
    beforeEach(() => {
      vi.mocked(getNodeDefinition).mockReturnValue({
        type: 'filter',
        category: 'action',
        labelKey: 'pipeline.nodes.filter',
        descriptionKey: 'pipeline.nodes.filterDesc',
        icon: 'filter',
        configFields: [
          { key: 'include', labelKey: 'pipeline.config.includePatterns', type: 'text' },
          {
            key: 'retry',
            labelKey: 'pipeline.config.retry',
            type: 'checkbox',
            section: 'advanced',
          },
        ],
        validPredecessors: [],
        validSuccessors: [],
      });
    });

    function renderFilter(ctxOverrides: Partial<PipelineEditorContextValue>): void {
      render(
        <PipelineEditorContext.Provider value={makeExpandedContext(ctxOverrides)}>
          <PipelineNode {...makeProps({ category: 'action', nodeType: 'filter' })} />
        </PipelineEditorContext.Provider>,
        { wrapper: Wrapper },
      );
    }

    it('has no nested-interactive axe violation while open', async () => {
      const { container } = render(
        <PipelineEditorContext.Provider value={makeExpandedContext()}>
          <PipelineNode {...makeProps({ isConfigured: false, config: {} })} />
        </PipelineEditorContext.Provider>,
        { wrapper: Wrapper },
      );
      expect(await axe(container)).toHaveNoViolations();
    });

    it('hides the fields the context marks as hidden', () => {
      renderFilter({ hiddenConfigKeys: new Set(['retry']) });
      expect(document.getElementById('cfg-node-1-include')).toBeInTheDocument();
      expect(document.getElementById('cfg-node-1-retry')).not.toBeInTheDocument();
    });

    it('shows them when nothing is hidden', () => {
      renderFilter({ hiddenConfigKeys: new Set() });
      expect(document.getElementById('cfg-node-1-retry')).toBeInTheDocument();
    });
  });
});
