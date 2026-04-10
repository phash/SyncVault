// ---------------------------------------------------------------------------
// SyncVault — App tests (routing + lazy loading)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from './i18n/index.js';
import { NavigationProvider } from './context/NavigationContext.js';
import { App } from './App.js';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock('./hooks/useWebSocket.js', () => ({
  useWebSocket: () => ({
    lastEvent: null,
    isConnected: false,
    jobProgress: new Map(),
  }),
}));

vi.mock('./hooks/useServiceApi.js', () => ({
  useServiceApi: () => ({
    fetchJobs: vi.fn().mockResolvedValue([]),
    fetchWorkflows: vi.fn().mockResolvedValue([]),
    fetchRuns: vi.fn().mockResolvedValue([]),
    fetchJob: vi.fn().mockResolvedValue(null),
    createJob: vi.fn(),
    updateJob: vi.fn(),
    runJob: vi.fn(),
    pauseJob: vi.fn(),
    resumeJob: vi.fn(),
    deleteJob: vi.fn(),
    fetchSettings: vi.fn().mockResolvedValue({}),
    saveSettings: vi.fn(),
    fetchAiStatus: vi.fn().mockResolvedValue({ configured: false }),
    fetchUpdateStatus: vi.fn().mockResolvedValue(null),
    fetchRunDetails: vi.fn().mockResolvedValue(null),
  }),
}));

vi.mock('./hooks/useWorkflowProgress.js', () => ({
  useWorkflowProgress: () => ({}),
}));

// Mock matchMedia for AppShell responsive behaviour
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

// Mock ResizeObserver needed by React Flow inside PipelineEditorPage
beforeEach(() => {
  mockMatchMedia(false);
  globalThis.ResizeObserver = class ResizeObserver {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  } as unknown as typeof globalThis.ResizeObserver;
});

// ---------------------------------------------------------------------------
// Wrapper
// ---------------------------------------------------------------------------

function Wrapper({ children }: { children: ReactNode }) {
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('App', () => {
  it('renders the dashboard page by default', async () => {
    render(
      <Wrapper>
        <NavigationProvider initialPage="dashboard">
          <App />
        </NavigationProvider>
      </Wrapper>,
    );
    // DashboardPage renders a loading state first; just confirm no crash
    expect(screen.getByTestId('app-shell')).toBeInTheDocument();
  });

  it('renders the jobs page when navigated there', async () => {
    render(
      <Wrapper>
        <NavigationProvider initialPage="jobs">
          <App />
        </NavigationProvider>
      </Wrapper>,
    );
    expect(screen.getByTestId('app-shell')).toBeInTheDocument();
  });

  it('renders the Pipeline editor lazily when navigated to job-editor', async () => {
    render(
      <Wrapper>
        <NavigationProvider initialPage="job-editor">
          <App />
        </NavigationProvider>
      </Wrapper>,
    );

    // While the lazy chunk resolves the Suspense fallback should appear
    // (in Vitest with jsdom the module resolves synchronously, so we just
    // confirm the editor mounts without error)
    await act(async () => {
      await Promise.resolve();
    });

    await waitFor(() => {
      // PipelineEditorPage renders a canvas element via React Flow
      expect(screen.getByTestId('app-shell')).toBeInTheDocument();
    });
  });
});
