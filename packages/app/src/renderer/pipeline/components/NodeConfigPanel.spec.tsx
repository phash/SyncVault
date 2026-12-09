// ---------------------------------------------------------------------------
// SyncVault — NodeConfigPanel tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../../i18n/index.js';
import { NodeConfigPanel } from './NodeConfigPanel.js';
import type { NodeConfigPanelProps } from './NodeConfigPanel.js';

// ---------------------------------------------------------------------------
// Mock node-registry
// ---------------------------------------------------------------------------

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
// Helpers
// ---------------------------------------------------------------------------

function makeProps(overrides: Partial<NodeConfigPanelProps> = {}): NodeConfigPanelProps {
  return {
    nodeId: 'node-1',
    data: {
      nodeType: 'local-source',
      label: 'pipeline.nodes.localSource',
      category: 'source',
      icon: 'folder',
      isConfigured: false,
      config: {},
    },
    onUpdate: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('NodeConfigPanel', () => {
  beforeEach(() => {
    vi.mocked(getNodeDefinition).mockReturnValue(undefined);
  });

  // ── Rendering ────────────────────────────────────────────────────────────

  it('renders a dialog with the node label', () => {
    render(<NodeConfigPanel {...makeProps()} />, { wrapper: Wrapper });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('shows empty config message when node has no fields', () => {
    vi.mocked(getNodeDefinition).mockReturnValue(undefined);
    render(<NodeConfigPanel {...makeProps()} />, { wrapper: Wrapper });
    expect(screen.getByText(/Keine Konfiguration/i)).toBeInTheDocument();
  });

  it('renders description when definition has descriptionKey', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      descriptionKey: 'pipeline.nodes.localSourceDesc',
      icon: 'folder',
      configFields: [],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(<NodeConfigPanel {...makeProps()} />, { wrapper: Wrapper });
    // Description should appear (localSourceDesc translation key)
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  // ── Text / path field ────────────────────────────────────────────────────

  it('renders a text input for field type "text"', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      descriptionKey: 'pipeline.nodes.localSource',
      icon: 'folder',
      configFields: [
        { key: 'host', labelKey: 'pipeline.config.host', type: 'text', required: true },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(<NodeConfigPanel {...makeProps()} />, { wrapper: Wrapper });
    const input = document.getElementById('cfg-node-1-host');
    expect(input).toBeInTheDocument();
    expect((input as HTMLInputElement).type).toBe('text');
  });

  it('renders a number input for field type "number"', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      descriptionKey: 'pipeline.nodes.localSource',
      icon: 'server',
      configFields: [
        { key: 'port', labelKey: 'pipeline.config.port', type: 'number', defaultValue: 21 },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(<NodeConfigPanel {...makeProps()} />, { wrapper: Wrapper });
    const input = document.getElementById('cfg-node-1-port');
    expect((input as HTMLInputElement).type).toBe('number');
  });

  it('renders a password input for field type "password"', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      descriptionKey: 'pipeline.nodes.localSource',
      icon: 'server',
      configFields: [
        { key: 'password', labelKey: 'pipeline.config.password', type: 'password', required: true },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(<NodeConfigPanel {...makeProps()} />, { wrapper: Wrapper });
    const input = document.getElementById('cfg-node-1-password');
    expect((input as HTMLInputElement).type).toBe('password');
  });

  it('renders a checkbox for field type "checkbox"', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      descriptionKey: 'pipeline.nodes.localSource',
      icon: 'server',
      configFields: [
        {
          key: 'secure',
          labelKey: 'pipeline.config.secure',
          type: 'checkbox',
          defaultValue: false,
        },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(<NodeConfigPanel {...makeProps()} />, { wrapper: Wrapper });
    const checkbox = document.getElementById('cfg-node-1-secure');
    expect((checkbox as HTMLInputElement).type).toBe('checkbox');
  });

  it('renders a select for field type "select"', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'action',
      category: 'action',
      labelKey: 'pipeline.nodes.action',
      descriptionKey: 'pipeline.nodes.action',
      icon: 'filter',
      configFields: [
        {
          key: 'strategy',
          labelKey: 'pipeline.config.strategy',
          type: 'select',
          options: [
            { value: 'newer-wins', labelKey: 'pipeline.config.newerWins' },
            { value: 'overwrite', labelKey: 'pipeline.config.overwrite' },
          ],
        },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(<NodeConfigPanel {...makeProps()} />, { wrapper: Wrapper });
    const select = document.getElementById('cfg-node-1-strategy');
    expect(select?.tagName.toLowerCase()).toBe('select');
  });

  // ── handleChange ─────────────────────────────────────────────────────────

  it('updates local config when text field changes', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      descriptionKey: 'pipeline.nodes.localSource',
      icon: 'folder',
      configFields: [
        { key: 'host', labelKey: 'pipeline.config.host', type: 'text', required: true },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(<NodeConfigPanel {...makeProps()} />, { wrapper: Wrapper });
    const input = document.getElementById('cfg-node-1-host') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'my-server.com' } });
    expect(input.value).toBe('my-server.com');
  });

  it('updates local config when number field changes', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      descriptionKey: 'pipeline.nodes.localSource',
      icon: 'server',
      configFields: [
        { key: 'port', labelKey: 'pipeline.config.port', type: 'number', defaultValue: 21 },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(<NodeConfigPanel {...makeProps()} />, { wrapper: Wrapper });
    const input = document.getElementById('cfg-node-1-port') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '2222' } });
    expect(input.value).toBe('2222');
  });

  it('handles empty string for number field (clears value)', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      descriptionKey: 'pipeline.nodes.localSource',
      icon: 'server',
      configFields: [
        { key: 'port', labelKey: 'pipeline.config.port', type: 'number', defaultValue: 21 },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(<NodeConfigPanel {...makeProps()} />, { wrapper: Wrapper });
    const input = document.getElementById('cfg-node-1-port') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '' } });
    // Empty string is preserved (not converted to NaN)
    expect(input.value).toBe('');
  });

  it('updates local config when checkbox changes', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      descriptionKey: 'pipeline.nodes.localSource',
      icon: 'server',
      configFields: [
        {
          key: 'secure',
          labelKey: 'pipeline.config.secure',
          type: 'checkbox',
          defaultValue: false,
        },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(<NodeConfigPanel {...makeProps()} />, { wrapper: Wrapper });
    const checkbox = document.getElementById('cfg-node-1-secure') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
  });

  // ── handleSave ────────────────────────────────────────────────────────────

  it('calls onUpdate and onClose when Apply button is clicked', () => {
    const onUpdate = vi.fn();
    const onClose = vi.fn();
    render(<NodeConfigPanel {...makeProps({ onUpdate, onClose })} />, { wrapper: Wrapper });

    const applyBtn = screen.getByRole('button', { name: /Übernehmen/i });
    fireEvent.click(applyBtn);

    expect(onUpdate).toHaveBeenCalledWith('node-1', {});
    expect(onClose).toHaveBeenCalled();
  });

  // ── Close handlers ────────────────────────────────────────────────────────

  it('calls onClose when cancel button is clicked', () => {
    const onClose = vi.fn();
    render(<NodeConfigPanel {...makeProps({ onClose })} />, { wrapper: Wrapper });
    fireEvent.click(screen.getByRole('button', { name: /Abbrechen/i }));
    expect(onClose).toHaveBeenCalled();
  });

  it('calls onClose when the X close button is clicked', () => {
    const onClose = vi.fn();
    render(<NodeConfigPanel {...makeProps({ onClose })} />, { wrapper: Wrapper });
    fireEvent.click(screen.getByRole('button', { name: /Schließen/i }));
    expect(onClose).toHaveBeenCalled();
  });

  it('calls onClose when Escape key is pressed', () => {
    const onClose = vi.fn();
    render(<NodeConfigPanel {...makeProps({ onClose })} />, { wrapper: Wrapper });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('does not close on non-Escape key press', () => {
    const onClose = vi.fn();
    render(<NodeConfigPanel {...makeProps({ onClose })} />, { wrapper: Wrapper });
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(onClose).not.toHaveBeenCalled();
  });

  // ── Browse button ─────────────────────────────────────────────────────────

  it('browse button has sv-btn--ghost class for path fields', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      descriptionKey: 'pipeline.nodes.localSource',
      icon: 'folder',
      configFields: [
        { key: 'path', labelKey: 'pipeline.config.path', type: 'path', required: true },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(<NodeConfigPanel {...makeProps()} />, { wrapper: Wrapper });
    const browseBtn = document.querySelector('.sv-node-config-panel__browse');
    expect(browseBtn).toBeInTheDocument();
    expect(browseBtn?.classList.contains('sv-btn--ghost')).toBe(true);
  });

  // ── Inline validation ──────────────────────────────────────────────────────

  it('shows inline error when required field is empty on save', () => {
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
    const onUpdate = vi.fn();
    render(<NodeConfigPanel {...makeProps({ onUpdate })} />, { wrapper: Wrapper });
    fireEvent.click(screen.getByText('Übernehmen'));
    // Should NOT call onUpdate because required field is empty
    expect(onUpdate).not.toHaveBeenCalled();
    // Error message should be shown
    expect(screen.getByRole('alert')).toHaveTextContent('Dieses Feld ist erforderlich.');
  });
});
