// ---------------------------------------------------------------------------
// SyncVault — TriggerEditor tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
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

// Review 2026-11-12 #33: switching a trigger to "Zeitplan" showed daily 02:00
// in the picker but stored no cron, so the save was refused with a 400.
describe('TriggerEditor — schedule default (#33)', () => {
  it('stores the schedule it shows when the user switches to "Zeitplan"', () => {
    const onChange = vi.fn();
    render(
      <I18nextProvider i18n={i18n}>
        <TriggerEditor triggers={[{ type: 'manual' }]} onChange={onChange} actionTypes={[]} />
      </I18nextProvider>,
    );
    fireEvent.change(screen.getByTestId('trigger-type-0'), { target: { value: 'schedule' } });
    expect(onChange).toHaveBeenCalledWith([{ type: 'schedule', cron: '0 2 * * *' }]);
  });

  it('keeps an existing cron, and drops it when switching away from "Zeitplan"', () => {
    const onChange = vi.fn();
    render(
      <I18nextProvider i18n={i18n}>
        <TriggerEditor
          triggers={[{ type: 'schedule', cron: '0 3 * * 0' }]}
          onChange={onChange}
          actionTypes={[]}
        />
      </I18nextProvider>,
    );
    fireEvent.change(screen.getByTestId('trigger-type-0'), { target: { value: 'manual' } });
    expect(onChange).toHaveBeenLastCalledWith([{ type: 'manual' }]);
  });
});

// Review 2026-11-12 (3) #78: a "Beim Herunterfahren" trigger (set over the
// API, CLI or an import) showed as "Manuell" and was saved as manual.
describe('TriggerEditor — a stored trigger it does not offer (#78)', () => {
  it('shows a stored shutdown trigger as itself, also with advanced triggers hidden', async () => {
    localStorage.setItem('syncvault.settings.showAdvancedTriggers', 'false');
    await i18n.changeLanguage('de');
    render(
      <I18nextProvider i18n={i18n}>
        <TriggerEditor
          triggers={[{ type: 'system-shutdown' }]}
          onChange={vi.fn()}
          actionTypes={[]}
        />
      </I18nextProvider>,
    );
    const select = screen.getByTestId('trigger-type-0');
    if (!(select instanceof HTMLSelectElement)) throw new Error('not a select');
    expect(select.value).toBe('system-shutdown');
    expect(select.selectedOptions[0]?.textContent).toBe('Beim Herunterfahren');
  });

  it('does not offer the shutdown trigger in a fresh row', () => {
    render(
      <I18nextProvider i18n={i18n}>
        <TriggerEditor triggers={[{ type: 'manual' }]} onChange={vi.fn()} actionTypes={[]} />
      </I18nextProvider>,
    );
    const values = Array.from(screen.getByTestId('trigger-type-0').querySelectorAll('option')).map(
      (o) => o.getAttribute('value'),
    );
    expect(values).not.toContain('system-shutdown');
  });
});
