// ---------------------------------------------------------------------------
// SyncVault — SettingsPage tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type React from 'react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider, useNavigation, useUnsavedWork } from '../context/NavigationContext.js';
import { SettingsPage } from './SettingsPage.js';
import {
  createFakeWebSocket,
  FakeWebSocketProvider,
  type FakeWebSocket,
} from '../test-utils/fake-web-socket.js';

/** A fetch body as the JSON string these tests send — never `[object Object]`. */
function bodyText(body: unknown): string {
  return typeof body === 'string' ? body : '';
}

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

let socket: FakeWebSocket = createFakeWebSocket();

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <I18nextProvider i18n={i18n}>
      <FakeWebSocketProvider socket={socket}>
        <NavigationProvider>{children}</NavigationProvider>
      </FakeWebSocketProvider>
    </I18nextProvider>
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SettingsPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    socket = createFakeWebSocket();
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

  it('should switch to the folder-access section on tab click', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: ['C:\\Users\\m\\Documents'] }),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });

    await screen.findByText('Einstellungen');

    fireEvent.click(screen.getByRole('tab', { name: /Ordner & Zugriff/i }));

    const panel = document.getElementById('settings-panel-paths');
    expect(panel?.hidden).toBe(false);
    expect(await screen.findByTestId('allowed-roots')).toBeInTheDocument();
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

  // 0.11.2: the About tab links the error report dialog.
  it('About opens the error report dialog', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({}) }),
    );
    const collect = vi.fn().mockResolvedValue([]);
    Object.assign(window.syncvault, { report: { collect, send: vi.fn(), save: vi.fn() } });
    render(<SettingsPage />, { wrapper: Wrapper });
    await screen.findByText('Einstellungen');
    fireEvent.click(screen.getByRole('tab', { name: /Info/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Fehler an den Entwickler schicken' }));
    expect(
      await screen.findByRole('dialog', { name: 'Fehler an den Entwickler schicken' }),
    ).toBeInTheDocument();
    expect(collect).toHaveBeenCalledTimes(1);
  });

  // Review 2026-11-12 #83: the About tab linked to hosts the project does
  // not use and called the MIT-licensed app "UNLICENSED".
  it('About links to the project site and repository and names the MIT licence', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({}) }),
    );
    render(<SettingsPage />, { wrapper: Wrapper });
    await screen.findByText('Einstellungen');
    fireEvent.click(screen.getByRole('tab', { name: /Info/i }));
    const site = screen.getByRole('link', { name: 'syncvault.mr-development.de' });
    expect(site.getAttribute('href')).toMatch(/^https:\/\/syncvault\.mr-development\.de\//);
    expect(screen.getByRole('link', { name: 'GitHub' })).toHaveAttribute(
      'href',
      'https://github.com/phash/SyncVault',
    );
    expect(screen.getByText('MIT')).toBeInTheDocument();
    expect(screen.queryByText('UNLICENSED')).toBeNull();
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
    expect(tabs.length).toBe(8);

    // First tab should be selected by default
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
  });

  it('should show Notifications section with email config', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { enabled: true, smtp_host: 'mail.x' } }),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });

    await screen.findByText('Einstellungen');

    const notifTab = screen.getByRole('tab', { name: /Benachrichtigungen/i });
    fireEvent.click(notifTab);

    // APP-17: the desktop-notification toggle did nothing and was removed.
    expect(screen.queryByText(/Desktop-Benachrichtigungen/i)).not.toBeInTheDocument();

    // Email config fields should be visible since enableEmail is true
    expect(screen.getByLabelText(/SMTP-Host/i)).toBeInTheDocument();
  });

  it('should call updateSettings when Save button is clicked', async () => {
    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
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
      vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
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

    const autostartCheckbox = screen.getByRole('checkbox', { name: 'Bei der Anmeldung starten' });
    fireEvent.click(autostartCheckbox);
    expect((autostartCheckbox as HTMLInputElement).checked).toBe(true);
  });

  describe('start in tray', () => {
    function stubBridge(startInTray: boolean) {
      const app = {
        getVersion: vi.fn().mockResolvedValue('9.9.9'),
        getAutostart: vi.fn().mockResolvedValue(true),
        setAutostart: vi.fn().mockResolvedValue(undefined),
        getStartInTray: vi.fn().mockResolvedValue(startInTray),
        setStartInTray: vi.fn().mockResolvedValue(undefined),
      };
      Object.defineProperty(window, 'syncvault', {
        value: {
          service: { getStatus: vi.fn().mockResolvedValue('running') },
          app,
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        },
        writable: true,
        configurable: true,
      });
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({}) }),
      );
      return app;
    }

    it('shows the stored choice and saves a change', async () => {
      const app = stubBridge(true);
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Dienst/i }));

      const tray = await screen.findByRole('checkbox', {
        name: 'Bei der Anmeldung im Infobereich starten',
      });
      await waitFor(() => expect((tray as HTMLInputElement).checked).toBe(true));
      fireEvent.click(tray);
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      await waitFor(() => expect(app.setStartInTray).toHaveBeenCalledWith(false));
    });

    it('is disabled while autostart is off', async () => {
      const app = stubBridge(true);
      app.getAutostart.mockResolvedValue(false);
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Dienst/i }));

      const tray = await screen.findByRole('checkbox', {
        name: 'Bei der Anmeldung im Infobereich starten',
      });
      await waitFor(() => expect(tray).toBeDisabled());
      fireEvent.click(screen.getByRole('checkbox', { name: 'Bei der Anmeldung starten' }));
      expect(tray).not.toBeDisabled();
    });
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

  it('should update SMTP fields when email config is visible', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { enabled: true } }),
      }),
    );

    render(<SettingsPage />, { wrapper: Wrapper });
    await screen.findByText('Einstellungen');

    fireEvent.click(screen.getByRole('tab', { name: /Benachrichtigungen/i }));

    // SMTP fields are visible since the email config says enabled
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

  // Review 2026-11-12 #51: an untrusted certificate showed nodemailer's raw
  // English "self-signed certificate in certificate chain".
  it.each([
    ['TLS_CERT', /Zertifikat des Mailservers/],
    ['TLS_UNAVAILABLE', /keine verschlüsselte Verbindung/],
  ])('names a %s failure of the test mail in plain words', async (code, text) => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve(
              String(url).includes('test-email')
                ? { data: { success: false, code, error: 'self-signed certificate in chain' } }
                : { data: { enabled: true, smtp_host: 'mail.x' } },
            ),
        }),
      ),
    );

    render(<SettingsPage />, { wrapper: Wrapper });
    await screen.findByText('Einstellungen');
    fireEvent.click(screen.getByRole('tab', { name: /Benachrichtigungen/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Test-E-Mail senden' }));

    const result = await screen.findByTestId('email-test-result');
    expect(result.textContent).toMatch(text);
    expect(result.textContent).not.toContain('self-signed');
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
  });

  // ── Backup & Restore section ───────────────────────────────────────────
  // The page talks to the service via the `useServiceApi` hook, which itself
  // uses the global `fetch`. Matching the rest of this file, we stub `fetch`
  // and route by URL + method:
  //   GET  /api/backup → listBackups()  → BackupListItem[]
  //   POST /api/backup → createBackup() → { backupDir, sizeBytes }
  // The folder picker and restore go through the preload bridge
  // (`window.syncvault.dialog.openDirectory` / `window.syncvault.backup.restore`).
  describe('Backup & Restore section', () => {
    interface BackupSetup {
      backups?: Array<{
        backupDir: string;
        createdAt: string;
        sizeBytes: number;
        manifest: {
          appVersion: string;
          reason: string;
          schemaVersion: number;
          targetVersion?: string;
        } | null;
      }>;
      createResult?: { backupDir: string; sizeBytes: number };
      /** A refused POST /api/backup (#82). */
      createFailure?: { status: number; body: Record<string, unknown> };
      /** Answer of POST /api/settings/allowed-roots/check (#82). */
      pathStatus?: string;
      /** #157: the `access` of each check, in order (the last one repeats). */
      pathAccess?: string[];
      /** #157: the service link (default: embedded). */
      link?: string;
      grant?: ReturnType<typeof vi.fn>;
      openDirectory?: ReturnType<typeof vi.fn>;
      restore?: ReturnType<typeof vi.fn>;
    }

    function setupBackupMocks(opts: BackupSetup = {}): {
      fetchMock: ReturnType<typeof vi.fn>;
      restoreMock: ReturnType<typeof vi.fn>;
      openDirectoryMock: ReturnType<typeof vi.fn>;
    } {
      const backups = opts.backups ?? [];
      const createResult = opts.createResult ?? { backupDir: '/x/manual-0.6.1', sizeBytes: 4096 };
      const openDirectoryMock = opts.openDirectory ?? vi.fn().mockResolvedValue(null);
      const restoreMock = opts.restore ?? vi.fn().mockResolvedValue({ success: true });

      let checks = 0;
      const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (url.includes('/api/settings/allowed-roots/check')) {
          const accessList = opts.pathAccess ?? [];
          const access = accessList[Math.min(checks, accessList.length - 1)];
          checks++;
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                data: {
                  status: opts.pathStatus ?? 'allowed',
                  ...(access !== undefined ? { access } : {}),
                },
              }),
          });
        }
        if (url.includes('/api/settings/allowed-roots')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ data: ['C:\\Users\\m\\Documents'] }),
          });
        }
        if (url.includes('/api/backup')) {
          if (init?.method === 'POST' && opts.createFailure) {
            const failure = opts.createFailure;
            return Promise.resolve({
              ok: false,
              status: failure.status,
              text: () => Promise.resolve(JSON.stringify(failure.body)),
            });
          }
          if (init?.method === 'POST') {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: () => Promise.resolve(createResult),
            });
          }
          // GET → list
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(backups),
          });
        }
        // Everything else (settings, ollama status, …) → empty object
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
      });
      vi.stubGlobal('fetch', fetchMock);

      // Re-define window.syncvault to add the backup + dialog bridges the
      // section depends on (the global beforeEach stub omits them).
      Object.defineProperty(window, 'syncvault', {
        value: {
          service: {
            getStatus: vi.fn().mockResolvedValue('running'),
            getLink: vi.fn().mockResolvedValue(opts.link ?? 'embedded'),
            ...(opts.grant ? { grant: opts.grant } : {}),
          },
          window: {
            minimize: vi.fn(),
            maximize: vi.fn(),
            close: vi.fn(),
            isMaximized: vi.fn().mockResolvedValue(false),
          },
          app: { getVersion: vi.fn().mockResolvedValue('9.9.9') },
          shell: { openExternal: vi.fn().mockResolvedValue(undefined) },
          dialog: { openDirectory: openDirectoryMock },
          backup: { restore: restoreMock },
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        },
        writable: true,
        configurable: true,
      });

      return { fetchMock, restoreMock, openDirectoryMock };
    }

    async function renderBackupTab(opts: BackupSetup = {}): Promise<{
      fetchMock: ReturnType<typeof vi.fn>;
      restoreMock: ReturnType<typeof vi.fn>;
      openDirectoryMock: ReturnType<typeof vi.fn>;
    }> {
      const mocks = setupBackupMocks(opts);
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Sicherung/i }));
      // The section renders synchronously on tab switch; await its presence.
      await screen.findByTestId('settings-backup-section');
      return mocks;
    }

    const sampleBackup = {
      backupDir: '/x/manual-0.6.1-2026-06-16T10-00-00',
      createdAt: '2026-06-16T10:00:00.000Z',
      sizeBytes: 4096,
      manifest: { appVersion: '0.6.1', reason: 'manual', schemaVersion: 8 },
    };

    it('shows the empty state, section, and keyring note when there are no backups', async () => {
      await renderBackupTab({ backups: [] });

      expect(screen.getByTestId('settings-backup-section')).toBeInTheDocument();
      // listBackups resolves [] → empty placeholder appears (async load).
      expect(await screen.findByTestId('backup-empty')).toBeInTheDocument();
      expect(screen.queryByTestId('backup-list')).not.toBeInTheDocument();
      // The keyring caveat must always be visible.
      expect(screen.getByTestId('backup-keyring-note')).toBeInTheDocument();
    });

    // Review 2026-11-12 #151: raw UTC ISO time, internal reason codes and
    // ungrouped KB; manual snapshots could not be deleted.
    it('shows each snapshot with local time, a named reason, versions and a readable size', async () => {
      const createdAt = '2026-11-13T05:38:31.412Z';
      await renderBackupTab({
        backups: [
          {
            backupDir: '/x/pre-update-0.10.8-20261113-053831',
            createdAt,
            sizeBytes: 49_369_088,
            manifest: {
              appVersion: '0.10.8',
              reason: 'pre-update',
              targetVersion: '0.10.9',
              schemaVersion: 9,
            },
          },
        ],
      });
      const row = (await screen.findByTestId('backup-list')).querySelector('li')!;
      expect(row).toHaveTextContent(new Date(createdAt).toLocaleString('de'));
      expect(row).toHaveTextContent(/Vor dem Update auf 0\.10\.9/);
      expect(row).toHaveTextContent(/0\.10\.8/);
      expect(row).toHaveTextContent(/47[,.]1 MB/);
      expect(row).not.toHaveTextContent('pre-update');
      expect(row).not.toHaveTextContent('T05:38');
      expect(row).not.toHaveTextContent('KB');
    });

    it('deletes a snapshot after confirmation and reloads the list', async () => {
      const { fetchMock } = await renderBackupTab({ backups: [sampleBackup] });
      fireEvent.click(await screen.findByTestId('backup-delete-btn'));
      const dialog = await screen.findByRole('alertdialog');
      fireEvent.click(within(dialog).getByRole('button', { name: /Löschen/i }));
      await vi.waitFor(() => {
        const del = fetchMock.mock.calls.filter(
          (c) => (c[0] as string).endsWith('/api/backup') && c[1]?.method === 'DELETE',
        );
        expect(del).toHaveLength(1);
        expect(JSON.parse(bodyText(del[0]![1]?.body))).toEqual({
          backupDir: sampleBackup.backupDir,
        });
      });
      await vi.waitFor(() =>
        expect(
          fetchMock.mock.calls.filter(
            (c) => (c[0] as string).endsWith('/api/backup') && (c[1]?.method ?? 'GET') === 'GET',
          ).length,
        ).toBeGreaterThanOrEqual(2),
      );
    });

    it('renders the backup list with a restore button per item', async () => {
      await renderBackupTab({ backups: [sampleBackup] });

      const list = await screen.findByTestId('backup-list');
      expect(list).toBeInTheDocument();
      const restoreButtons = screen.getAllByTestId('backup-restore-btn');
      expect(restoreButtons.length).toBeGreaterThanOrEqual(1);
      // No empty placeholder when at least one backup exists.
      expect(screen.queryByTestId('backup-empty')).not.toBeInTheDocument();
    });

    // Review 2026-11-12 #82: "Konfiguration jetzt sichern" writes to the listed
    // default folder and asks nothing — a cancelled picker used to create a
    // backup anyway.
    it('creates a backup in the default folder without a folder dialog', async () => {
      const { fetchMock, openDirectoryMock } = await renderBackupTab({
        backups: [],
        createResult: { backupDir: '/x/manual-0.6.1-new', sizeBytes: 4096 },
      });

      fireEvent.click(screen.getByTestId('backup-create-btn'));

      await vi.waitFor(() => {
        const postCalls = fetchMock.mock.calls.filter(
          (c) => (c[0] as string).includes('/api/backup') && c[1]?.method === 'POST',
        );
        expect(postCalls.length).toBe(1);
        expect(JSON.parse(bodyText(postCalls[0]![1]?.body))).not.toHaveProperty('destDir');
      });
      expect(openDirectoryMock).not.toHaveBeenCalled();

      const msg = await screen.findByTestId('backup-msg');
      expect(msg).toHaveTextContent(/Konfiguration gesichert/i);
    });

    describe('export to a folder and restore from one (#82)', () => {
      const postsTo = (fetchMock: ReturnType<typeof vi.fn>) =>
        fetchMock.mock.calls.filter(
          (c) => (c[0] as string).includes('/api/backup') && c[1]?.method === 'POST',
        );

      it('a cancelled folder dialog creates nothing', async () => {
        const { fetchMock, openDirectoryMock } = await renderBackupTab();
        fireEvent.click(screen.getByTestId('backup-export-btn'));
        await vi.waitFor(() => expect(openDirectoryMock).toHaveBeenCalledTimes(1));
        await act(async () => {});
        expect(postsTo(fetchMock)).toHaveLength(0);
        expect(screen.queryByTestId('backup-msg')).not.toBeInTheDocument();
      });

      it('grants the picked folder, exports there and says how to restore it', async () => {
        const { fetchMock } = await renderBackupTab({
          pathStatus: 'not-allowed',
          openDirectory: vi.fn().mockResolvedValue('D:\\Export'),
          createResult: { backupDir: 'D:\\Export\\manual-x', sizeBytes: 1 },
        });
        fireEvent.click(screen.getByTestId('backup-export-btn'));
        await vi.waitFor(() => expect(postsTo(fetchMock)).toHaveLength(1));
        expect(JSON.parse(bodyText(postsTo(fetchMock)[0]![1]?.body))).toMatchObject({
          destDir: 'D:\\Export',
        });
        const put = fetchMock.mock.calls.find(
          (c) => (c[0] as string).endsWith('/api/settings/allowed-roots') && c[1]?.method === 'PUT',
        );
        expect(JSON.parse(bodyText(put?.[1]?.body))).toMatchObject({
          roots: ['C:\\Users\\m\\Documents', 'D:\\Export'],
        });
        expect(await screen.findByTestId('backup-msg')).toHaveTextContent(
          /Aus Ordner wiederherstellen/,
        );
      });

      it('names a folder the service may not write to', async () => {
        await renderBackupTab({
          openDirectory: vi.fn().mockResolvedValue('D:\\Export'),
          createFailure: { status: 403, body: { error: 'x', code: 'PATH_POLICY' } },
        });
        fireEvent.click(screen.getByTestId('backup-export-btn'));
        expect(await screen.findByTestId('backup-msg')).toHaveTextContent(
          /darf SyncVault nicht schreiben/,
        );
      });

      // Review 2026-11-12 #157: the hardened service cannot write into the
      // user's profile; the export failed with the generic text.
      it('offers the service grant instead of a doomed export, then exports', async () => {
        const grant = vi.fn().mockResolvedValue({ ok: true });
        const { fetchMock } = await renderBackupTab({
          link: 'paired',
          pathStatus: 'allowed',
          pathAccess: ['no-access', 'ok'],
          grant,
          openDirectory: vi.fn().mockResolvedValue('C:\\Users\\admin\\Desktop'),
          createResult: { backupDir: 'C:\\Users\\admin\\Desktop\\manual-x', sizeBytes: 1 },
        });
        fireEvent.click(screen.getByTestId('backup-export-btn'));
        expect(await screen.findByTestId('backup-msg')).toHaveTextContent(
          i18n.t('simpleJob.access.serviceNoAccess'),
        );
        expect(postsTo(fetchMock)).toHaveLength(0);
        fireEvent.click(screen.getByTestId('backup-export-service-grant'));
        await vi.waitFor(() => expect(grant).toHaveBeenCalledWith(['C:\\Users\\admin\\Desktop']));
        await vi.waitFor(() => expect(postsTo(fetchMock)).toHaveLength(1));
        expect(await screen.findByTestId('backup-msg')).toHaveTextContent(
          /Konfiguration gesichert/,
        );
        expect(screen.queryByTestId('backup-export-service-grant')).toBeNull();
      });

      it('asks again after granting a new folder, and offers the service grant', async () => {
        const { fetchMock } = await renderBackupTab({
          link: 'paired',
          pathStatus: 'not-allowed',
          pathAccess: ['unknown', 'no-access'],
          grant: vi.fn(),
          openDirectory: vi.fn().mockResolvedValue('C:\\Users\\admin\\Desktop'),
        });
        fireEvent.click(screen.getByTestId('backup-export-btn'));
        expect(await screen.findByTestId('backup-export-service-grant')).toBeInTheDocument();
        expect(postsTo(fetchMock)).toHaveLength(0);
      });

      it('names a cancelled service grant', async () => {
        await renderBackupTab({
          link: 'paired',
          pathAccess: ['no-access'],
          grant: vi.fn().mockResolvedValue({ ok: false, error: 'cancelled' }),
          openDirectory: vi.fn().mockResolvedValue('C:\\Users\\admin\\Desktop'),
        });
        fireEvent.click(screen.getByTestId('backup-export-btn'));
        fireEvent.click(await screen.findByTestId('backup-export-service-grant'));
        expect(await screen.findByTestId('backup-msg')).toHaveTextContent(
          i18n.t('simpleJob.access.serviceGrantCancelled'),
        );
      });

      it.each([
        ['paired', 'simpleJob.access.serviceNoAccess', true],
        ['embedded', 'simpleJob.access.noPermission', false],
      ])('explains an EACCES from the export (%s)', async (link, key, offersGrant) => {
        await renderBackupTab({
          link,
          grant: vi.fn(),
          openDirectory: vi.fn().mockResolvedValue('D:\\Export'),
          createFailure: { status: 500, body: { error: 'Internal server error', code: 'EACCES' } },
        });
        fireEvent.click(screen.getByTestId('backup-export-btn'));
        expect(await screen.findByTestId('backup-msg')).toHaveTextContent(i18n.t(key));
        expect(screen.queryByTestId('backup-export-service-grant') !== null).toBe(offersGrant);
      });

      it('restores a backup picked from a folder after confirmation', async () => {
        const restoreMock = vi.fn().mockResolvedValue({ success: true });
        await renderBackupTab({
          openDirectory: vi.fn().mockResolvedValue('D:\\Export\\manual-x'),
          restore: restoreMock,
        });
        fireEvent.click(screen.getByTestId('backup-restore-folder-btn'));
        const dialog = await screen.findByRole('alertdialog');
        fireEvent.click(within(dialog).getByRole('button', { name: /Wiederherstellen/i }));
        await vi.waitFor(() => expect(restoreMock).toHaveBeenCalledWith('D:\\Export\\manual-x'));
      });
    });

    it('opens a confirm dialog on restore and invokes backup.restore on confirm', async () => {
      const restoreMock = vi.fn().mockResolvedValue({ success: true });
      await renderBackupTab({ backups: [sampleBackup], restore: restoreMock });

      await screen.findByTestId('backup-list');
      fireEvent.click(screen.getAllByTestId('backup-restore-btn')[0]!);

      // The ConfirmDialog (role=alertdialog) appears with the confirm prompt.
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveTextContent(/Jobs und Einstellungen durch diese Sicherung ersetzen/i);

      // Confirm → restore is invoked with the selected backupDir. The dialog
      // confirm button shares its label with the per-item restore buttons, so
      // scope the lookup to the dialog itself.
      const confirmBtn = within(dialog).getByRole('button', { name: /Wiederherstellen/i });
      fireEvent.click(confirmBtn);

      await vi.waitFor(() => {
        expect(restoreMock).toHaveBeenCalledTimes(1);
      });
      expect(restoreMock).toHaveBeenCalledWith(sampleBackup.backupDir);
    });
  });

  // -------------------------------------------------------------------------
  // Review findings (APP-3 / APP-9 / APP-13 / APP-16 / APP-17 / APP-22)
  // -------------------------------------------------------------------------

  type Handler = (url: string, init?: RequestInit) => unknown;

  /** fetch stub: route by URL substring; `undefined` → `{}` with 200. */
  function stubRoutes(handler: Handler): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const r = handler(String(url), init);
      if (r instanceof Error) {
        return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve(r.message) });
      }
      if (r && typeof r === 'object' && 'status' in r && 'text' in r) return Promise.resolve(r);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(r ?? {}) });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  function callsTo(fetchMock: ReturnType<typeof vi.fn>, path: string, method?: string) {
    return fetchMock.mock.calls.filter(
      ([u, init]) =>
        String(u).endsWith(path) &&
        (method === undefined || (init as RequestInit | undefined)?.method === method),
    );
  }

  describe('a failed settings load (APP-16)', () => {
    it('shows a load error with retry and refuses to save defaults over the real settings', async () => {
      const setAutostart = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(window, 'syncvault', {
        value: {
          service: { getStatus: vi.fn().mockResolvedValue('running') },
          app: {
            getVersion: vi.fn().mockResolvedValue('9.9.9'),
            getAutostart: vi.fn().mockResolvedValue(true),
            setAutostart,
          },
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        },
        writable: true,
        configurable: true,
      });
      let fail = true;
      const fetchMock = stubRoutes((url) =>
        url.endsWith('/api/settings') && fail ? new Error('down') : {},
      );

      render(<SettingsPage />, { wrapper: Wrapper });
      expect(await screen.findByTestId('settings-load-error')).toBeInTheDocument();
      const save = screen.getByRole('button', { name: 'Speichern' });
      expect(save).toBeDisabled();
      fireEvent.click(save);
      expect(callsTo(fetchMock, '/api/settings', 'PUT')).toHaveLength(0);
      expect(setAutostart).not.toHaveBeenCalled();

      // Retry recovers.
      fail = false;
      fireEvent.click(within(screen.getByTestId('settings-load-error')).getByRole('button'));
      expect(await screen.findByRole('button', { name: 'Speichern' })).not.toBeDisabled();
      expect(screen.queryByTestId('settings-load-error')).toBeNull();
    });
  });

  // Review 2026-11-12 #49: the bar said "gespeichert" while the edited
  // retention was not, and leaving the page dropped it without a question.
  describe('history retention is saved by the save bar (#49)', () => {
    function puts(fetchMock: ReturnType<typeof vi.fn>): Array<Record<string, string>> {
      return callsTo(fetchMock, '/api/settings', 'PUT').map(
        ([, init]) => JSON.parse(bodyText((init as RequestInit).body)) as Record<string, string>,
      );
    }

    async function renderGeneral(stored: Record<string, string>) {
      const fetchMock = stubRoutes((url) =>
        url.endsWith('/api/settings') ? { data: stored } : {},
      );
      const unsaved = vi.fn();
      function Probe(): null {
        const { unsavedWork } = useUnsavedWork();
        unsaved(unsavedWork);
        return null;
      }
      render(
        <I18nextProvider i18n={i18n}>
          <FakeWebSocketProvider socket={socket}>
            <NavigationProvider>
              <Probe />
              <SettingsPage />
            </NavigationProvider>
          </FakeWebSocketProvider>
        </I18nextProvider>,
      );
      const input = await screen.findByTestId('history-retention-days');
      await waitFor(() => expect(input).toBeEnabled());
      return { fetchMock, input, unsaved };
    }

    it('shows the stored value, 0 included', async () => {
      const { input } = await renderGeneral({ historyRetentionDays: '0' });
      expect(input).toHaveValue(0);
    });

    it('writes an edited retention with the other general settings', async () => {
      const { fetchMock, input } = await renderGeneral({ historyRetentionDays: '90' });
      fireEvent.change(input, { target: { value: '365' } });
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      await waitFor(() => expect(puts(fetchMock)).toHaveLength(1));
      expect(puts(fetchMock)[0]).toMatchObject({ historyRetentionDays: '365' });
      expect(await screen.findByText('Einstellungen gespeichert.')).toBeInTheDocument();
    });

    it('counts an edited retention as unsaved work', async () => {
      const { input, unsaved } = await renderGeneral({ historyRetentionDays: '90' });
      expect(unsaved).toHaveBeenLastCalledWith(false);
      fireEvent.change(input, { target: { value: '365' } });
      await waitFor(() => expect(unsaved).toHaveBeenLastCalledWith(true));
    });

    it('refuses an invalid value without writing anything', async () => {
      const { fetchMock, input } = await renderGeneral({ historyRetentionDays: '90' });
      fireEvent.change(input, { target: { value: 'abc' } });
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(
        i18n.t('settings.history.invalid'),
      );
      expect(input).toHaveFocus();
      expect(puts(fetchMock)).toHaveLength(0);
      expect(screen.queryByText('Einstellungen gespeichert.')).toBeNull();
    });

    // Review of fix run 4: the bar shows on other tabs too, where the history
    // field is not mounted — the refusal was silent there.
    it('refused from another tab: goes back to the field and says why', async () => {
      const { fetchMock, input } = await renderGeneral({ historyRetentionDays: '90' });
      fireEvent.change(input, { target: { value: '' } });
      fireEvent.click(screen.getByRole('tab', { name: /Benachrichtigungen/i }));
      await waitFor(() => expect(screen.queryByTestId('history-retention-days')).toBeNull());
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      const field = await screen.findByTestId('history-retention-days');
      await waitFor(() => expect(field).toHaveFocus());
      expect(screen.getByRole('status')).toHaveTextContent(i18n.t('settings.history.invalid'));
      expect(puts(fetchMock)).toHaveLength(0);
    });
  });

  describe('e-mail notifications use the dedicated routes (APP-9)', () => {
    const stored = {
      data: {
        smtp_host: 'mail.example.com',
        smtp_port: 587,
        smtp_user: 'me@example.com',
        smtp_pass: '***',
        notification_email: 'me@example.com',
        smtp_secure: false,
        enabled: true,
      },
    };

    it('never echoes the stored password and saves without sending it again', async () => {
      const fetchMock = stubRoutes((url) => (url.endsWith('/api/settings/email') ? stored : {}));
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Benachrichtigungen/i }));

      const pass = await screen.findByLabelText(/SMTP-Passwort/i);
      expect(pass).toHaveValue('');
      expect(screen.getByTestId('smtp-password-stored')).toBeInTheDocument();
      expect(screen.getByLabelText(/SMTP-Host/i)).toHaveValue('mail.example.com');

      fireEvent.change(screen.getByLabelText(/Empfänger/i), {
        target: { value: 'other@example.com' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));

      await vi.waitFor(() =>
        expect(callsTo(fetchMock, '/api/settings/email', 'PUT')).toHaveLength(1),
      );
      const body = JSON.parse(
        bodyText((callsTo(fetchMock, '/api/settings/email', 'PUT')[0]![1] as RequestInit).body),
      ) as Record<string, unknown>;
      expect(body).toMatchObject({
        smtp_host: 'mail.example.com',
        smtp_port: 587,
        notification_email: 'other@example.com',
        enabled: true,
      });
      expect(body).not.toHaveProperty('smtp_pass');

      // The generic settings PUT carries no mail keys at all.
      const generic = callsTo(fetchMock, '/api/settings', 'PUT');
      for (const [, init] of generic) {
        expect(bodyText((init as RequestInit).body)).not.toMatch(/smtp|email/i);
      }
    });

    // A file-watcher job finishes every few minutes; mailing each success
    // floods the inbox. The mode is part of the dedicated e-mail config.
    it('shows the notification mode (default: problems only) and saves a change', async () => {
      const fetchMock = stubRoutes((url) => (url.endsWith('/api/settings/email') ? stored : {}));
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Benachrichtigungen/i }));

      const mode = await screen.findByLabelText(/Benachrichtigen bei/i);
      expect(mode).toHaveValue('failures');
      fireEvent.change(mode, { target: { value: 'all' } });
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));

      await vi.waitFor(() =>
        expect(callsTo(fetchMock, '/api/settings/email', 'PUT')).toHaveLength(1),
      );
      const put = callsTo(fetchMock, '/api/settings/email', 'PUT')[0]![1] as RequestInit;
      expect(JSON.parse(bodyText(put.body))).toMatchObject({ mode: 'all' });
    });

    it('loads a stored "all" mode', async () => {
      stubRoutes((url) =>
        url.endsWith('/api/settings/email') ? { data: { ...stored.data, mode: 'all' } } : {},
      );
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Benachrichtigungen/i }));
      expect(await screen.findByLabelText(/Benachrichtigen bei/i)).toHaveValue('all');
    });

    it('sends a newly typed password to the dedicated route only', async () => {
      const fetchMock = stubRoutes((url) => (url.endsWith('/api/settings/email') ? stored : {}));
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Benachrichtigungen/i }));
      fireEvent.change(await screen.findByLabelText(/SMTP-Passwort/i), {
        target: { value: 'n3w-secret' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));

      await vi.waitFor(() =>
        expect(callsTo(fetchMock, '/api/settings/email', 'PUT')).toHaveLength(1),
      );
      const put = callsTo(fetchMock, '/api/settings/email', 'PUT')[0]![1] as RequestInit;
      expect(JSON.parse(bodyText(put.body))).toMatchObject({ smtp_pass: 'n3w-secret' });
      for (const [u, init] of fetchMock.mock.calls) {
        if (String(u).endsWith('/api/settings/email')) continue;
        expect(bodyText((init as RequestInit | undefined)?.body)).not.toContain('n3w-secret');
      }
    });

    it('asks for the password again when the server rejects with SECRET_REQUIRED', async () => {
      stubRoutes((url, init) => {
        if (url.endsWith('/api/settings/email') && init?.method === 'PUT') {
          return {
            ok: false,
            status: 400,
            text: () => Promise.resolve(JSON.stringify({ code: 'SECRET_REQUIRED' })),
          };
        }
        return url.endsWith('/api/settings/email') ? stored : {};
      });
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Benachrichtigungen/i }));
      fireEvent.change(await screen.findByLabelText(/SMTP-Host/i), {
        target: { value: 'other.example.com' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      expect(await screen.findByText(/Passwort erneut/i)).toBeInTheDocument();
      // …and puts the cursor where the user has to type.
      await vi.waitFor(() => expect(screen.getByLabelText(/SMTP-Passwort/i)).toHaveFocus());
    });

    it('explains the test-mail rate limit (429) instead of a raw error', async () => {
      stubRoutes((url, init) => {
        if (url.endsWith('/api/settings/test-email') && init?.method === 'POST') {
          return { ok: false, status: 429, text: () => Promise.resolve('Too Many Requests') };
        }
        return url.endsWith('/api/settings/email') ? stored : {};
      });
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Benachrichtigungen/i }));
      fireEvent.click(await screen.findByRole('button', { name: /Test-E-Mail/i }));
      const result = await screen.findByTestId('email-test-result');
      expect(result).toHaveTextContent(/Minute/);
      expect(result).not.toHaveTextContent('Too Many Requests');
    });

    it('wires the test button and reports the result', async () => {
      const fetchMock = stubRoutes((url, init) => {
        if (url.endsWith('/api/settings/test-email') && init?.method === 'POST') {
          return { data: { success: false, error: 'Auth failed' } };
        }
        return url.endsWith('/api/settings/email') ? stored : {};
      });
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Benachrichtigungen/i }));
      fireEvent.click(await screen.findByRole('button', { name: /Test-E-Mail/i }));

      await vi.waitFor(() =>
        expect(callsTo(fetchMock, '/api/settings/test-email', 'POST')).toHaveLength(1),
      );
      const result = await screen.findByTestId('email-test-result');
      expect(result).toHaveTextContent('Auth failed');
    });

    // Review 2026-11-12 #72: a server that does not answer is named as such,
    // with the next step, instead of nodemailer's raw "Connection timeout".
    it('names an unreachable SMTP server and what to check', async () => {
      stubRoutes((url, init) => {
        if (url.endsWith('/api/settings/test-email') && init?.method === 'POST') {
          return {
            data: {
              success: false,
              error: 'Email error during sendTestEmail: Connection timeout',
              code: 'ETIMEDOUT',
            },
          };
        }
        return url.endsWith('/api/settings/email') ? stored : {};
      });
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Benachrichtigungen/i }));
      fireEvent.click(await screen.findByRole('button', { name: /Test-E-Mail/i }));
      const result = await screen.findByTestId('email-test-result');
      expect(result).toHaveTextContent(/nicht erreichbar/);
      expect(result).toHaveTextContent(/Port/);
      expect(result).not.toHaveTextContent('Connection timeout');
    });
  });

  describe('e-mail settings after a restore, From and relay (#72, #74, #75)', () => {
    function putBody(fetchMock: ReturnType<typeof vi.fn>): Record<string, unknown> {
      const put = callsTo(fetchMock, '/api/settings/email', 'PUT')[0]![1] as RequestInit;
      return JSON.parse(bodyText(put.body)) as Record<string, unknown>;
    }

    async function openNotifications(): Promise<void> {
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Benachrichtigungen/i }));
    }

    // #72: a restored backup has no SMTP password; the alerts are still on.
    it('shows restored alerts as on, with the fields, and says the password is missing', async () => {
      stubRoutes((url) =>
        url.endsWith('/api/settings/email')
          ? {
              data: {
                enabled: true,
                smtp_host: 'mail.x.de',
                smtp_port: 587,
                smtp_user: 'u@x.de',
                smtp_pass: '',
                smtp_from: 'u@x.de',
                smtp_from_stored: false,
                notification_email: 'a@x.de',
                smtp_auth: true,
                passwordMissing: true,
                complete: false,
              },
            }
          : {},
      );
      await openNotifications();
      expect(await screen.findByLabelText(/SMTP-Host/i)).toHaveValue('mail.x.de');
      expect(screen.getByRole('checkbox', { name: /E-Mail-Benachrichtigungen/i })).toBeChecked();
      expect(screen.getByTestId('smtp-password-missing')).toHaveTextContent(/Passwort fehlt/);
      expect(screen.queryByTestId('smtp-password-stored')).not.toBeInTheDocument();
    });

    const derived = {
      data: {
        enabled: true,
        smtp_host: 'mail.x.de',
        smtp_port: 587,
        smtp_user: 'a@x.de',
        smtp_pass: '***',
        smtp_from: 'a@x.de',
        smtp_from_stored: false,
        notification_email: 'it@x.de',
        smtp_auth: true,
        passwordMissing: false,
        complete: true,
      },
    };

    // #74: the From the service derives from the user is not sent back.
    it('does not send a derived From address back when the account changes', async () => {
      const fetchMock = stubRoutes((url) => (url.endsWith('/api/settings/email') ? derived : {}));
      await openNotifications();
      fireEvent.change(await screen.findByLabelText(/SMTP-Benutzer/i), {
        target: { value: 'b@x.de' },
      });
      fireEvent.change(screen.getByLabelText(/SMTP-Passwort/i), { target: { value: 'pw' } });
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      await vi.waitFor(() =>
        expect(callsTo(fetchMock, '/api/settings/email', 'PUT')).toHaveLength(1),
      );
      expect(putBody(fetchMock)).not.toHaveProperty('smtp_from');
    });

    it('a login that is not an address saves again after a reload', async () => {
      const fetchMock = stubRoutes((url) =>
        url.endsWith('/api/settings/email')
          ? { data: { ...derived.data, smtp_user: 'apikey', smtp_from: 'apikey' } }
          : {},
      );
      await openNotifications();
      fireEvent.change(await screen.findByLabelText(/Empfänger/i), {
        target: { value: 'other@x.de' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      await vi.waitFor(() =>
        expect(callsTo(fetchMock, '/api/settings/email', 'PUT')).toHaveLength(1),
      );
      expect(putBody(fetchMock)).not.toHaveProperty('smtp_from');
    });

    it('keeps a really stored From address', async () => {
      const fetchMock = stubRoutes((url) =>
        url.endsWith('/api/settings/email')
          ? {
              data: { ...derived.data, smtp_from: 'Backup <b@x.de>', smtp_from_stored: true },
            }
          : {},
      );
      await openNotifications();
      expect(await screen.findByLabelText(/Absenderadresse/i)).toHaveValue('Backup <b@x.de>');
      fireEvent.change(screen.getByLabelText(/Empfänger/i), { target: { value: 'o@x.de' } });
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      await vi.waitFor(() =>
        expect(callsTo(fetchMock, '/api/settings/email', 'PUT')).toHaveLength(1),
      );
      expect(putBody(fetchMock)).toMatchObject({ smtp_from: 'Backup <b@x.de>' });
    });

    // #75: an internal relay takes mail without login.
    it('saves a relay without user and password', async () => {
      const fetchMock = stubRoutes(() => ({}));
      await openNotifications();
      fireEvent.click(screen.getByRole('checkbox', { name: /E-Mail-Benachrichtigungen/i }));
      fireEvent.click(await screen.findByRole('checkbox', { name: /verlangt Anmeldung/i }));
      expect(screen.queryByLabelText(/SMTP-Passwort/i)).not.toBeInTheDocument();
      fireEvent.change(screen.getByLabelText(/SMTP-Host/i), { target: { value: 'relay.local' } });
      fireEvent.change(screen.getByLabelText(/SMTP-Port/i), { target: { value: '25' } });
      fireEvent.change(screen.getByLabelText(/Absenderadresse/i), {
        target: { value: 'backup@x.de' },
      });
      fireEvent.change(screen.getByLabelText(/Empfänger/i), { target: { value: 'it@x.de' } });
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      await vi.waitFor(() =>
        expect(callsTo(fetchMock, '/api/settings/email', 'PUT')).toHaveLength(1),
      );
      const body = putBody(fetchMock);
      expect(body).toMatchObject({
        smtp_auth: false,
        smtp_host: 'relay.local',
        smtp_port: 25,
        smtp_from: 'backup@x.de',
      });
      expect(body).not.toHaveProperty('smtp_user');
      expect(body).not.toHaveProperty('smtp_pass');
    });

    // Review 2026-11-12 #50: switching off demanded the hidden password.
    it.each([
      [
        'a login config without the password',
        {
          enabled: true,
          smtp_host: 'mail.x.de',
          smtp_port: 587,
          smtp_user: 'u@x.de',
          smtp_pass: '',
          notification_email: 'a@x.de',
          smtp_auth: true,
          passwordMissing: true,
        },
      ],
      [
        'a relay without a From address',
        {
          enabled: true,
          smtp_host: 'relay.local',
          smtp_port: 25,
          notification_email: 'a@x.de',
          smtp_auth: false,
          smtp_from_stored: false,
        },
      ],
    ])('switches off %s without asking for the hidden fields', async (_l, stored) => {
      const fetchMock = stubRoutes((url) =>
        url.endsWith('/api/settings/email') ? { data: stored } : {},
      );
      const unsaved = vi.fn();
      function Probe(): null {
        unsaved(useUnsavedWork().unsavedWork);
        return null;
      }
      render(
        <I18nextProvider i18n={i18n}>
          <FakeWebSocketProvider socket={socket}>
            <NavigationProvider>
              <Probe />
              <SettingsPage />
            </NavigationProvider>
          </FakeWebSocketProvider>
        </I18nextProvider>,
      );
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Benachrichtigungen/i }));
      const box = await screen.findByRole('checkbox', { name: /E-Mail-Benachrichtigungen/i });
      await waitFor(() => expect(box).toBeChecked());
      fireEvent.click(box);
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      await vi.waitFor(() =>
        expect(callsTo(fetchMock, '/api/settings/email/enabled', 'PUT')).toHaveLength(1),
      );
      const put = callsTo(fetchMock, '/api/settings/email/enabled', 'PUT')[0]![1] as RequestInit;
      expect(JSON.parse(bodyText(put.body))).toEqual({ enabled: false });
      expect(callsTo(fetchMock, '/api/settings/email', 'PUT')).toHaveLength(0);
      expect(await screen.findByText('Einstellungen gespeichert.')).toBeInTheDocument();
      expect(screen.queryByText(/bitte Server, Port/)).toBeNull();
      await waitFor(() => expect(unsaved).toHaveBeenLastCalledWith(false));
    });

    // Review of fix run 4: the switch-off route stores only the switch. Fields
    // the user edited in an incomplete config were dropped while the bar said
    // "gespeichert".
    it('switching off an incomplete config with edited fields says they were not stored', async () => {
      const fetchMock = stubRoutes((url) =>
        url.endsWith('/api/settings/email')
          ? {
              data: {
                enabled: true,
                smtp_host: 'mail.x.de',
                smtp_port: 587,
                smtp_user: 'u@x.de',
                smtp_pass: '',
                notification_email: 'a@x.de',
                smtp_auth: true,
                passwordMissing: true,
              },
            }
          : {},
      );
      await openNotifications();
      const box = await screen.findByRole('checkbox', { name: /E-Mail-Benachrichtigungen/i });
      await waitFor(() => expect(box).toBeChecked());
      fireEvent.change(screen.getByLabelText(/SMTP-Host/i), { target: { value: 'smtp.neu.de' } });
      fireEvent.click(box);
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      await vi.waitFor(() =>
        expect(callsTo(fetchMock, '/api/settings/email/enabled', 'PUT')).toHaveLength(1),
      );
      expect(
        await screen.findByText(i18n.t('settings.emailOffFieldsNotSaved'), {
          selector: '[role="status"]',
        }),
      ).toBeInTheDocument();
      expect(screen.queryByText('Einstellungen gespeichert.')).toBeNull();
      expect(callsTo(fetchMock, '/api/settings/email', 'PUT')).toHaveLength(0);
    });

    it('a relay without a From address is incomplete', async () => {
      const fetchMock = stubRoutes(() => ({}));
      await openNotifications();
      fireEvent.click(screen.getByRole('checkbox', { name: /E-Mail-Benachrichtigungen/i }));
      fireEvent.click(await screen.findByRole('checkbox', { name: /verlangt Anmeldung/i }));
      fireEvent.change(screen.getByLabelText(/SMTP-Host/i), { target: { value: 'relay.local' } });
      fireEvent.change(screen.getByLabelText(/Empfänger/i), { target: { value: 'it@x.de' } });
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      expect(
        await screen.findByText(/Absenderadresse/, { selector: '[role="status"]' }),
      ).toBeInTheDocument();
      expect(callsTo(fetchMock, '/api/settings/email', 'PUT')).toHaveLength(0);
    });
  });

  describe('AI provider key (SECRET_REQUIRED)', () => {
    it('asks to re-enter the key when the endpoint changed without one, and focuses the field', async () => {
      stubRoutes((url, init) => {
        if (url.includes('/api/ai/settings') && init?.method === 'PATCH') {
          return {
            ok: false,
            status: 400,
            text: () => Promise.resolve(JSON.stringify({ code: 'SECRET_REQUIRED' })),
          };
        }
        if (url.includes('/api/ai/ollama/status')) {
          return {
            backend: 'custom',
            running: false,
            models: [],
            customUrl: 'https://a.example',
            customKeySet: true,
          };
        }
        return {};
      });
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /KI/i }));
      const aiSave = (await screen.findAllByRole('button', { name: 'Speichern' })).find(
        (b) => b.closest('.sv-form-actions') !== null,
      )!;
      fireEvent.click(aiSave);
      expect(await screen.findByTestId('ai-save-error')).toHaveTextContent(/erneut/i);
      await vi.waitFor(() => expect(document.getElementById('custom-key')).toHaveFocus());
    });
  });

  // Review 2026-11-12 #76: the sticky bar saves only general, service and
  // notifications — on the tabs that save on their own it reported "saved"
  // for changes it never made, and the AI card's own button said nothing.
  describe('save bar only where it saves (#76)', () => {
    const customStatus = (url: string): unknown =>
      url.includes('/api/ai/ollama/status')
        ? { backend: 'custom', running: false, models: [], customUrl: '', customKeySet: false }
        : {};

    it('is absent on the AI, folder and pipeline tabs, present on General', async () => {
      stubRoutes((url) => customStatus(url));
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      expect(document.querySelector('.sv-save-bar')).not.toBeNull();
      for (const tab of [/KI/i, /Ordner & Zugriff/i, /Pipeline/i]) {
        fireEvent.click(screen.getByRole('tab', { name: tab }));
        expect(document.querySelector('.sv-save-bar')).toBeNull();
      }
      fireEvent.click(screen.getByRole('tab', { name: /KI/i }));
      expect(screen.getAllByRole('button', { name: 'Speichern' })).toHaveLength(1);
    });

    it('the AI card says when its settings were saved', async () => {
      const fetchMock = stubRoutes((url) => customStatus(url));
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /KI/i }));
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      expect(await screen.findByTestId('ai-save-ok')).toHaveTextContent(
        'Einstellungen gespeichert.',
      );
      expect(callsTo(fetchMock, '/api/ai/settings', 'PATCH')).toHaveLength(1);
      fireEvent.change(screen.getByLabelText(/Modell/i), { target: { value: 'm2' } });
      expect(screen.queryByTestId('ai-save-ok')).not.toBeInTheDocument();
    });
  });

  // Review 2026-11-12 #200: the custom endpoint accepts only public https
  // addresses; the field suggested a localhost URL and a refusal said only
  // "Verbindung fehlgeschlagen".
  describe('custom AI endpoint says what it accepts (#200)', () => {
    const refusal = (code: string) => ({
      ok: false,
      status: 400,
      text: () => Promise.resolve(JSON.stringify({ error: 'x', code })),
    });

    it('suggests a public https address and names the rule', async () => {
      stubRoutes((url) =>
        url.includes('/api/ai/ollama/status')
          ? { backend: 'custom', running: false, models: [], customUrl: '' }
          : {},
      );
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /KI/i }));
      const input = document.getElementById('custom-url') as HTMLInputElement;
      const suggested = new URL(input.placeholder);
      expect(suggested.protocol).toBe('https:');
      expect(suggested.hostname).not.toMatch(/localhost|^127\.|^10\.|^192\.168\./);
      expect(screen.getByText(/Nur https-Adressen/)).toBeInTheDocument();
    });

    it('a refused test and a refused save name the reason', async () => {
      stubRoutes((url, init) => {
        if (url.includes('/api/ai/ollama/status')) {
          return { backend: 'custom', running: false, models: [], customUrl: '' };
        }
        if (url.includes('/api/ai/provider/test')) return refusal('INSECURE_PROTOCOL');
        if (url.includes('/api/ai/settings') && init?.method === 'PATCH') {
          return refusal('PRIVATE_ADDRESS_BLOCKED');
        }
        return {};
      });
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /KI/i }));
      fireEvent.change(document.getElementById('custom-url')!, {
        target: { value: 'http://localhost:8080/v1' },
      });
      fireEvent.click(screen.getByRole('button', { name: /Verbindung testen/i }));
      expect(await screen.findByText(/beginnt nicht mit https/i)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      expect(await screen.findByTestId('ai-save-error')).toHaveTextContent(/eigene Netz/i);
    });
  });

  // Review 2026-11-12 #176: a stored key could not be tested — the named
  // providers' button stayed disabled, and the custom test sent no key.
  describe('a stored AI key can be tested (#176)', () => {
    it.each([
      ['openai', { openaiKeySet: true }],
      ['anthropic', { anthropicKeySet: true }],
      ['custom', { customKeySet: true, customUrl: 'https://llm.example.com/v1' }],
    ] as const)(
      '%s: the test runs with an empty key field and sends no key',
      async (backend, extra) => {
        const fetchMock = stubRoutes((url) => {
          if (url.includes('/api/ai/ollama/status')) {
            return { backend, running: false, models: [], ...extra };
          }
          if (url.includes('/api/ai/provider/test')) return { data: { valid: true } };
          return {};
        });
        render(<SettingsPage />, { wrapper: Wrapper });
        await screen.findByText('Einstellungen');
        fireEvent.click(screen.getByRole('tab', { name: /KI/i }));
        const button = await screen.findByRole('button', { name: /Verbindung testen/i });
        await vi.waitFor(() => expect(button).toBeEnabled());
        fireEvent.click(button);
        await vi.waitFor(() => expect(callsTo(fetchMock, '/api/ai/provider/test')).toHaveLength(1));
        const init = callsTo(fetchMock, '/api/ai/provider/test')[0]?.[1] as RequestInit;
        const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<
          string,
          unknown
        >;
        expect(body['provider']).toBe(backend);
        expect(body['apiKey']).toBeUndefined();
      },
    );

    it('openai: without a stored or typed key the test stays disabled', async () => {
      stubRoutes((url) =>
        url.includes('/api/ai/ollama/status')
          ? { backend: 'openai', running: false, models: [], openaiKeySet: false }
          : {},
      );
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /KI/i }));
      expect(await screen.findByRole('button', { name: /Verbindung testen/i })).toBeDisabled();
    });
  });

  // Review 2026-11-12 #184: typed settings were dropped without a question
  // when the user left the page or the window reloaded after pairing.
  describe('unsaved settings are registered (#184)', () => {
    function Probe(): React.JSX.Element {
      const { unsavedWork } = useUnsavedWork();
      const { navigate, currentPage } = useNavigation();
      return (
        <>
          <span data-testid="probe">{String(unsavedWork)}</span>
          <span data-testid="probe-page">{currentPage}</span>
          <button type="button" onClick={() => navigate('jobs')}>
            probe-leave
          </button>
        </>
      );
    }

    async function renderInline(): Promise<void> {
      // Inline provider tree (no wrapper): the probe shares the page's context.
      render(
        <I18nextProvider i18n={i18n}>
          <FakeWebSocketProvider socket={socket}>
            <NavigationProvider initialPage="settings">
              <SettingsPage />
              <Probe />
            </NavigationProvider>
          </FakeWebSocketProvider>
        </I18nextProvider>,
      );
      await screen.findByText('Einstellungen');
      await act(async () => {});
    }

    const storedEmail = {
      data: {
        smtp_host: 'mail.example.com',
        smtp_port: 587,
        smtp_user: 'me@example.com',
        smtp_pass: '***',
        notification_email: 'me@example.com',
        enabled: true,
        smtp_auth: true,
      },
    };

    it('registers an edited SMTP field, and a refused leave keeps the input', async () => {
      stubRoutes((url) => (url.endsWith('/api/settings/email') ? storedEmail : {}));
      await renderInline();
      expect(screen.getByTestId('probe')).toHaveTextContent('false');
      fireEvent.click(screen.getByRole('tab', { name: /Benachrichtigungen/i }));
      fireEvent.change(await screen.findByLabelText(/SMTP-Host/i), {
        target: { value: 'other.example.com' },
      });
      expect(screen.getByTestId('probe')).toHaveTextContent('true');

      // Review 2026-11-12 #35: SyncVault's own dialog, not window.confirm.
      const confirm = vi.spyOn(window, 'confirm');
      fireEvent.click(screen.getByRole('button', { name: 'probe-leave' }));
      const dialog = await screen.findByRole('alertdialog');
      fireEvent.click(within(dialog).getByRole('button', { name: i18n.t('common.cancel') }));
      expect(confirm).not.toHaveBeenCalled();
      expect(screen.getByTestId('probe-page')).toHaveTextContent('settings');
      expect(screen.getByLabelText(/SMTP-Host/i)).toHaveValue('other.example.com');
    });

    it('registers a changed language until it is saved', async () => {
      stubRoutes(() => ({}));
      await renderInline();
      fireEvent.change(screen.getByLabelText(/Sprache/i), { target: { value: 'en' } });
      expect(screen.getByTestId('probe')).toHaveTextContent('true');
      fireEvent.change(screen.getByLabelText(/Sprache|Language/i), { target: { value: 'de' } });
      expect(screen.getByTestId('probe')).toHaveTextContent('false');
    });

    it('registers a typed AI key until the AI card saved it', async () => {
      stubRoutes((url) =>
        url.includes('/api/ai/ollama/status')
          ? { backend: 'anthropic', running: false, models: [] }
          : {},
      );
      await renderInline();
      fireEvent.click(screen.getByRole('tab', { name: /KI/i }));
      fireEvent.change(document.getElementById('anthropic-key')!, {
        target: { value: 'sk-ant-x' },
      });
      expect(screen.getByTestId('probe')).toHaveTextContent('true');
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      await screen.findByTestId('ai-save-ok');
      await waitFor(() => expect(screen.getByTestId('probe')).toHaveTextContent('false'));
    });
  });

  describe('theme (APP-17)', () => {
    afterEach(() => {
      document.documentElement.removeAttribute('data-theme');
    });

    it('applies the saved theme to the document', async () => {
      stubRoutes(() => ({}));
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByLabelText('Hell'));
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      await vi.waitFor(() =>
        expect(document.documentElement.getAttribute('data-theme')).toBe('light'),
      );
    });
    // Review 2026-11-12 #25: opening Settings repaired a language the start
    // had missed, but not the theme — that needed "Save".
    it('applies the stored theme when the settings are loaded', async () => {
      stubRoutes((url) => (url.endsWith('/api/settings') ? { data: { theme: 'light' } } : {}));
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      await vi.waitFor(() =>
        expect(document.documentElement.getAttribute('data-theme')).toBe('light'),
      );
    });

    it('remembers a saved language and theme for the next start', async () => {
      localStorage.clear();
      stubRoutes(() => ({}));
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByLabelText('Hell'));
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      await vi.waitFor(() => expect(localStorage.getItem('syncvault.ui.theme')).toBe('light'));
      expect(localStorage.getItem('syncvault.ui.language')).toBe('de');
    });
  });

  // Review 2026-11-12 #54 (owner decision): in service mode language and
  // theme are per user; the mail language is one service-wide setting.
  describe('language and theme per user in service mode (#54)', () => {
    let setUiLanguage: ReturnType<typeof vi.fn>;
    function stubBridge(link: string): void {
      setUiLanguage = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(window, 'syncvault', {
        value: {
          service: {
            getStatus: vi.fn().mockResolvedValue('running'),
            getLink: vi.fn().mockResolvedValue(link),
          },
          app: { getVersion: vi.fn().mockResolvedValue('9.9.9'), setUiLanguage },
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        },
        writable: true,
        configurable: true,
      });
    }

    function puts(fetchMock: ReturnType<typeof vi.fn>): Array<Record<string, string>> {
      return callsTo(fetchMock, '/api/settings', 'PUT').map(
        ([, init]) => JSON.parse(bodyText((init as RequestInit).body)) as Record<string, string>,
      );
    }

    afterEach(async () => {
      localStorage.removeItem('syncvault.ui.theme');
      localStorage.removeItem('syncvault.ui.language');
      await i18n.changeLanguage('de');
    });

    it("does not take another user's language or theme from the service", async () => {
      stubBridge('paired');
      localStorage.setItem('syncvault.ui.theme', 'light');
      stubRoutes((url) =>
        url.endsWith('/api/settings') ? { data: { language: 'it', theme: 'dark' } } : {},
      );
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      await waitFor(() => expect(screen.getByRole('button', { name: 'Speichern' })).toBeEnabled());
      expect(i18n.language).toBe('de');
      expect(screen.getByLabelText<HTMLSelectElement>(/^Sprache$/).value).toBe('de');
      expect(screen.getByLabelText('Hell')).toBeChecked();
      expect(localStorage.getItem('syncvault.ui.theme')).toBe('light');
    });

    it('saves language and theme for this user only, and tells main', async () => {
      stubBridge('paired');
      const fetchMock = stubRoutes(() => ({}));
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.change(screen.getByLabelText(/^Sprache$/), { target: { value: 'en' } });
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      await waitFor(() => expect(puts(fetchMock)).toHaveLength(1));
      expect(puts(fetchMock)[0]).not.toHaveProperty('language');
      expect(puts(fetchMock)[0]).not.toHaveProperty('theme');
      await waitFor(() => expect(setUiLanguage).toHaveBeenCalledWith('en'));
      expect(localStorage.getItem('syncvault.ui.language')).toBe('en');
    });

    it('in embedded mode still stores language and theme in the service', async () => {
      stubBridge('embedded');
      const fetchMock = stubRoutes(() => ({}));
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.change(screen.getByLabelText(/^Sprache$/), { target: { value: 'en' } });
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      await waitFor(() => expect(puts(fetchMock)).toHaveLength(1));
      expect(puts(fetchMock)[0]).toMatchObject({ language: 'en' });
      await waitFor(() => expect(setUiLanguage).toHaveBeenCalledWith('en'));
    });

    // Review of fix run 4: with no mail language stored the mails follow the
    // UI language. After changing it in embedded mode, the select still
    // showed the old one although the mails already went out in the new one.
    it('in embedded mode the shown mail language follows a changed UI language', async () => {
      stubBridge('embedded');
      const fetchMock = stubRoutes((url) =>
        url.endsWith('/api/settings') ? { data: { language: 'de' } } : {},
      );
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      await waitFor(() => expect(screen.getByRole('button', { name: 'Speichern' })).toBeEnabled());
      fireEvent.change(screen.getByLabelText(/^Sprache$/), { target: { value: 'en' } });
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      await waitFor(() => expect(puts(fetchMock)).toHaveLength(1));
      fireEvent.click(screen.getByRole('tab', { name: /Notifications|Benachrichtigungen/i }));
      const select = await screen.findByLabelText<HTMLSelectElement>(
        /Language of the e-mails|Sprache der E-Mails/,
      );
      await waitFor(() => expect(select.value).toBe('en'));
      expect(callsTo(fetchMock, '/api/settings/email/language', 'PUT')).toHaveLength(0);
    });

    // The mail language that follows the UI language is part of the saved
    // state: the baseline used to keep the OLD one, so right after a
    // successful save the page counted as unsaved and every navigation asked
    // "Ungespeicherte Eingaben" (13-deep-review: Ctrl+1 stayed on Settings).
    it('a saved UI language change leaves nothing unsaved in embedded mode', async () => {
      stubBridge('embedded');
      const fetchMock = stubRoutes((url) =>
        url.endsWith('/api/settings') ? { data: { language: 'de' } } : {},
      );
      const unsaved = vi.fn();
      function Probe(): null {
        unsaved(useUnsavedWork().unsavedWork);
        return null;
      }
      render(
        <I18nextProvider i18n={i18n}>
          <FakeWebSocketProvider socket={socket}>
            <NavigationProvider>
              <Probe />
              <SettingsPage />
            </NavigationProvider>
          </FakeWebSocketProvider>
        </I18nextProvider>,
      );
      await screen.findByText('Einstellungen');
      await waitFor(() => expect(screen.getByRole('button', { name: 'Speichern' })).toBeEnabled());
      fireEvent.change(screen.getByLabelText(/^Sprache$/), { target: { value: 'en' } });
      await waitFor(() => expect(unsaved).toHaveBeenLastCalledWith(true));
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      await waitFor(() => expect(puts(fetchMock)).toHaveLength(1));
      await screen.findByText(/Settings saved|Einstellungen gespeichert/);
      await waitFor(() => expect(unsaved).toHaveBeenLastCalledWith(false));
    });

    it('stores the language of the mails as its own setting', async () => {
      stubBridge('paired');
      const fetchMock = stubRoutes((url) =>
        url.endsWith('/api/settings') ? { data: { language: 'it' } } : {},
      );
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Benachrichtigungen/i }));
      const select = await screen.findByLabelText<HTMLSelectElement>(/Sprache der E-Mails/);
      // Until one is chosen, the mails follow the stored language.
      await waitFor(() => expect(select.value).toBe('it'));
      fireEvent.change(select, { target: { value: 'fr' } });
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      // A mail setting: its own mail route, never the generic PUT (APP-9).
      await waitFor(() =>
        expect(callsTo(fetchMock, '/api/settings/email/language', 'PUT')).toHaveLength(1),
      );
      const put = callsTo(fetchMock, '/api/settings/email/language', 'PUT')[0]![1] as RequestInit;
      expect(JSON.parse(bodyText(put.body))).toEqual({ language: 'fr' });
      expect(puts(fetchMock)[0]).not.toHaveProperty('email_language');
    });
  });

  describe('restart with running jobs (APP-3)', () => {
    function withRestart(): ReturnType<typeof vi.fn> {
      const restart = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(window, 'syncvault', {
        value: {
          service: { getStatus: vi.fn().mockResolvedValue('running'), restart },
          app: { getVersion: vi.fn().mockResolvedValue('9.9.9') },
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        },
        writable: true,
        configurable: true,
      });
      return restart;
    }

    // Review 2026-11-12 #152: with a downloaded update the restart installs
    // it — the button and its hint say so.
    it.each([
      [{ kind: 'ready', version: '9.9.10' }, /Update installieren und neu starten/, /9\.9\.10/],
      [{ kind: 'idle' }, /Dienst neustarten/, /hängenden/],
    ])('names the restart after the update state %o', async (state, name, hint) => {
      withRestart();
      const sv = (window as unknown as { syncvault: Record<string, unknown> }).syncvault;
      sv['update'] = {
        getStatus: vi.fn().mockResolvedValue(state),
        onDownloaded: vi.fn().mockReturnValue(() => undefined),
      };
      stubRoutes(() => ({}));
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Dienst/i }));
      const button = await screen.findByRole('button', { name });
      expect(document.getElementById('settings-restart-hint')).toHaveTextContent(hint);
      expect(button).toHaveAttribute('aria-describedby', 'settings-restart-hint');
    });

    it('restarts immediately when nothing runs', async () => {
      const restart = withRestart();
      stubRoutes(() => ({}));
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Dienst/i }));
      fireEvent.click(screen.getByRole('button', { name: /Dienst neustarten/i }));
      expect(restart).toHaveBeenCalledTimes(1);
    });

    it('asks first while a sync is running', async () => {
      socket = createFakeWebSocket({
        jobProgress: new Map([
          [
            'r1',
            {
              runId: 'r1',
              currentFile: '',
              filesTotal: 1,
              filesCopied: 0,
              bytesTotal: 1,
              bytesCopied: 0,
              bytesPerSecond: 0,
            },
          ],
        ]),
      });
      const restart = withRestart();
      stubRoutes(() => ({}));
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Dienst/i }));
      fireEvent.click(screen.getByRole('button', { name: /Dienst neustarten/i }));
      expect(restart).not.toHaveBeenCalled();
      const dialog = await screen.findByRole('alertdialog');
      fireEvent.click(within(dialog).getByRole('button', { name: /neustarten/i }));
      expect(restart).toHaveBeenCalledTimes(1);
    });
  });

  describe('config restore while jobs run (APP-22)', () => {
    it('shows the main process "jobs running" refusal instead of a generic error', async () => {
      const restore = vi
        .fn()
        .mockResolvedValue({ success: false, code: 'jobs-running', error: 'Läuft noch: 1 Job' });
      Object.defineProperty(window, 'syncvault', {
        value: {
          service: { getStatus: vi.fn().mockResolvedValue('running') },
          app: { getVersion: vi.fn().mockResolvedValue('9.9.9') },
          backup: { restore },
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        },
        writable: true,
        configurable: true,
      });
      stubRoutes((url) =>
        url.endsWith('/api/backup')
          ? [
              {
                backupDir: '/x/b1',
                createdAt: '2026-06-16T10:00:00.000Z',
                sizeBytes: 1,
                manifest: null,
              },
            ]
          : {},
      );
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Sicherung/i }));
      fireEvent.click((await screen.findAllByTestId('backup-restore-btn'))[0]!);
      const dialog = await screen.findByRole('alertdialog');
      fireEvent.click(within(dialog).getByRole('button', { name: /Wiederherstellen/i }));
      expect(await screen.findByTestId('backup-msg')).toHaveTextContent('Läuft noch: 1 Job');
    });

    // Review 2026-11-12 #73: a rejected invoke left the section locked on
    // "Wird wiederhergestellt…"; a restore the service could not start on
    // was reported as restored.
    async function restoreWith(restore: ReturnType<typeof vi.fn>): Promise<void> {
      Object.defineProperty(window, 'syncvault', {
        value: {
          service: { getStatus: vi.fn().mockResolvedValue('running') },
          app: { getVersion: vi.fn().mockResolvedValue('9.9.9') },
          backup: { restore },
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        },
        writable: true,
        configurable: true,
      });
      stubRoutes((url) =>
        url.endsWith('/api/backup')
          ? [
              {
                backupDir: '/x/b1',
                createdAt: '2026-06-16T10:00:00.000Z',
                sizeBytes: 1,
                manifest: null,
              },
            ]
          : {},
      );
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Sicherung/i }));
      fireEvent.click((await screen.findAllByTestId('backup-restore-btn'))[0]!);
      const dialog = await screen.findByRole('alertdialog');
      fireEvent.click(within(dialog).getByRole('button', { name: /Wiederherstellen/i }));
    }

    it('unlocks the backup section when the restore call itself fails', async () => {
      await restoreWith(vi.fn().mockRejectedValue(new Error('ipc gone')));
      await waitFor(() =>
        expect(screen.getByTestId('backup-msg')).not.toHaveTextContent(/Wird wiederhergestellt/),
      );
      expect(screen.getByTestId('backup-msg')).not.toHaveTextContent('ipc gone');
      expect(screen.getAllByTestId('backup-restore-btn')[0]).toBeEnabled();
      expect(screen.getByTestId('backup-create-btn')).toBeEnabled();
    });

    it('says the previous settings are back when the service could not start on the backup', async () => {
      await restoreWith(
        vi.fn().mockResolvedValue({
          success: false,
          code: 'restore-start-failed',
          error: 'Die bisherigen Einstellungen sind wieder in Kraft.',
        }),
      );
      expect(await screen.findByTestId('backup-msg')).toHaveTextContent(
        'Die bisherigen Einstellungen sind wieder in Kraft.',
      );
      expect(screen.getAllByTestId('backup-restore-btn')[0]).toBeEnabled();
    });

    // Review 2026-11-12 #48: the refusals of #97 read as the generic failure.
    it.each(['restore-schema-too-new', 'restore-not-syncvault', 'restore-manifest-mismatch'])(
      'shows the localized text of a %s refusal',
      async (code) => {
        await restoreWith(
          vi.fn().mockResolvedValue({ success: false, code, error: 'Neuere Version nötig' }),
        );
        expect(await screen.findByTestId('backup-msg')).toHaveTextContent('Neuere Version nötig');
      },
    );

    it('keeps a code-less raw error (may hold a path) behind the generic text', async () => {
      await restoreWith(
        vi.fn().mockResolvedValue({ success: false, error: 'EACCES C:\\Users\\x\\syncvault.db' }),
      );
      const msg = await screen.findByTestId('backup-msg');
      await waitFor(() => expect(msg).not.toHaveTextContent(/Wird wiederhergestellt/));
      expect(msg).not.toHaveTextContent('EACCES');
    });

    // Follow-up of #96: archives made after the snapshot are untracked.
    // The notice stays on screen until the user reloads — no 1.5 s flash.
    it('shows the tracking notice and waits for the user before reloading', async () => {
      await restoreWith(
        vi.fn().mockResolvedValue({
          success: true,
          trackingLost: true,
          notice: 'Archive nach dieser Sicherung werden nicht mehr verwaltet.',
        }),
      );
      expect(await screen.findByTestId('backup-msg')).toHaveTextContent(
        'Archive nach dieser Sicherung werden nicht mehr verwaltet.',
      );
      expect(screen.getByTestId('backup-reload-btn')).toBeInTheDocument();
    });

    it('disables restore while a sync is running', async () => {
      socket = createFakeWebSocket({
        jobProgress: new Map([
          [
            'r1',
            {
              runId: 'r1',
              currentFile: '',
              filesTotal: 1,
              filesCopied: 0,
              bytesTotal: 1,
              bytesCopied: 0,
              bytesPerSecond: 0,
            },
          ],
        ]),
      });
      stubRoutes((url) =>
        url.endsWith('/api/backup')
          ? [
              {
                backupDir: '/x/b1',
                createdAt: '2026-06-16T10:00:00.000Z',
                sizeBytes: 1,
                manifest: null,
              },
            ]
          : {},
      );
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Sicherung/i }));
      const btn = (await screen.findAllByTestId('backup-restore-btn'))[0]!;
      expect(btn).toBeDisabled();
    });
  });

  // F3: in service mode the app's own database is not the one in use.
  describe('config restore in Windows Service mode (F3)', () => {
    const oneBackup = (url: string): unknown =>
      url.endsWith('/api/backup')
        ? [
            {
              backupDir: '/x/b1',
              createdAt: '2026-06-16T10:00:00.000Z',
              sizeBytes: 1,
              manifest: null,
            },
          ]
        : {};

    it('disables restore and explains why while linked to the service', async () => {
      const restore = vi.fn();
      Object.defineProperty(window, 'syncvault', {
        value: {
          service: {
            getStatus: vi.fn().mockResolvedValue('running'),
            getLink: vi.fn().mockResolvedValue('paired'),
          },
          app: { getVersion: vi.fn().mockResolvedValue('9.9.9') },
          backup: { restore },
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        },
        writable: true,
        configurable: true,
      });
      stubRoutes(oneBackup);
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Sicherung/i }));
      const btn = (await screen.findAllByTestId('backup-restore-btn'))[0]!;
      await waitFor(() => expect(btn).toBeDisabled());
      const note = screen.getByTestId('backup-restore-service-mode');
      expect(note).toHaveTextContent(/Windows-Dienst/);
      expect(btn).toHaveAttribute('aria-describedby', 'backup-restore-service-mode');
      expect(restore).not.toHaveBeenCalled();
    });

    it('shows the main process "service-mode" refusal if it still happens', async () => {
      const restore = vi.fn().mockResolvedValue({
        success: false,
        code: 'service-mode',
        error: 'Läuft als Dienst',
      });
      Object.defineProperty(window, 'syncvault', {
        value: {
          service: { getStatus: vi.fn().mockResolvedValue('running') },
          app: { getVersion: vi.fn().mockResolvedValue('9.9.9') },
          backup: { restore },
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        },
        writable: true,
        configurable: true,
      });
      stubRoutes(oneBackup);
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Sicherung/i }));
      fireEvent.click((await screen.findAllByTestId('backup-restore-btn'))[0]!);
      const dialog = await screen.findByRole('alertdialog');
      fireEvent.click(within(dialog).getByRole('button', { name: /Wiederherstellen/i }));
      expect(await screen.findByTestId('backup-msg')).toHaveTextContent('Läuft als Dienst');
    });
  });

  // F6: relaunching the app in service mode stops no sync — no false warning.
  describe('restart in Windows Service mode (F6)', () => {
    it('restarts without the "syncs will end" confirmation', async () => {
      socket = createFakeWebSocket({
        jobProgress: new Map([
          [
            'r1',
            {
              runId: 'r1',
              currentFile: '',
              filesTotal: 1,
              filesCopied: 0,
              bytesTotal: 1,
              bytesCopied: 0,
              bytesPerSecond: 0,
            },
          ],
        ]),
      });
      const restart = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(window, 'syncvault', {
        value: {
          service: {
            getStatus: vi.fn().mockResolvedValue('running'),
            getLink: vi.fn().mockResolvedValue('paired'),
            restart,
          },
          app: { getVersion: vi.fn().mockResolvedValue('9.9.9') },
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        },
        writable: true,
        configurable: true,
      });
      stubRoutes(() => ({}));
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Dienst/i }));
      await waitFor(() => expect(window.syncvault.service.getLink).toHaveBeenCalled());
      // Let the link answer land before clicking.
      await act(async () => {});
      fireEvent.click(screen.getByRole('button', { name: 'App neu starten' }));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(restart).toHaveBeenCalledTimes(1);
    });
  });

  // Review 2026-11-12 #77: in service mode the button restarts only the app.
  describe('service tab in Windows Service mode (#77)', () => {
    function stubBridge(link: string, restart = vi.fn().mockResolvedValue(undefined)): void {
      Object.defineProperty(window, 'syncvault', {
        value: {
          service: {
            getStatus: vi.fn().mockResolvedValue('running'),
            getLink: vi.fn().mockResolvedValue(link),
            restart,
          },
          app: { getVersion: vi.fn().mockResolvedValue('9.9.9') },
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        },
        writable: true,
        configurable: true,
      });
    }

    async function openService(): Promise<void> {
      stubRoutes(() => ({}));
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Dienst/i }));
      await act(async () => {});
    }

    it('names the button "App neu starten" and says the Windows service keeps running', async () => {
      const restart = vi.fn().mockResolvedValue(undefined);
      stubBridge('paired', restart);
      await openService();
      const button = await screen.findByRole('button', { name: 'App neu starten' });
      expect(screen.getByText(/Windows-Dienst/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Dienst neustarten/i })).toBeNull();
      fireEvent.click(button);
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(restart).toHaveBeenCalledTimes(1);
    });

    it('keeps "Dienst neustarten" in embedded mode', async () => {
      stubBridge('embedded');
      await openService();
      expect(await screen.findByRole('button', { name: /Dienst neustarten/i })).toBeInTheDocument();
    });

    it('shows the link state, not just "Läuft", in service mode', async () => {
      stubBridge('needs-pairing');
      await openService();
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/nicht gekoppelt/));
    });
  });

  // Review 2026-11-12 #79: after "Später" the hardening panel had no way back.
  describe('harden the service from the service tab (#79)', () => {
    let getHardening: ReturnType<typeof vi.fn>;
    let getHardeningOffer: ReturnType<typeof vi.fn>;
    function stubBridge(offer: boolean): void {
      // Review 2026-11-12 #15: Settings asks for the offer only; the full
      // status probes every job folder.
      getHardening = vi.fn().mockResolvedValue({ offer, folders: [] });
      getHardeningOffer = vi.fn().mockResolvedValue(offer);
      Object.defineProperty(window, 'syncvault', {
        value: {
          service: {
            getStatus: vi.fn().mockResolvedValue('running'),
            getLink: vi.fn().mockResolvedValue('paired'),
            getHardening,
            getHardeningOffer,
          },
          app: { getVersion: vi.fn().mockResolvedValue('9.9.9') },
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        },
        writable: true,
        configurable: true,
      });
    }

    it('offers "Dienst härten …" while the service runs as LocalSystem and reopens the panel', async () => {
      stubBridge(true);
      stubRoutes(() => ({}));
      const reopened = vi.fn();
      window.addEventListener('sv:hardening-reopen', reopened);
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Dienst/i }));
      fireEvent.click(await screen.findByRole('button', { name: /Dienst härten/ }));
      expect(reopened).toHaveBeenCalledTimes(1);
      window.removeEventListener('sv:hardening-reopen', reopened);
    });

    it('has no such button once the service is hardened', async () => {
      stubBridge(false);
      stubRoutes(() => ({}));
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Dienst/i }));
      await act(async () => {});
      expect(screen.queryByRole('button', { name: /Dienst härten/ })).toBeNull();
      expect(getHardeningOffer).toHaveBeenCalled();
      expect(getHardening).not.toHaveBeenCalled();
    });

    // Review 2026-11-12 #155: the button stayed after the switch succeeded.
    it('drops the button once the panel reports a finished switch', async () => {
      stubBridge(true);
      stubRoutes(() => ({}));
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Dienst/i }));
      await screen.findByRole('button', { name: /Dienst härten/ });
      expect(document.getElementById('settings-harden-hint')).toBeInTheDocument();
      getHardeningOffer.mockResolvedValue(false);
      act(() => {
        window.dispatchEvent(new Event('sv:hardening-changed'));
      });
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: /Dienst härten/ })).toBeNull(),
      );
      expect(document.getElementById('settings-harden-hint')).toBeNull();
      expect(getHardening).not.toHaveBeenCalled();
    });
  });

  // Review 2026-11-12 #78: the option is a logon item, and in embedded mode
  // the scheduled backups run only while SyncVault runs in the session.
  describe('start at sign-in (#78)', () => {
    let setAutostart: ReturnType<typeof vi.fn>;

    function stubBridge(link: string): void {
      setAutostart = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(window, 'syncvault', {
        value: {
          service: {
            getStatus: vi.fn().mockResolvedValue('running'),
            getLink: vi.fn().mockResolvedValue(link),
          },
          app: {
            getVersion: vi.fn().mockResolvedValue('9.9.9'),
            getAutostart: vi.fn().mockResolvedValue(true),
            setAutostart,
          },
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        },
        writable: true,
        configurable: true,
      });
    }

    const scheduledJob = {
      id: 'j1',
      name: 'Nachtsicherung',
      enabled: true,
      triggers: [{ type: 'schedule', cron: '0 2 * * *' }],
    };

    async function openService(jobs: unknown[]): Promise<void> {
      stubRoutes((url) => {
        if (url.endsWith('/api/jobs')) return { data: jobs };
        if (url.endsWith('/api/workflows')) return { data: [] };
        return {};
      });
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /Dienst/i }));
      await act(async () => {});
    }

    it('says "Anmeldung", and in embedded mode that schedules need the running app', async () => {
      stubBridge('embedded');
      await openService([]);
      const box = await screen.findByRole('checkbox', { name: /Bei der Anmeldung starten/ });
      expect(box).toBeChecked();
      expect(screen.queryByText(/Systemstart/)).toBeNull();
      expect(screen.getByText(/als Windows-Dienst installieren/)).toBeInTheDocument();
    });

    it('has no embedded hint in service mode', async () => {
      stubBridge('paired');
      await openService([]);
      await screen.findByRole('checkbox', { name: /Bei der Anmeldung starten/ });
      expect(screen.queryByText(/als Windows-Dienst installieren/)).toBeNull();
    });

    it('asks before turning it off while a job runs on a schedule', async () => {
      stubBridge('embedded');
      await openService([scheduledJob]);
      const box = await screen.findByRole('checkbox', { name: /Bei der Anmeldung starten/ });
      fireEvent.click(box);
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveTextContent('Nachtsicherung');
      expect(setAutostart).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByRole('button', { name: /Abbrechen/i }));
      expect(setAutostart).not.toHaveBeenCalled();
      expect(box).toBeChecked();

      fireEvent.click(box);
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      const again = await screen.findByRole('alertdialog');
      fireEvent.click(within(again).getByRole('button', { name: /Trotzdem ausschalten/i }));
      await waitFor(() => expect(setAutostart).toHaveBeenCalledWith(false));
      expect(setAutostart).toHaveBeenCalledTimes(1);
    });

    it('turns it off straight away when only manual jobs exist', async () => {
      stubBridge('embedded');
      await openService([{ ...scheduledJob, triggers: [{ type: 'manual' }] }]);
      fireEvent.click(await screen.findByRole('checkbox', { name: /Bei der Anmeldung starten/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
      await waitFor(() => expect(setAutostart).toHaveBeenCalledWith(false));
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
  });

  describe('Ollama model pull polling (APP-13)', () => {
    it('polls no faster than every 2 s and surfaces a failed status poll', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        let statusCalls = 0;
        stubRoutes((url, init) => {
          if (url.includes('/api/ai/ollama/pull') && init?.method === 'POST')
            return { pullId: 'p1' };
          if (url.includes('/pull/p1')) {
            statusCalls++;
            return statusCalls >= 3
              ? new Error('rate limited')
              : { percent: 10, status: 'downloading', done: false };
          }
          if (url.includes('/api/ai/ollama/status')) {
            return { backend: 'ollama', running: true, models: [], ollamaModel: 'phi3:mini' };
          }
          return {};
        });
        render(<SettingsPage />, { wrapper: Wrapper });
        await screen.findByText('Einstellungen');
        fireEvent.click(screen.getByRole('tab', { name: /KI/i }));
        fireEvent.click(await screen.findByTestId('ollama-pull-btn'));
        await vi.waitFor(() => expect(statusCalls).toBe(1));

        await vi.advanceTimersByTimeAsync(1_500);
        expect(statusCalls).toBe(1);
        await vi.advanceTimersByTimeAsync(600);
        expect(statusCalls).toBe(2);
        await vi.advanceTimersByTimeAsync(2_100);
        expect(statusCalls).toBe(3);
        expect(await screen.findByTestId('ollama-pull-error')).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    // Review 2026-11-12 #138: raw English Ollama status every 2 s, a progress
    // bar named "37%", and raw server text (even JSON) as errors.
    async function startPull(
      onStatus: (call: number) => unknown,
      start: () => unknown = () => ({ pullId: 'p1' }),
    ): Promise<void> {
      let calls = 0;
      stubRoutes((url, init) => {
        if (url.includes('/api/ai/ollama/pull') && init?.method === 'POST') return start();
        if (url.includes('/pull/p1')) return onStatus(calls++);
        if (url.includes('/api/ai/ollama/status')) {
          return { backend: 'ollama', running: true, models: [], ollamaModel: 'phi3:mini' };
        }
        return {};
      });
      render(<SettingsPage />, { wrapper: Wrapper });
      await screen.findByText('Einstellungen');
      fireEvent.click(screen.getByRole('tab', { name: /KI/i }));
      fireEvent.click(await screen.findByTestId('ollama-pull-btn'));
    }

    it('announces a translated phase, never the raw status, and names the bar', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        await startPull((call) =>
          call === 0
            ? { percent: 0, status: 'pulling manifest', done: false }
            : { percent: call, status: 'pulling 8eeb52dfb3bb', done: false },
        );
        const bar = await screen.findByRole('progressbar');
        expect(bar).toHaveAccessibleName(i18n.t('ai.ollamaDownloading'));
        const live = screen.getByTestId('ollama-pull-live');
        const seen: string[] = [];
        for (let i = 0; i < 15; i++) {
          await vi.advanceTimersByTimeAsync(2_000);
          const text = live.textContent ?? '';
          expect(text).not.toMatch(/pulling|[0-9a-f]{12}/);
          if (seen.at(-1) !== text) seen.push(text);
        }
        // 30 s of polls: at most one new announcement per 10 s.
        expect(seen.length).toBeLessThanOrEqual(4);
        expect(screen.getByTestId('ollama-pull-progress')).not.toHaveTextContent(/pulling/);
      } finally {
        vi.useRealTimers();
      }
    });

    it('shows a failed download translated, with the next step', async () => {
      await startPull(() => ({ percent: 5, status: 'error', done: true, error: 'Pull failed' }));
      const error = await screen.findByTestId('ollama-pull-error');
      expect(error).toHaveTextContent(i18n.t('ai.pullFailed'));
      expect(error).not.toHaveTextContent('Pull failed');
    });

    it.each([
      [409, '{"error":"Model \\"x\\" is already being pulled."}', 'ai.pullAlreadyRunning'],
      [429, '{"error":"Too many concurrent pulls. Maximum 3."}', 'ai.pullTooMany'],
      [500, 'boom', 'ai.pullFailed'],
    ])('explains a refused start (%i) without raw text', async (status, body, key) => {
      await startPull(
        () => ({}),
        () => ({ ok: false, status, text: () => Promise.resolve(body) }),
      );
      const error = await screen.findByTestId('ollama-pull-error');
      expect(error).toHaveTextContent(i18n.t(key));
      expect(error.textContent).not.toContain('{');
      expect(error.textContent).not.toContain('boom');
    });
  });
});

// ---------------------------------------------------------------------------
// WP8: the embedded-mode notice leads here — Settings › Dienst explains how
// to set the Windows service up (the setup option or the elevated CLI).
// ---------------------------------------------------------------------------
describe('SettingsPage — set up as a Windows service (WP8)', () => {
  const okFetch = (): void => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({}) }),
    );
  };
  const bridge = (link: string, available: boolean): void => {
    vi.stubGlobal('syncvault', {
      service: {
        getStatus: vi.fn().mockResolvedValue('running'),
        getLink: vi.fn().mockResolvedValue(link),
        getInstallOffer: vi.fn().mockResolvedValue({
          available,
          cli: available ? 'C:\\Program Files\\SyncVault\\syncvault.cmd' : null,
        }),
      },
      app: { getVersion: vi.fn().mockResolvedValue('9.9.9') },
      on: vi.fn(),
      removeAllListeners: vi.fn(),
    });
  };
  const inTree = (params: Record<string, string>, extra?: React.ReactNode): React.JSX.Element => (
    <I18nextProvider i18n={i18n}>
      <FakeWebSocketProvider socket={socket}>
        <NavigationProvider initialPage="settings" initialParams={params}>
          {extra}
          <SettingsPage />
        </NavigationProvider>
      </FakeWebSocketProvider>
    </I18nextProvider>
  );

  beforeEach(() => {
    socket = createFakeWebSocket();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('opens on the Dienst tab and names the command, in embedded mode on Windows', async () => {
    okFetch();
    bridge('embedded', true);
    render(inTree({ section: 'service' }));
    expect(await screen.findByRole('tab', { name: /Dienst/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const section = await screen.findByRole('region', { name: 'Als Windows-Dienst einrichten' });
    expect(section).toHaveTextContent(
      '"C:\\Program Files\\SyncVault\\syncvault.cmd" service install --migrate-desktop-jobs',
    );
    expect(section).toHaveTextContent(/SyncVault beenden/);
    expect(section).toHaveTextContent(/als Administrator/);
  });

  it('switches to the Dienst tab when the notice is clicked on another Settings tab', async () => {
    okFetch();
    bridge('embedded', true);
    function Jump(): React.JSX.Element {
      const { navigate } = useNavigation();
      return (
        <button type="button" onClick={() => navigate('settings', { section: 'service' })}>
          jump
        </button>
      );
    }
    render(inTree({}, <Jump />));
    expect(await screen.findByRole('tab', { name: /Allgemein/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    fireEvent.click(screen.getByRole('button', { name: 'jump' }));
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: /Dienst/ })).toHaveAttribute('aria-selected', 'true'),
    );
    expect(
      await screen.findByRole('region', { name: 'Als Windows-Dienst einrichten' }),
    ).toBeVisible();
  });

  it.each([
    ['in service mode', 'paired', true],
    ['without a Windows service (Linux, macOS)', 'embedded', false],
  ] as const)('shows no set-up section %s', async (_label, link, available) => {
    okFetch();
    bridge(link, available);
    render(inTree({ section: 'service' }));
    await screen.findByRole('tab', { name: /Dienst/ });
    await waitFor(() => expect(window.syncvault?.service?.getLink).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole('region', { name: 'Als Windows-Dienst einrichten' })).toBeNull();
  });
});
