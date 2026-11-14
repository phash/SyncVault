import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { axe } from 'jest-axe';
import { NodeSidebar } from './NodeSidebar.js';
import { NODE_REGISTRY } from '../node-registry.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

describe('NodeSidebar', () => {
  it('renders sidebar title', () => {
    render(<NodeSidebar onAddNode={vi.fn()} />);
    expect(screen.getByText('pipelineSidebar.title')).toBeInTheDocument();
  });

  it('renders drag hint', () => {
    render(<NodeSidebar onAddNode={vi.fn()} />);
    expect(screen.getByText('pipelineSidebar.dragHint')).toBeInTheDocument();
  });

  it('renders category groups', () => {
    render(<NodeSidebar onAddNode={vi.fn()} />);
    expect(screen.getByText('pipelineSidebar.sources')).toBeInTheDocument();
    expect(screen.getByText('pipelineSidebar.actions')).toBeInTheDocument();
    expect(screen.getByText('pipelineSidebar.destinations')).toBeInTheDocument();
  });

  it('renders draggable items', () => {
    const { container } = render(<NodeSidebar onAddNode={vi.fn()} />);
    const draggableItems = container.querySelectorAll('[draggable="true"]');
    expect(draggableItems.length).toBeGreaterThan(0);
  });
});

// Review 2026-11-12 (3) #75: every entry started with the raw icon name
// ("trash Löschen", "shield Sicherung") in every language.
describe('NodeSidebar — icons (#75)', () => {
  it('shows no icon name as text', () => {
    const { container } = render(<NodeSidebar onAddNode={vi.fn()} />);
    const names = new Set(NODE_REGISTRY.map((d) => d.icon));
    const words = (container.textContent ?? '').split(/[^A-Za-z]+/);
    expect(words.filter((w) => names.has(w))).toEqual([]);
    expect(container.querySelectorAll('.sv-node-sidebar__icon svg').length).toBeGreaterThan(0);
  });
});

// Review 2026-11-12 (3) #146: the entries were focusable "buttons" that did
// nothing on Enter, Space or a click — only a drag added a block.
describe('NodeSidebar — adding by click or keyboard (#146)', () => {
  it('adds the block on a click', () => {
    const onAddNode = vi.fn();
    render(<NodeSidebar onAddNode={onAddNode} />);
    fireEvent.click(screen.getByRole('button', { name: 'pipeline.nodes.localSource' }));
    expect(onAddNode).toHaveBeenCalledWith('local-source');
  });

  it('every entry is a real button, which Enter and Space press natively', () => {
    const { container } = render(<NodeSidebar onAddNode={vi.fn()} />);
    const items = container.querySelectorAll('.sv-node-sidebar__item');
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      expect(item.tagName).toBe('BUTTON');
      expect(item.getAttribute('type')).toBe('button');
      expect(item.getAttribute('draggable')).toBe('true');
    }
  });

  it('has no axe violations', async () => {
    const { container } = render(<NodeSidebar onAddNode={vi.fn()} />);
    expect(await axe(container)).toHaveNoViolations();
  });
});
