// ---------------------------------------------------------------------------
// SyncVault — the pipeline editor follows a running Sicherung cheaply
// ---------------------------------------------------------------------------
// Review 2026-11-12 #128: every step:progress / step:log event of the edited
// running Sicherung replaced the whole nodes array, although no node's status
// changed — validation, memos and the editor context ran again ~10 times/s.
// The provider tree is rendered inline and re-rendered with a new socket
// value, like a WS frame (no `wrapper`, which would remount).
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Profiler } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider } from '../context/NavigationContext.js';
import { PipelineEditorPage } from './PipelineEditorPage.js';
import {
  createFakeWebSocket,
  FakeWebSocketProvider,
  type FakeWebSocket,
} from '../test-utils/fake-web-socket.js';
import type {
  StepProgress,
  StepStatus,
  WorkflowRunProgress,
} from '../hooks/useWorkflowProgress.js';

const mockFetchWorkflow = vi.fn();
vi.mock('../hooks/useServiceApi.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hooks/useServiceApi.js')>()),
  useServiceApi: () => ({ fetchWorkflow: mockFetchWorkflow }),
}));

const validateSpy = vi.hoisted(() => vi.fn());
vi.mock('../pipeline/compiler.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pipeline/compiler.js')>();
  validateSpy.mockImplementation(actual.validatePipeline);
  return { ...actual, validatePipeline: validateSpy };
});

const WORKFLOW = {
  id: 'wf-1',
  name: 'Fotos sichern',
  description: '',
  enabled: true,
  steps: [
    { id: 's1', type: 'source', config: { path: '/src' }, retryCount: 0, retryDelayMs: 0 },
    { id: 's2', type: 'destination', config: { path: '/dst' }, retryCount: 0, retryDelayMs: 0 },
  ],
  edges: [{ from: 's1', to: 's2' }],
  triggers: [],
  createdAt: 1,
  updatedAt: 1,
};

beforeEach(() => {
  mockFetchWorkflow.mockReset().mockResolvedValue(WORKFLOW);
  validateSpy.mockClear();
  globalThis.ResizeObserver = class ResizeObserver {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  };
});

function step(id: string, status: StepStatus, filesCopied: number): StepProgress {
  return {
    stepId: id,
    stepType: 'source',
    status,
    filesCopied,
    filesTotal: 100,
    currentFile: `f${filesCopied}`,
    logs: [
      { id: filesCopied, timestamp: filesCopied, message: `line ${filesCopied}`, level: 'info' },
    ],
    durationMs: 0,
  };
}

function socketWith(s1: StepStatus, filesCopied: number): FakeWebSocket {
  const run: WorkflowRunProgress = {
    runId: 'run-1',
    workflowId: 'wf-1',
    steps: new Map([['s1', step('s1', s1, filesCopied)]]),
    summary: null,
    isRunning: true,
    startedAt: 1,
    lastEventAt: 1,
    currentStepId: 's1',
    currentStepIndex: 0,
    totalSteps: 2,
    finalStatus: null,
    cancelled: false,
  };
  return createFakeWebSocket({ workflowRuns: new Map([['run-1', run]]) });
}

function tree(socket: FakeWebSocket): React.JSX.Element {
  return (
    <I18nextProvider i18n={i18n}>
      <FakeWebSocketProvider socket={socket}>
        <NavigationProvider initialPage="job-editor" initialParams={{ workflowId: 'wf-1' }}>
          <PipelineEditorPage />
        </NavigationProvider>
      </FakeWebSocketProvider>
    </I18nextProvider>
  );
}

describe('PipelineEditorPage — live step status (Review 2026-11-12 #128)', () => {
  it('validates nothing again while no step status changes', async () => {
    const { rerender } = render(tree(socketWith('running', 0)));
    await screen.findByDisplayValue('Fotos sichern');
    await waitFor(() => expect(validateSpy).toHaveBeenCalled());
    // Let the load and the first status settle.
    rerender(tree(socketWith('running', 1)));
    const before = validateSpy.mock.calls.length;

    for (let i = 2; i <= 21; i++) rerender(tree(socketWith('running', i)));

    expect(validateSpy.mock.calls.length).toBe(before);
  });

  it('a changed step status still reaches the graph', async () => {
    const { rerender } = render(tree(socketWith('running', 0)));
    await screen.findByDisplayValue('Fotos sichern');
    rerender(tree(socketWith('running', 1)));
    const before = validateSpy.mock.calls.length;

    rerender(tree(socketWith('success', 2)));

    await waitFor(() => expect(validateSpy.mock.calls.length).toBeGreaterThan(before));
    expect(document.querySelector('.sv-pipeline-node--success')).not.toBeNull();
  });
});

// Review 2026-11-12 (3) #98: the editor read the full WebSocket context, so a
// plain job running in the background re-rendered it ~10 times/s although
// the workflow runs did not change.
describe('PipelineEditorPage — frames of other jobs (#98)', () => {
  it('does not render again on job progress frames', async () => {
    const run: WorkflowRunProgress = {
      runId: 'run-1',
      workflowId: 'wf-1',
      steps: new Map([['s1', step('s1', 'running', 1)]]),
      summary: null,
      isRunning: true,
      startedAt: 1,
      lastEventAt: 1,
      currentStepId: 's1',
      currentStepIndex: 0,
      totalSteps: 2,
      finalStatus: null,
      cancelled: false,
    };
    const runs = new Map([['run-1', run]]);
    const onRender = vi.fn();
    // One element for the page: a re-render of the providers alone reaches
    // it only through a context it reads.
    const page = (
      <NavigationProvider initialPage="job-editor" initialParams={{ workflowId: 'wf-1' }}>
        <Profiler id="editor" onRender={onRender}>
          <PipelineEditorPage />
        </Profiler>
      </NavigationProvider>
    );
    const frame = (n: number): React.JSX.Element => (
      <I18nextProvider i18n={i18n}>
        <FakeWebSocketProvider
          socket={createFakeWebSocket({
            workflowRuns: runs,
            jobProgress: new Map([
              [
                'other-run',
                {
                  jobId: 'job-x',
                  runId: 'other-run',
                  phase: 'copying',
                  filesTotal: 100,
                  filesProcessed: n,
                  bytesTotal: 0,
                  bytesProcessed: 0,
                  currentFile: `f${n}`,
                } as never,
              ],
            ]),
          })}
        >
          {page}
        </FakeWebSocketProvider>
      </I18nextProvider>
    );
    const { rerender } = render(frame(0));
    await screen.findByDisplayValue('Fotos sichern');
    await waitFor(() => expect(validateSpy).toHaveBeenCalled());
    const before = onRender.mock.calls.length;

    for (let i = 1; i <= 20; i++) rerender(frame(i));

    expect(onRender.mock.calls.length).toBe(before);
  });
});
