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
    fetchWorkflow: vi.fn().mockResolvedValue({
      id: 'w1',
      name: '',
      description: '',
      steps: [],
      edges: [],
      triggers: [],
      enabled: true,
    }),
    createJob: vi.fn(),
    updateJob: vi.fn(),
    createWorkflow: vi.fn(),
    updateWorkflow: vi.fn(),
    runJob: vi.fn(),
    pauseJob: vi.fn(),
    resumeJob: vi.fn(),
    deleteJob: vi.fn(),
    // Round 3 note: SimpleJobBuilderPage's save path can now call
    // deleteWorkflow (the Job<->Workflow cross-kind cleanup). No App-level
    // test exercises save today, but leaving this out would turn a future
    // one into a TypeError instead of a clean assertion failure.
    deleteWorkflow: vi.fn(),
    fetchSettings: vi.fn().mockResolvedValue({}),
    saveSettings: vi.fn(),
    fetchAiStatus: vi.fn().mockResolvedValue({ configured: false }),
    fetchUpdateStatus: vi.fn().mockResolvedValue(null),
    fetchRunDetails: vi.fn().mockResolvedValue(null),
  }),
}));

vi.mock('./hooks/useWorkflowProgress.js', () => ({
  useWorkflowProgress: () => ({ handleEvent: vi.fn(), runs: new Map() }),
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
  };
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

  it('renders the SimpleJobBuilder for a new job (job-editor, no params)', () => {
    render(
      <Wrapper>
        <NavigationProvider initialPage="job-editor">
          <App />
        </NavigationProvider>
      </Wrapper>,
    );
    expect(screen.getByTestId('simple-job-builder')).toBeInTheDocument();
  });

  it('renders the Pipeline editor lazily when advanced=1', async () => {
    render(
      <Wrapper>
        <NavigationProvider initialPage="job-editor" initialParams={{ advanced: '1' }}>
          <App />
        </NavigationProvider>
      </Wrapper>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId('pipeline-editor')).toBeInTheDocument();
    });
  });

  // A Sicherung is stored as a workflow, and this builder is meant to be
  // able to reopen its own jobs — so a bare `workflowId` must no longer
  // force the advanced editor. SimpleJobBuilderPage loads the workflow
  // itself and hands off to the advanced editor only if the shape can't be
  // represented (see its own `legacy` tests for the representable case).
  it('renders the SimpleJobBuilder for a workflowId, not the advanced editor directly', async () => {
    render(
      <Wrapper>
        <NavigationProvider initialPage="job-editor" initialParams={{ workflowId: 'w1' }}>
          <App />
        </NavigationProvider>
      </Wrapper>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('simple-job-builder')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('pipeline-editor')).not.toBeInTheDocument();
  });

  it('still reaches the Pipeline editor for a workflowId when advanced=1 is explicit', async () => {
    render(
      <Wrapper>
        <NavigationProvider
          initialPage="job-editor"
          initialParams={{ workflowId: 'w1', advanced: '1' }}
        >
          <App />
        </NavigationProvider>
      </Wrapper>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId('pipeline-editor')).toBeInTheDocument();
    });
  });
});
