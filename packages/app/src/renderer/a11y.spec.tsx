// ---------------------------------------------------------------------------
// SyncVault — Accessibility audit (P6.1)
// ---------------------------------------------------------------------------
// Runs axe-core against all major pages and components.
// All WCAG 2.1 AA violations must be fixed before Phase 6 is considered done.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { axe } from 'jest-axe';
import { I18nextProvider } from 'react-i18next';
import i18n from './i18n/index.js';
import { NavigationProvider } from './context/NavigationContext.js';

// Pages
import { DashboardPage } from './pages/DashboardPage.js';
import { JobsPage } from './pages/JobsPage.js';
import { LogsPage } from './pages/LogsPage.js';
import { SettingsPage } from './pages/SettingsPage.js';
import { UndoPage } from './pages/UndoPage.js';
import { PhotoSyncPage } from './pages/PhotoSyncPage.js';
import { UpdatePage } from './pages/UpdatePage.js';

// Layout components
import { AppShell } from './layout/AppShell.js';
import { Sidebar } from './layout/Sidebar.js';
import { Titlebar } from './layout/Titlebar.js';

// UI components
import { Checkbox } from './components/ui/Checkbox.js';
import { Select } from './components/ui/Select.js';
import { EmptyState } from './components/ui/EmptyState.js';
import { ErrorState } from './components/ui/ErrorState.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mockMatchMedia(matches = false) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function mockFetchEmpty() {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve([]),
    }),
  );
}

function Wrapper({ children, page = 'dashboard' }: { children: ReactNode; page?: string }) {
  return (
    <I18nextProvider i18n={i18n}>
      <NavigationProvider
        initialPage={page as Parameters<typeof NavigationProvider>[0]['initialPage']}
      >
        {children}
      </NavigationProvider>
    </I18nextProvider>
  );
}

// ---------------------------------------------------------------------------
// axe config — suppress known false-positives in JSDOM
// ---------------------------------------------------------------------------

const axeConfig = {
  // JSDOM doesn't implement CSS, so color-contrast checks are unreliable
  rules: {
    'color-contrast': { enabled: false },
  },
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Accessibility (axe-core / WCAG 2.1 AA)', () => {
  beforeEach(() => {
    mockMatchMedia(false);
    mockFetchEmpty();
  });

  // ── Layout ────────────────────────────────────────────────────────────────

  describe('Layout components', () => {
    it('AppShell should have no accessibility violations', async () => {
      const { container } = render(
        <Wrapper>
          <AppShell activePage="dashboard" onNavigate={vi.fn()}>
            <div>Content</div>
          </AppShell>
        </Wrapper>,
      );
      expect(await axe(container, axeConfig)).toHaveNoViolations();
    });

    it('Sidebar should have no accessibility violations', async () => {
      const { container } = render(
        <Sidebar
          collapsed={false}
          onToggle={vi.fn()}
          activePage="dashboard"
          onNavigate={vi.fn()}
        />,
      );
      expect(await axe(container, axeConfig)).toHaveNoViolations();
    });

    it('Sidebar (collapsed) should have no accessibility violations', async () => {
      const { container } = render(
        <Sidebar collapsed={true} onToggle={vi.fn()} activePage="jobs" onNavigate={vi.fn()} />,
      );
      expect(await axe(container, axeConfig)).toHaveNoViolations();
    });

    it('Titlebar should have no accessibility violations', async () => {
      const { container } = render(
        <Wrapper>
          <Titlebar />
        </Wrapper>,
      );
      expect(await axe(container, axeConfig)).toHaveNoViolations();
    });
  });

  // ── UI Components ─────────────────────────────────────────────────────────

  describe('UI components', () => {
    it('Checkbox (unchecked) should have no accessibility violations', async () => {
      const { container } = render(
        <Checkbox id="test-cb" label="Accept terms" checked={false} onChange={vi.fn()} />,
      );
      expect(await axe(container, axeConfig)).toHaveNoViolations();
    });

    it('Checkbox (checked) should have no accessibility violations', async () => {
      const { container } = render(
        <Checkbox id="test-cb-checked" label="Enabled" checked={true} onChange={vi.fn()} />,
      );
      expect(await axe(container, axeConfig)).toHaveNoViolations();
    });

    it('Select should have no accessibility violations', async () => {
      const { container } = render(
        <Select
          id="test-select"
          label="Language"
          value="en"
          onChange={vi.fn()}
          options={[
            { value: 'en', label: 'English' },
            { value: 'de', label: 'Deutsch' },
          ]}
        />,
      );
      expect(await axe(container, axeConfig)).toHaveNoViolations();
    });

    it('EmptyState should have no accessibility violations', async () => {
      const { container } = render(
        <Wrapper>
          <EmptyState title="No jobs" description="Create your first job." />
        </Wrapper>,
      );
      expect(await axe(container, axeConfig)).toHaveNoViolations();
    });

    it('ErrorState should have no accessibility violations', async () => {
      const { container } = render(
        <Wrapper>
          <ErrorState message="Something went wrong." onRetry={vi.fn()} />
        </Wrapper>,
      );
      expect(await axe(container, axeConfig)).toHaveNoViolations();
    });
  });

  // ── Pages ─────────────────────────────────────────────────────────────────

  describe('Pages', () => {
    it('DashboardPage should have no accessibility violations', async () => {
      const { container } = render(
        <Wrapper page="dashboard">
          <DashboardPage />
        </Wrapper>,
      );
      expect(await axe(container, axeConfig)).toHaveNoViolations();
    });

    it('JobsPage should have no accessibility violations', async () => {
      const { container } = render(
        <Wrapper page="jobs">
          <JobsPage />
        </Wrapper>,
      );
      expect(await axe(container, axeConfig)).toHaveNoViolations();
    });

    it('LogsPage should have no accessibility violations', async () => {
      const { container } = render(
        <Wrapper page="logs">
          <LogsPage />
        </Wrapper>,
      );
      expect(await axe(container, axeConfig)).toHaveNoViolations();
    });

    it('SettingsPage should have no accessibility violations', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: () => Promise.resolve({}),
        }),
      );
      const { container } = render(
        <Wrapper page="settings">
          <SettingsPage />
        </Wrapper>,
      );
      expect(await axe(container, axeConfig)).toHaveNoViolations();
    });

    it('UndoPage should have no accessibility violations', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation((url: string) => {
          if (url.includes('/api/settings')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: () => Promise.resolve({}),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve([]),
          });
        }),
      );
      const { container } = render(
        <Wrapper page="undo">
          <UndoPage />
        </Wrapper>,
      );
      expect(await axe(container, axeConfig)).toHaveNoViolations();
    });

    it('PhotoSyncPage should have no accessibility violations', async () => {
      const { container } = render(
        <Wrapper page="photo-sync">
          <PhotoSyncPage />
        </Wrapper>,
      );
      expect(await axe(container, axeConfig)).toHaveNoViolations();
    });

    it('UpdatePage should have no accessibility violations', async () => {
      const { container } = render(
        <Wrapper page="update">
          <UpdatePage />
        </Wrapper>,
      );
      expect(await axe(container, axeConfig)).toHaveNoViolations();
    });
  });
});
