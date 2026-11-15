// ---------------------------------------------------------------------------
// SyncVault — HelpPage unit tests
// ---------------------------------------------------------------------------

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider } from '../context/NavigationContext.js';
import { HelpPage } from './HelpPage.js';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// Mock Vite ?url imports (placeholder PNGs)
vi.mock('../../../docs/manual/screenshots/screen-01-dashboard.png?url', () => ({
  default: 'screen-01-dashboard.png',
}));
vi.mock('../../../docs/manual/screenshots/screen-02-jobs.png?url', () => ({
  default: 'screen-02-jobs.png',
}));
vi.mock('../../../docs/manual/screenshots/screen-03-pipeline-empty.png?url', () => ({
  default: 'screen-03-pipeline-empty.png',
}));
vi.mock('../../../docs/manual/screenshots/screen-04-pipeline-node.png?url', () => ({
  default: 'screen-04-pipeline-node.png',
}));
vi.mock('../../../docs/manual/screenshots/screen-05-pipeline-save.png?url', () => ({
  default: 'screen-05-pipeline-save.png',
}));
vi.mock('../../../docs/manual/screenshots/screen-06-logs.png?url', () => ({
  default: 'screen-06-logs.png',
}));
vi.mock('../../../docs/manual/screenshots/screen-07-settings.png?url', () => ({
  default: 'screen-07-settings.png',
}));
vi.mock('../../../docs/manual/screenshots/screen-08-photo-sync.png?url', () => ({
  default: 'screen-08-photo-sync.png',
}));
vi.mock('../../../docs/manual/screenshots/screen-09-ai-chat.png?url', () => ({
  default: 'screen-09-ai-chat.png',
}));

// Mock Electron IPC bridge
beforeAll(() => {
  Object.defineProperty(window, 'syncvault', {
    value: {
      app: {
        getVersion: vi.fn().mockResolvedValue('1.0.0'),
        getDocsPath: vi.fn().mockResolvedValue('file:///docs/manual/index.html'),
      },
      shell: {
        openExternal: vi.fn().mockResolvedValue(undefined),
      },
    },
    writable: true,
  });
});

// ---------------------------------------------------------------------------
// Test wrapper
// ---------------------------------------------------------------------------

function renderHelp() {
  return render(
    <I18nextProvider i18n={i18n}>
      <NavigationProvider>
        <HelpPage />
      </NavigationProvider>
    </I18nextProvider>,
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('HelpPage', () => {
  it('renders the page container with correct testid', () => {
    renderHelp();
    expect(screen.getByTestId('page-help')).toBeInTheDocument();
  });

  it('renders h2 with the help title', () => {
    renderHelp();
    // Default locale is German → "Benutzerhandbuch"
    const heading = screen.getByRole('heading', { level: 2, name: /benutzerhandbuch/i });
    expect(heading).toBeInTheDocument();
  });

  it('renders "Open in Browser" button', () => {
    renderHelp();
    expect(screen.getByTestId('help-open-browser')).toBeInTheDocument();
  });

  // Review 2026-11-12 #84: the button opened a bundled German manual from
  // March 2026 (SFTP, encryption …) and failed silently when it was missing.
  // It opens the current help on the project site now.
  it('"Im Browser öffnen" opens the current help on the project site', async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined);
    window.syncvault.shell.openExternal = openExternal;
    renderHelp();
    fireEvent.click(screen.getByTestId('help-open-browser'));
    expect(openExternal).toHaveBeenCalledWith('https://syncvault.mr-development.de/hilfe.html');
    await Promise.resolve();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says so when the browser could not be opened', async () => {
    window.syncvault.shell.openExternal = vi.fn().mockRejectedValue(new Error('refused'));
    renderHelp();
    fireEvent.click(screen.getByTestId('help-open-browser'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Browser/);
  });

  // Review 2026-11-12 #182: Wiederherstellen, Updates and the Windows
  // service had no help, and the settings list left out the Pipeline tab.
  it('has a section for Undo, Updates and the Windows service, each in the TOC', () => {
    renderHelp();
    const nav = screen.getByRole('navigation', { name: /inhaltsverzeichnis/i });
    for (const id of ['undo', 'updates', 'service']) {
      expect(nav.querySelector(`a[href="#${id}"]`)).not.toBeNull();
      expect(document.getElementById(id)?.querySelector('h3')).not.toBeNull();
    }
    expect(document.getElementById('service')).toHaveTextContent(/härten/);
    expect(document.getElementById('service')).toHaveTextContent(/freigegeben/);
  });

  it('lists every settings tab, Pipeline and the work folder included', () => {
    renderHelp();
    const items = document.querySelectorAll('#settings li');
    expect(items).toHaveLength(8);
    expect(document.getElementById('settings')).toHaveTextContent(/Pipeline/);
    expect(document.getElementById('settings')).toHaveTextContent(/Arbeitsordner/);
  });

  it('renders TOC nav with aria-label', () => {
    renderHelp();
    // Default locale is German → "Inhaltsverzeichnis"
    const nav = screen.getByRole('navigation', { name: /inhaltsverzeichnis/i });
    expect(nav).toBeInTheDocument();
  });

  it('renders all section headings', () => {
    renderHelp();
    // Default locale is German
    const expectedSections = [
      /einführung/i,
      /dashboard/i,
      /jobs verwalten/i,
      /einen job erstellen/i,
      /pipeline-editor/i,
      /verlauf/i,
      /einstellungen/i,
      /foto-synchronisierung/i,
      /ki-job-assistent/i,
      /tastaturkürzel/i,
    ];
    for (const name of expectedSections) {
      expect(screen.getByRole('heading', { name })).toBeInTheDocument();
    }
  });

  it('all screenshots have non-empty alt attributes', () => {
    renderHelp();
    const images = screen.getAllByRole('img');
    expect(images.length).toBeGreaterThan(0);
    for (const img of images) {
      expect(img).toHaveAttribute('alt');
      expect(img.getAttribute('alt')).not.toBe('');
    }
  });

  it('renders keyboard shortcuts table', () => {
    renderHelp();
    const table = screen.getByRole('table', { name: /Tastenkürzel/i });
    expect(table).toBeInTheDocument();
  });

  // APP-29: the body was hard-coded English and documented shortcuts that do
  // not exist (Alt+1..4, "?", F1, Ctrl+S). The real ones: Ctrl+1..8 in
  // sidebar order (4 = Photo sync).
  it('is translated and documents the real navigation shortcuts', () => {
    renderHelp();
    const table = screen.getByRole('table', { name: /Tastenkürzel/i });
    expect(table.textContent).toMatch(/Strg\s*\+\s*1\s*…\s*8/);
    expect(table.textContent).toContain('4 Foto-Sync');
    expect(table.textContent).not.toMatch(/Alt|F1/);
    expect(screen.getByRole('article').textContent).not.toContain('SyncVault is a Windows');
  });
  // Review 2026-11-12 #143: the table hard-coded "Ctrl" / "Shift" while the
  // same German page says "Strg+5" and the Delete key next to them is "Entf".
  it('names the modifier keys the way a German keyboard labels them', () => {
    renderHelp();
    const table = screen.getByRole('table', { name: /Tastenkürzel/i });
    expect(table.textContent).toContain('Strg');
    expect(table.textContent).toContain('Umschalt');
    expect(table.textContent).not.toMatch(/Ctrl|Shift/);
  });

  it('keeps "Ctrl" and "Shift" in English', async () => {
    await i18n.changeLanguage('en');
    try {
      renderHelp();
      const table = await screen.findByRole('table', { name: /Keyboard shortcuts/i });
      expect(table.textContent).toMatch(/Ctrl\s*\+\s*Z/);
      expect(table.textContent).toContain('Shift');
    } finally {
      await i18n.changeLanguage('de');
    }
  });
  // Review 2026-11-12 #154: the help named settings that do not exist under
  // those names („Start mit Windows“, „KI-Assistent“, „Sicherung“) and never
  // mentioned the history retention that deletes old runs.
  describe('settings help names the real settings', () => {
    function settingsItems(): string[] {
      const section = document.getElementById('settings');
      if (section === null) throw new Error('no settings section');
      return Array.from(section.querySelectorAll('li')).map((li) => li.textContent ?? '');
    }

    it.each(['settings.autostart', 'ai.backend', 'settings.backup.tab', 'settings.history.title'])(
      'mentions „%s“ by its label',
      (key) => {
        renderHelp();
        const label = i18n.t(key);
        expect(settingsItems().some((text) => text.includes(label))).toBe(true);
      },
    );

    it('does not promise a start with Windows', () => {
      renderHelp();
      expect(settingsItems().join(' ')).not.toContain('Start mit Windows');
      expect(settingsItems().join(' ')).toMatch(/Anmeldung/);
    });

    it('the AI assistant section sends the user to the real tab', () => {
      renderHelp();
      const section = document.getElementById('ai-assistant');
      expect(section?.textContent).toContain(`Einstellungen › ${i18n.t('ai.backend')}`);
    });
  });

  it('the browser button says the online help is German only — in German it needs no note', async () => {
    renderHelp();
    expect(screen.getByTestId('help-open-browser')).toHaveTextContent(/^Im Browser öffnen$/);
    await i18n.changeLanguage('en');
    try {
      expect(await screen.findByTestId('help-open-browser')).toHaveTextContent(/German/);
    } finally {
      await i18n.changeLanguage('de');
    }
  });

  // 0.11.2: "Problem melden" opens the error report dialog.
  it('"Fehler an den Entwickler schicken" opens the report dialog', async () => {
    const collect = vi.fn().mockResolvedValue([]);
    Object.assign(window.syncvault, {
      report: { collect, send: vi.fn(), save: vi.fn() },
    });
    renderHelp();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Fehler an den Entwickler schicken' }));
    expect(
      await screen.findByRole('dialog', { name: 'Fehler an den Entwickler schicken' }),
    ).toBeInTheDocument();
    expect(collect).toHaveBeenCalledTimes(1);
  });
});
