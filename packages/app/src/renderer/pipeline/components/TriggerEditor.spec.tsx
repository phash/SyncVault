// ---------------------------------------------------------------------------
// SyncVault — TriggerEditor tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../../i18n/index.js';
import { TriggerEditor } from './TriggerEditor.js';

beforeEach(() => {
  // Advanced triggers visible, so the test sees the complete option list.
  localStorage.clear();
  localStorage.setItem('syncvault.settings.showAdvancedTriggers', 'true');
});

describe('TriggerEditor', () => {
  it('no longer offers the dead drive-connect trigger (owner decision)', () => {
    render(
      <I18nextProvider i18n={i18n}>
        <TriggerEditor triggers={[{ type: 'manual' }]} onChange={vi.fn()} actionTypes={[]} />
      </I18nextProvider>,
    );
    const values = Array.from(screen.getByTestId('trigger-type-0').querySelectorAll('option')).map(
      (o) => o.getAttribute('value'),
    );
    expect(values).toContain('manual');
    expect(values).not.toContain('drive-connect');
  });
});
