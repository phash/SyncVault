// ---------------------------------------------------------------------------
// SyncVault — NodeConfigFields tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../../i18n/index.js';
import { NodeConfigFields } from './NodeConfigFields.js';

vi.mock('../node-registry.js', () => ({
  getNodeDefinition: vi.fn(),
}));
import { getNodeDefinition } from '../node-registry.js';

// ---------------------------------------------------------------------------
// Wrapper
// ---------------------------------------------------------------------------

function Wrapper({ children }: { children: ReactNode }) {
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('NodeConfigFields', () => {
  beforeEach(() => {
    vi.mocked(getNodeDefinition).mockReturnValue(undefined);
  });

  // ── Empty state ──────────────────────────────────────────────────────────

  it('shows empty message when no fields defined', () => {
    vi.mocked(getNodeDefinition).mockReturnValue(undefined);
    render(
      <NodeConfigFields
        nodeId="node-1"
        nodeType="local-source"
        config={{}}
        onChange={vi.fn()}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
      { wrapper: Wrapper },
    );
    expect(screen.getByText(/Keine Konfiguration/i)).toBeInTheDocument();
  });

  // ── Field rendering ──────────────────────────────────────────────────────

  it('renders a text input for text field type', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      descriptionKey: 'pipeline.nodes.localSourceDesc',
      icon: 'folder',
      configFields: [
        { key: 'host', labelKey: 'pipeline.config.host', type: 'text', required: true },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(
      <NodeConfigFields
        nodeId="node-1"
        nodeType="local-source"
        config={{}}
        onChange={vi.fn()}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
      { wrapper: Wrapper },
    );
    const input = document.getElementById('cfg-node-1-host');
    expect(input).toBeInTheDocument();
    expect((input as HTMLInputElement).type).toBe('text');
  });

  // ── onChange callback ────────────────────────────────────────────────────

  it('calls onChange when field value changes', () => {
    const onChange = vi.fn();
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      descriptionKey: 'pipeline.nodes.localSourceDesc',
      icon: 'folder',
      configFields: [
        { key: 'host', labelKey: 'pipeline.config.host', type: 'text', required: true },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(
      <NodeConfigFields
        nodeId="node-1"
        nodeType="local-source"
        config={{}}
        onChange={onChange}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
      { wrapper: Wrapper },
    );
    const input = document.getElementById('cfg-node-1-host') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'my-server.com' } });
    expect(onChange).toHaveBeenCalledWith('host', 'my-server.com');
  });

  // ── Validation ───────────────────────────────────────────────────────────

  it('shows validation error when required field is empty on save', () => {
    const onSave = vi.fn();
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
    render(
      <NodeConfigFields
        nodeId="node-1"
        nodeType="local-source"
        config={{}}
        onChange={vi.fn()}
        onSave={onSave}
        onCancel={vi.fn()}
      />,
      { wrapper: Wrapper },
    );
    fireEvent.click(screen.getByText('Übernehmen'));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Dieses Feld ist erforderlich.');
  });

  // ── Successful save ──────────────────────────────────────────────────────

  // ── Hint text (Task 7, decision b) ──────────────────────────────────────

  it('renders a persistent hint below a field that declares hintKey', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'retention-action',
      category: 'action',
      labelKey: 'pipeline.nodes.retentionAction',
      descriptionKey: 'pipeline.nodes.retentionActionDesc',
      icon: 'trash',
      configFields: [
        {
          key: 'destDir',
          labelKey: 'pipeline.config.retentionDestDir',
          type: 'path',
          hintKey: 'pipeline.config.retentionDestDirHint',
        },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(
      <NodeConfigFields
        nodeId="node-1"
        nodeType="retention-action"
        config={{}}
        onChange={vi.fn()}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
      { wrapper: Wrapper },
    );
    const hint = document.getElementById('cfg-node-1-destDir-hint');
    expect(hint).toBeInTheDocument();
    expect(hint).toHaveTextContent(
      /Bleibt das Feld leer, gilt die Aufbewahrung für alle Zielverzeichnisse dieser Pipeline/,
    );
    const input = document.getElementById('cfg-node-1-destDir');
    expect(input).toHaveAttribute('aria-describedby', 'cfg-node-1-destDir-hint');
  });

  it('renders no hint element when a field has no hintKey', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      descriptionKey: 'pipeline.nodes.localSourceDesc',
      icon: 'folder',
      configFields: [
        { key: 'host', labelKey: 'pipeline.config.host', type: 'text', required: true },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(
      <NodeConfigFields
        nodeId="node-1"
        nodeType="local-source"
        config={{}}
        onChange={vi.fn()}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
      { wrapper: Wrapper },
    );
    expect(document.getElementById('cfg-node-1-host-hint')).not.toBeInTheDocument();
  });

  it('calls onSave with config when validation passes', () => {
    const onSave = vi.fn();
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      descriptionKey: 'pipeline.nodes.localSourceDesc',
      icon: 'folder',
      configFields: [
        { key: 'host', labelKey: 'pipeline.config.host', type: 'text', required: true },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(
      <NodeConfigFields
        nodeId="node-1"
        nodeType="local-source"
        config={{ host: 'example.com' }}
        onChange={vi.fn()}
        onSave={onSave}
        onCancel={vi.fn()}
      />,
      { wrapper: Wrapper },
    );
    fireEvent.click(screen.getByText('Übernehmen'));
    expect(onSave).toHaveBeenCalledWith({ host: 'example.com' });
  });
});
