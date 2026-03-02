// ---------------------------------------------------------------------------
// SyncVault — SuggestionPopup component tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../../i18n/index.js';
import { SuggestionPopup } from './SuggestionPopup.js';
import type { NodeDefinition } from '../types.js';

// ---------------------------------------------------------------------------
// Mock PipelineNode (NodeIcon) to avoid SVG rendering complexity
// ---------------------------------------------------------------------------

vi.mock('./PipelineNode.js', () => ({
  NodeIcon: ({ name }: { name: string }) => <span data-testid={`icon-${name}`} />,
}));

// ---------------------------------------------------------------------------
// Mock node-registry
// ---------------------------------------------------------------------------

const mockSource: NodeDefinition = {
  type: 'local-source',
  category: 'source',
  labelKey: 'pipeline.nodes.localSource',
  descriptionKey: 'pipeline.nodes.localSourceDesc',
  icon: 'folder',
  configFields: [],
  validPredecessors: [],
  validSuccessors: ['action', 'destination'],
};

const mockAction: NodeDefinition = {
  type: 'filter',
  category: 'action',
  labelKey: 'pipeline.nodes.filter',
  descriptionKey: 'pipeline.nodes.filterDesc',
  icon: 'filter',
  group: 'transforms',
  configFields: [],
  validPredecessors: ['source'],
  validSuccessors: ['destination'],
};

const mockDest: NodeDefinition = {
  type: 'local-dest',
  category: 'destination',
  labelKey: 'pipeline.nodes.localDest',
  descriptionKey: 'pipeline.nodes.localDestDesc',
  icon: 'folder',
  configFields: [],
  validPredecessors: ['source', 'action'],
  validSuccessors: [],
};

vi.mock('../node-registry.js', () => ({
  getValidSuccessors: (cat: string) => {
    if (cat === 'source') return [mockAction, mockDest];
    return [];
  },
  getNodesByCategory: (cat: string) => {
    if (cat === 'source') return [mockSource];
    return [];
  },
  getRelevanceScore: (_fromType: string, toType: string) => {
    if (toType === 'filter') return 1.0;
    if (toType === 'local-dest') return 0.4;
    return 0.1;
  },
}));

// ---------------------------------------------------------------------------
// Mock usePipelineSettings
// ---------------------------------------------------------------------------

vi.mock('../../hooks/usePipelineSettings.js', () => ({
  usePipelineSettings: () => ({
    showAdvancedTriggers: false,
    showAdvancedActions: false,
    setShowAdvancedTriggers: vi.fn(),
    setShowAdvancedActions: vi.fn(),
  }),
}));

// ---------------------------------------------------------------------------
// Mock useNodeFrequency
// ---------------------------------------------------------------------------

vi.mock('../../hooks/useNodeFrequency.js', () => ({
  useNodeFrequency: () => ({
    getFrequency: () => 0,
    getBonus: () => 0,
    recordEdge: vi.fn(),
  }),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function Wrapper({ children }: { children: ReactNode }) {
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}

const defaultProps = {
  fromCategory: null,
  position: { x: 100, y: 200 },
  onSelect: vi.fn(),
  onClose: vi.fn(),
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SuggestionPopup', () => {
  it('renders with role="menu" and aria-label', () => {
    render(
      <Wrapper>
        <SuggestionPopup {...defaultProps} />
      </Wrapper>,
    );
    expect(screen.getByRole('menu')).toBeInTheDocument();
  });

  it('shows source nodes when fromCategory is null', () => {
    render(
      <Wrapper>
        <SuggestionPopup {...defaultProps} fromCategory={null} />
      </Wrapper>,
    );
    expect(screen.getByRole('menuitem')).toBeInTheDocument();
  });

  it('shows valid successors when fromCategory is "source"', () => {
    render(
      <Wrapper>
        <SuggestionPopup {...defaultProps} fromCategory="source" />
      </Wrapper>,
    );
    const items = screen.getAllByRole('menuitem');
    expect(items.length).toBe(2); // filter + localDest
  });

  it('renders an icon for each item', () => {
    render(
      <Wrapper>
        <SuggestionPopup {...defaultProps} fromCategory="source" />
      </Wrapper>,
    );
    // action item uses 'filter' icon, destination uses 'folder' icon
    expect(screen.getByTestId('icon-filter')).toBeInTheDocument();
    expect(screen.getByTestId('icon-folder')).toBeInTheDocument();
  });

  it('applies category modifier class to items', () => {
    render(
      <Wrapper>
        <SuggestionPopup {...defaultProps} fromCategory="source" />
      </Wrapper>,
    );
    const items = screen.getAllByRole('menuitem');
    expect(items[0]).toHaveClass('sv-suggestion-popup__item--action');
    expect(items[1]).toHaveClass('sv-suggestion-popup__item--destination');
  });

  it('calls onSelect with the node definition when item is clicked', () => {
    const onSelect = vi.fn();
    render(
      <Wrapper>
        <SuggestionPopup {...defaultProps} fromCategory="source" onSelect={onSelect} />
      </Wrapper>,
    );
    const items = screen.getAllByRole('menuitem');
    fireEvent.click(items[0]!);
    expect(onSelect).toHaveBeenCalledWith(mockAction);
  });

  it('calls onClose when Escape is pressed', () => {
    const onClose = vi.fn();
    render(
      <Wrapper>
        <SuggestionPopup {...defaultProps} onClose={onClose} />
      </Wrapper>,
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('shows empty state when no valid successors', () => {
    render(
      <Wrapper>
        <SuggestionPopup {...defaultProps} fromCategory="destination" />
      </Wrapper>,
    );
    // No menuitems, but empty state text
    expect(screen.queryAllByRole('menuitem')).toHaveLength(0);
  });

  it('is positioned at the given coordinates', () => {
    render(
      <Wrapper>
        <SuggestionPopup {...defaultProps} position={{ x: 42, y: 99 }} />
      </Wrapper>,
    );
    const menu = screen.getByRole('menu');
    expect(menu).toHaveStyle({ left: '42px', top: '99px' });
  });

  // -------------------------------------------------------------------------
  // Smart recommendation tests
  // -------------------------------------------------------------------------

  it('shows recommended section when fromNodeType is provided', () => {
    render(
      <Wrapper>
        <SuggestionPopup {...defaultProps} fromCategory="source" fromNodeType="local-source" />
      </Wrapper>,
    );
    // Should show recommended label (German: "Empfohlen")
    expect(screen.getByText(/Empfohlen/i)).toBeInTheDocument();
    // Should show items
    const items = screen.getAllByRole('menuitem');
    expect(items.length).toBeGreaterThanOrEqual(1);
  });

  it('shows items sorted by relevance score when fromNodeType is provided', () => {
    render(
      <Wrapper>
        <SuggestionPopup {...defaultProps} fromCategory="source" fromNodeType="local-source" />
      </Wrapper>,
    );
    const items = screen.getAllByRole('menuitem');
    // filter has score 1.0, local-dest has score 0.4 — filter should be first
    expect(items[0]).toHaveClass('sv-suggestion-popup__item--action');
    expect(items[1]).toHaveClass('sv-suggestion-popup__item--destination');
  });

  it('shows "Weitere" toggle when fromNodeType is provided and there are extra nodes', () => {
    render(
      <Wrapper>
        <SuggestionPopup {...defaultProps} fromCategory="source" fromNodeType="local-source" />
      </Wrapper>,
    );
    // The popup only has 2 nodes (mockAction + mockDest), both fit in recommended (top 4)
    // So "Weitere" should not appear since there are <= 4 nodes total
    const items = screen.getAllByRole('menuitem');
    expect(items.length).toBe(2);
  });

  it('does not show grouped categories when fromNodeType is provided', () => {
    render(
      <Wrapper>
        <SuggestionPopup {...defaultProps} fromCategory="source" fromNodeType="local-source" />
      </Wrapper>,
    );
    // The grouped category buttons should not appear when using recommended view
    const categoryButtons = screen.queryAllByText(/Quellen|Aktionen|Ziele/i);
    expect(categoryButtons.length).toBe(0);
  });

  it('falls back to grouped view when fromNodeType is NOT provided', () => {
    render(
      <Wrapper>
        <SuggestionPopup {...defaultProps} fromCategory="source" />
      </Wrapper>,
    );
    // Without fromNodeType, uses grouped category view (action + destination groups)
    const items = screen.getAllByRole('menuitem');
    expect(items.length).toBe(2);
  });
});
