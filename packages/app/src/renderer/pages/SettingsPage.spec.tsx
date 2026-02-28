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

beforeEach(() => {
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

    // Version should be visible
    expect(screen.getByText('0.1.0')).toBeInTheDocument();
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
    expect(tabs.length).toBe(4);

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
});
