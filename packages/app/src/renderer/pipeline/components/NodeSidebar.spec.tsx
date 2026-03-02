import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NodeSidebar } from './NodeSidebar.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

describe('NodeSidebar', () => {
  it('renders sidebar title', () => {
    render(<NodeSidebar />);
    expect(screen.getByText('pipelineSidebar.title')).toBeInTheDocument();
  });

  it('renders drag hint', () => {
    render(<NodeSidebar />);
    expect(screen.getByText('pipelineSidebar.dragHint')).toBeInTheDocument();
  });

  it('renders category groups', () => {
    render(<NodeSidebar />);
    expect(screen.getByText('pipelineSidebar.sources')).toBeInTheDocument();
    expect(screen.getByText('pipelineSidebar.actions')).toBeInTheDocument();
    expect(screen.getByText('pipelineSidebar.destinations')).toBeInTheDocument();
  });

  it('renders draggable items', () => {
    const { container } = render(<NodeSidebar />);
    const draggableItems = container.querySelectorAll('[draggable="true"]');
    expect(draggableItems.length).toBeGreaterThan(0);
  });
});
