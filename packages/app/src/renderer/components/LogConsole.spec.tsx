// ---------------------------------------------------------------------------
// SyncVault — LogConsole unit tests
// ---------------------------------------------------------------------------

import { act, render, screen } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import type { RunSummaryEvent } from '@syncvault/core';
import { LogConsole } from './LogConsole.js';
import {
  createFakeWebSocket,
  FakeWebSocketProvider,
  type FakeWebSocket,
} from '../test-utils/fake-web-socket.js';

const NAMES = new Map([
  ['job-1', 'Test Backup'],
  ['wf-1', 'Fotos sichern'],
]);

let socket: FakeWebSocket;

function renderConsole(names: ReadonlyMap<string, string> = NAMES) {
  return render(
    <I18nextProvider i18n={i18n}>
      <FakeWebSocketProvider socket={socket}>
        <LogConsole names={names} />
      </FakeWebSocketProvider>
    </I18nextProvider>,
  );
}

function lines(): string[] {
  return screen.queryAllByTestId('log-line').map((l) => l.textContent ?? '');
}

describe('LogConsole', () => {
  beforeEach(async () => {
    socket = createFakeWebSocket();
    await i18n.changeLanguage('en');
  });

  it('renders empty state when no events', () => {
    renderConsole();
    expect(screen.getByTestId('log-empty')).toBeInTheDocument();
  });

  it('has role="log" on the container', () => {
    renderConsole();
    expect(screen.getByTestId('log-console').getAttribute('role')).toBe('log');
  });

  it('appends a line for job:started event', () => {
    renderConsole();
    socket.emit({ type: 'job:started', payload: { runId: 'run-1', jobId: 'job-1' } });
    expect(lines()[0]).toContain('Test Backup');
  });

  it('keeps every event of a batch (APP-12)', () => {
    renderConsole();
    socket.emit(
      { type: 'job:started', payload: { runId: 'run-1', jobId: 'job-1' } },
      { type: 'job:finished', payload: { runId: 'run-1', jobId: 'job-1', status: 'success' } },
    );
    expect(lines()).toHaveLength(2);
  });

  it('shows the service error text of job:error (the payload field is `error`)', () => {
    renderConsole();
    socket.emit({
      type: 'job:error',
      payload: { runId: 'run-1', jobId: 'job-1', error: 'Connection refused' },
    });
    const line = screen.getAllByTestId('log-line')[0]!;
    expect(line).toHaveClass('sv-log-console__line--error');
    expect(line.textContent).toContain('Connection refused');
    expect(line.textContent).not.toContain('undefined');
  });

  it('shows real duration and file count for a successful run (APP-20)', () => {
    renderConsole();
    socket.emit({
      type: 'job:finished',
      payload: {
        runId: 'run-1',
        jobId: 'job-1',
        status: 'success',
        result: { filesCopied: 42, startedAt: 1_000, finishedAt: 6_000 },
      },
    });
    const line = screen.getAllByTestId('log-line')[0]!;
    expect(line).toHaveClass('sv-log-console__line--success');
    expect(line.textContent).toContain('42');
    expect(line.textContent).toContain('5');
    expect(line.textContent).not.toMatch(/\(,\s+/);
  });

  it('a success without stats does not render empty placeholders (APP-20)', () => {
    renderConsole();
    socket.emit({
      type: 'job:finished',
      payload: { runId: 'run-1', jobId: 'job-1', status: 'success' },
    });
    expect(lines()[0]).not.toMatch(/\(,\s+/);
    expect(lines()[0]).toContain('✓');
  });

  it.each([
    ['error', '✗', 'sv-log-console__line--error', 'Error'],
    ['warning', '⚠', 'sv-log-console__line--warning', 'Warning'],
    ['cancelled', '⚠', 'sv-log-console__line--warning', 'Cancelled'],
  ])(
    'a %s run gets %s and a translated status, never ✓ + raw status (APP-20)',
    (status, icon, cls, label) => {
      renderConsole();
      socket.emit({
        type: 'job:finished',
        payload: { runId: 'run-1', jobId: 'job-1', status },
      });
      const line = screen.getAllByTestId('log-line')[0]!;
      expect(line.textContent).toContain(icon);
      expect(line.textContent).not.toContain('✓');
      expect(line).toHaveClass(cls);
      expect(line.textContent).toContain(label);
    },
  );

  /** A Sicherung's end: `workflow:finished` carries the run row's status. */
  function workflowSummary(over: Partial<RunSummaryEvent> = {}): RunSummaryEvent {
    return {
      runId: 'wf-run-1',
      workflowId: 'wf-1',
      success: true,
      durationMs: 2_000,
      filesScanned: 3,
      filesCopied: 3,
      bytesTransferred: 10,
      errors: 0,
      skipped: 0,
      stepResults: [],
      throughputBytes: 0,
      ...over,
    };
  }

  function emitWorkflowFinished(status: string, summary = workflowSummary()): void {
    socket.emit({
      type: 'workflow:finished',
      payload: {
        workflowId: 'wf-1',
        runId: summary.runId,
        status,
        cancelled: status === 'cancelled',
        summary,
      },
    });
  }

  it('names workflow (Sicherung) runs instead of "Unknown" (APP-15)', () => {
    renderConsole();
    emitWorkflowFinished('success');
    expect(lines()[0]).toContain('Fotos sichern');
    expect(lines()[0]).not.toContain('Unknown');
    expect(lines()[0]).toContain('✓');
  });

  it('a partial Sicherung (skipped files) is a warning line, not ✓ (CORE-19)', () => {
    renderConsole();
    emitWorkflowFinished('warning', workflowSummary({ partial: true, skipped: 1 }));
    const line = screen.getAllByTestId('log-line')[0]!;
    expect(line).toHaveClass('sv-log-console__line--warning');
    expect(line.textContent).toContain('⚠');
    expect(line.textContent).not.toContain('✓');
  });

  // Review 2026-11-12 #45: a Sicherung the user stopped logged a red error.
  it('a cancelled Sicherung is a warning line "Cancelled", not an error', () => {
    renderConsole();
    emitWorkflowFinished('cancelled', workflowSummary({ success: false, errors: 1 }));
    const line = screen.getAllByTestId('log-line')[0]!;
    expect(line).toHaveClass('sv-log-console__line--warning');
    expect(line.textContent).toContain('⚠');
    expect(line.textContent).toContain('Cancelled');
    expect(screen.queryAllByTestId('log-line').some((l) => l.textContent?.includes('✗'))).toBe(
      false,
    );
  });

  it('prints one end line per Sicherung, also when run:summary came first', () => {
    renderConsole();
    const summary = workflowSummary({ success: false, errors: 1 });
    socket.emit({ type: 'run:summary', payload: summary });
    emitWorkflowFinished('error', summary);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain('✗');
  });

  it('throttles job:progress events by currentFile', () => {
    renderConsole();
    const payload = {
      runId: 'run-1',
      currentFile: 'file-a.txt',
      filesTotal: 100,
      filesCopied: 10,
      bytesTotal: 1000,
      bytesCopied: 100,
      bytesPerSecond: 0,
    };
    socket.emit({ type: 'job:progress', payload });
    const after = lines().length;
    socket.emit({ type: 'job:progress', payload: { ...payload, filesCopied: 11 } });
    expect(lines().length).toBe(after);
  });

  it('unsubscribes on unmount', () => {
    const { unmount } = renderConsole();
    expect(socket.listenerCount()).toBe(1);
    unmount();
    expect(socket.listenerCount()).toBe(0);
  });
});

// Review 2026-11-12 #130: a window hidden in the tray renders and lays out
// nothing; what came in shows, complete, once the window is visible again.
describe('LogConsole — hidden window', () => {
  let visibility: DocumentVisibilityState = 'visible';
  const setVisibility = (value: DocumentVisibilityState): void => {
    visibility = value;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
  };

  beforeEach(async () => {
    socket = createFakeWebSocket();
    await i18n.changeLanguage('en');
    visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(document, 'visibilityState');
  });

  it('keeps the lines while hidden and shows them all once visible', () => {
    renderConsole();
    setVisibility('hidden');
    const el = screen.getByTestId('log-console');
    let scrolls = 0;
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get: () => 0,
      set: () => {
        scrolls++;
      },
    });
    socket.emit(
      { type: 'job:started', payload: { runId: 'run-1', jobId: 'job-1' } },
      { type: 'job:finished', payload: { runId: 'run-1', jobId: 'job-1', status: 'success' } },
    );
    expect(lines()).toHaveLength(0);
    expect(scrolls).toBe(0);

    setVisibility('visible');
    expect(lines()).toHaveLength(2);
    expect(lines()[0]).toContain('Test Backup');
    expect(scrolls).toBeGreaterThan(0);
  });
});
