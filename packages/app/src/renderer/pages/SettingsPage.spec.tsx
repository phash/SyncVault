// ---------------------------------------------------------------------------
// SyncVault — SettingsPage tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider } from '../context/NavigationContext.js';
import { SettingsPage } from './SettingsPage.js';

// ---------------------------------------------------------------------------
// Mock window.syncvault for service status
// ---------------------------------------------------------------------------

// Reference to the shell.openExternal mock so tests can assert on it
let openExternalMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  openExternalMock = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(window, 'syncvault', {
    value: {
      service: {
        getStatus: vi.fn().mockResolvedValue('running'),
      },
      window: {
        minimize: vi.fn(),
        maximize: vi.fn(),
        close: vi.fn(),
        isMaximized: vi.fn().mockResolvedValue(false),
      },
      app: {
        getVersion: vi.fn().mockResolvedValue('9.9.9'),
      },
      shell: {
        openExternal: openExternalMock,
      },
      on: vi.fn(),
      removeAllListeners: vi.fn(),
    },
    writable: true,
    configurable: true,
  });
});

// ---------------------------------------------------------------------------
// Test wrapper
// ---------------------------------------------------------------------------

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <I18nextProvider i18n={i18n}>
      <NavigationProvider>{children}</NavigationProvider>
    </I18nextProvider>
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SettingsPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('should render the settings page title', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });

    expect(await screen.findByText('Einstellungen')).toBeInTheDocument();
  });

  it('should render all section tabs', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });

    await screen.findByText('Einstellungen');

    expect(screen.getByRole('tab', { name: /Allgemein/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Dienst/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Benachrichtigungen/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Info/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /KI/i })).toBeInTheDocument();
  });

  it('should show General section by default', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });

    await screen.findByText('Einstellungen');

    // General section should be visible (not hidden)
    const generalPanel = document.getElementById('settings-panel-general');
    expect(generalPanel).toBeInTheDocument();
    expect(generalPanel?.hidden).toBe(false);

    // Language select should be visible in General tab
    expect(screen.getByLabelText(/Sprache/i)).toBeInTheDocument();
  });

  it('should switch to Service section on tab click', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });

    await screen.findByText('Einstellungen');

    const serviceTab = screen.getByRole('tab', { name: /Dienst/i });
    fireEvent.click(serviceTab);

    const servicePanel = document.getElementById('settings-panel-service');
    expect(servicePanel?.hidden).toBe(false);

    const generalPanel = document.getElementById('settings-panel-general');
    expect(generalPanel?.hidden).toBe(true);
  });

  it('should switch to About section on tab click', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });

    await screen.findByText('Einstellungen');

    const aboutTab = screen.getByRole('tab', { name: /Info/i });
    fireEvent.click(aboutTab);

    const aboutPanel = document.getElementById('settings-panel-about');
    expect(aboutPanel?.hidden).toBe(false);

    // Version comes from the window.syncvault.app.getVersion() mock
    // (9.9.9 in the global beforeEach stub)
    expect(await screen.findByText('9.9.9')).toBeInTheDocument();
  });

  it('should render theme radio buttons in General section', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });

    await screen.findByText('Einstellungen');

    // Theme radio group
    expect(screen.getByText(/Hell/)).toBeInTheDocument();
    expect(screen.getByText(/Dunkel/)).toBeInTheDocument();
    expect(screen.getByText(/Systemstandard/)).toBeInTheDocument();
  });

  it('should render save button for non-about sections', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });

    await screen.findByText('Einstellungen');

    // Save button should be present
    expect(screen.getByText('Speichern')).toBeInTheDocument();
  });

  it('should show loading state initially', () => {
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})));

    render(<SettingsPage />, { wrapper: Wrapper });

    expect(screen.getByText(/Lade Einstellungen/i)).toBeInTheDocument();
  });

  it('should have proper ARIA tab structure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });

    await screen.findByText('Einstellungen');

    const tablist = screen.getByRole('tablist');
    expect(tablist).toBeInTheDocument();

    const tabs = screen.getAllByRole('tab');
    expect(tabs.length).toBe(6);

    // First tab should be selected by default
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
  });

  it('should show Notifications section with email config', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ enableEmail: 'true' }),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });

    await screen.findByText('Einstellungen');

    const notifTab = screen.getByRole('tab', { name: /Benachrichtigungen/i });
    fireEvent.click(notifTab);

    // Desktop notifications checkbox should be visible
    const desktopNotifMatches = screen.getAllByText(/Desktop-Benachrichtigungen/i);
    expect(desktopNotifMatches.length).toBeGreaterThanOrEqual(1);

    // Email config fields should be visible since enableEmail is true
    expect(screen.getByLabelText(/SMTP-Host/i)).toBeInTheDocument();
  });

  it('should call updateSettings when Save button is clicked', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH' || init?.method === 'PUT') {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<SettingsPage />, { wrapper: Wrapper });
    await screen.findByText('Einstellungen');

    const saveBtn = screen.getByText('Speichern');
    fireEvent.click(saveBtn);

    await vi.waitFor(() => {
      const settingsCalls = fetchMock.mock.calls.filter((c) =>
        (c[0] as string).includes('/api/settings'),
      );
      expect(settingsCalls.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('should show save success message after successful save', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });
    await screen.findByText('Einstellungen');

    fireEvent.click(screen.getByText('Speichern'));

    expect(await screen.findByText(/gespeichert/i)).toBeInTheDocument();
  });

  it('should show error message when save fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (init?.method === 'PATCH' || init?.method === 'PUT') {
          return Promise.resolve({
            ok: false,
            status: 500,
            text: () => Promise.resolve('Internal Server Error'),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });
    await screen.findByText('Einstellungen');

    fireEvent.click(screen.getByText('Speichern'));

    expect(await screen.findByText(/Fehler/i)).toBeInTheDocument();
  });

  it('should change language setting when select changes', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });
    await screen.findByText('Einstellungen');

    const languageSelect = screen.getByLabelText(/Sprache/i);
    fireEvent.change(languageSelect, { target: { value: 'en' } });

    expect((languageSelect as HTMLSelectElement).value).toBe('en');
  });

  it('should toggle theme when radio button is clicked', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });
    await screen.findByText('Einstellungen');

    // Click the 'Dunkel' radio button
    const darkRadio = screen.getByDisplayValue('dark');
    fireEvent.click(darkRadio);
    expect((darkRadio as HTMLInputElement).checked).toBe(true);
  });

  it('should toggle autostart checkbox in Service section', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });
    await screen.findByText('Einstellungen');

    fireEvent.click(screen.getByRole('tab', { name: /Dienst/i }));

    const autostartCheckbox = screen.getByRole('checkbox');
    fireEvent.click(autostartCheckbox);
    expect((autostartCheckbox as HTMLInputElement).checked).toBe(true);
  });

  it('should toggle email notification checkbox in Notifications section', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });
    await screen.findByText('Einstellungen');

    fireEvent.click(screen.getByRole('tab', { name: /Benachrichtigungen/i }));

    // Find the email checkbox by its label text
    const emailCheckboxes = screen.getAllByRole('checkbox');
    const emailCheckbox = emailCheckboxes.find((cb) => {
      const label = cb.closest('label');
      return label?.textContent?.includes('E-Mail');
    });
    expect(emailCheckbox).toBeDefined();
    fireEvent.click(emailCheckbox!);
    expect((emailCheckbox as HTMLInputElement).checked).toBe(true);
  });

  it('should toggle desktop-notification (toast) checkbox in Notifications section', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });
    await screen.findByText('Einstellungen');

    fireEvent.click(screen.getByRole('tab', { name: /Benachrichtigungen/i }));

    // The toast checkbox is the first checkbox visible in the notifications section
    const desktopCheckbox = screen.getAllByRole('checkbox').find((cb) => {
      const label = cb.closest('label');
      return label?.textContent?.includes('Desktop');
    });
    expect(desktopCheckbox).toBeDefined();
    // enableToast defaults to true, clicking it sets it to false
    fireEvent.click(desktopCheckbox!);
    expect((desktopCheckbox as HTMLInputElement).checked).toBe(false);
  });

  it('should update SMTP fields when email config is visible', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ enableEmail: 'true' }),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });
    await screen.findByText('Einstellungen');

    fireEvent.click(screen.getByRole('tab', { name: /Benachrichtigungen/i }));

    // SMTP fields should be visible since enableEmail is true from loaded settings
    const smtpHost = await screen.findByLabelText(/SMTP-Host/i);
    fireEvent.change(smtpHost, { target: { value: 'mail.example.com' } });
    expect((smtpHost as HTMLInputElement).value).toBe('mail.example.com');

    const smtpPort = screen.getByLabelText(/SMTP-Port/i);
    fireEvent.change(smtpPort, { target: { value: '465' } });
    expect((smtpPort as HTMLInputElement).value).toBe('465');

    const smtpUser = screen.getByLabelText(/SMTP-Benutzer/i);
    fireEvent.change(smtpUser, { target: { value: 'user@example.com' } });
    expect((smtpUser as HTMLInputElement).value).toBe('user@example.com');

    const smtpPassword = screen.getByLabelText(/SMTP-Passwort/i);
    fireEvent.change(smtpPassword, { target: { value: 'secret' } });
    expect((smtpPassword as HTMLInputElement).value).toBe('secret');

    const emailRecipient = screen.getByLabelText(/Empfänger/i);
    fireEvent.change(emailRecipient, { target: { value: 'you@example.com' } });
    expect((emailRecipient as HTMLInputElement).value).toBe('you@example.com');
  });

  it('should show service status running when service.getStatus returns running', async () => {
    Object.defineProperty(window, 'syncvault', {
      value: {
        service: { getStatus: vi.fn().mockResolvedValue('running') },
        window: {
          minimize: vi.fn(),
          maximize: vi.fn(),
          close: vi.fn(),
          isMaximized: vi.fn().mockResolvedValue(false),
        },
        app: { getVersion: vi.fn().mockResolvedValue('9.9.9') },
        shell: { openExternal: vi.fn().mockResolvedValue(undefined) },
        on: vi.fn(),
        removeAllListeners: vi.fn(),
      },
      writable: true,
      configurable: true,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });
    await screen.findByText('Einstellungen');

    fireEvent.click(screen.getByRole('tab', { name: /Dienst/i }));

    // The service status should display running state
    expect(await screen.findByRole('status')).toBeInTheDocument();
  });

  // ── Buy Me A Coffee support block (About tab) ──────────────────────────
  describe('Buy Me A Coffee support block', () => {
    async function renderAboutTab(): Promise<void> {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: () => Promise.resolve({}),
        }),
      );
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Info/i }));
    }

    it('should render the support heading in the About tab', async () => {
      await renderAboutTab();
      expect(screen.getByText(/Entwicklung unterstützen/i)).toBeInTheDocument();
    });

    it('should render a Buy me a guitar button with accessible name', async () => {
      await renderAboutTab();
      const btn = screen.getByRole('button', { name: /Buy-Me-A-Coffee-Seite/i });
      expect(btn).toBeInTheDocument();
      expect(btn).toHaveTextContent(/Buy me a guitar/i);
    });

    it('should open the BMC URL via shell.openExternal when clicked', async () => {
      await renderAboutTab();
      const btn = screen.getByRole('button', { name: /Buy-Me-A-Coffee-Seite/i });
      fireEvent.click(btn);
      expect(openExternalMock).toHaveBeenCalledTimes(1);
      expect(openExternalMock).toHaveBeenCalledWith('https://buymeacoffee.com/phash');
    });

    it('should not call shell.openExternal until the button is clicked', async () => {
      await renderAboutTab();
      expect(openExternalMock).not.toHaveBeenCalled();
    });
  });
});
