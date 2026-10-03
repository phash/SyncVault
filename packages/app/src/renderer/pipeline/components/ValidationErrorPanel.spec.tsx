// ---------------------------------------------------------------------------
// SyncVault — ValidationErrorPanel Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../../i18n/index.js';
import { ValidationErrorPanel } from './ValidationErrorPanel.js';
import type { PipelineError } from '../types.js';

function renderPanel(errors: PipelineError[], onNodeFocus = vi.fn()) {
  return render(
    <I18nextProvider i18n={i18n}>
      <ValidationErrorPanel errors={errors} onNodeFocus={onNodeFocus} />
    </I18nextProvider>,
  );
}

describe('ValidationErrorPanel', () => {
  it('renders nothing when errors array is empty', () => {
    const { container } = renderPanel([]);
    expect(container.firstChild).toBeNull();
  });

  it('renders error panel when errors exist', () => {
    const errors: PipelineError[] = [
      { type: 'no-source', messageKey: 'pipeline.validation.noSource' },
    ];
    renderPanel(errors);
    expect(screen.getByTestId('validation-error-panel')).toBeInTheDocument();
  });

  it('shows translated error message', () => {
    const errors: PipelineError[] = [
      { type: 'no-source', messageKey: 'pipeline.validation.noSource' },
    ];
    renderPanel(errors);
    expect(screen.getByText(/(source|Quell)/i)).toBeInTheDocument();
  });

  it('renders a button for errors with nodeId', () => {
    const errors: PipelineError[] = [
      { type: 'unconfigured', nodeId: 'node-1', messageKey: 'pipeline.validation.unconfigured' },
    ];
    renderPanel(errors);
    const btn = screen.getByRole('button');
    expect(btn).toBeInTheDocument();
  });

  it('calls onNodeFocus with correct nodeId when clicking node-linked error', () => {
    const onNodeFocus = vi.fn();
    const errors: PipelineError[] = [
      { type: 'unconfigured', nodeId: 'node-abc', messageKey: 'pipeline.validation.unconfigured' },
    ];
    renderPanel(errors, onNodeFocus);
    fireEvent.click(screen.getByRole('button'));
    expect(onNodeFocus).toHaveBeenCalledWith('node-abc');
  });

  it('renders plain text for errors without nodeId', () => {
    const errors: PipelineError[] = [
      { type: 'no-source', messageKey: 'pipeline.validation.noSource' },
    ];
    renderPanel(errors);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByTestId('validation-error-panel')).toBeInTheDocument();
  });

  it('renders multiple errors', () => {
    const errors: PipelineError[] = [
      { type: 'no-source', messageKey: 'pipeline.validation.noSource' },
      { type: 'unconfigured', nodeId: 'n1', messageKey: 'pipeline.validation.unconfigured' },
    ];
    renderPanel(errors);
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(2);
  });

  // APP-29: both keys were missing from every locale, so the English
  // fallback string was read out on a German page.
  it('labels the panel and the focus buttons in the UI language', async () => {
    await i18n.changeLanguage('de');
    renderPanel([{ type: 'no-source', messageKey: 'pipeline.validation.noSource', nodeId: 'n1' }]);
    expect(screen.getByLabelText('Fehler in der Pipeline')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Knoten anzeigen/ })).toBeInTheDocument();
  });
});
