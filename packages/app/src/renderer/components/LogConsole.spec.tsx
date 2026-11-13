// ---------------------------------------------------------------------------
// SyncVault — LogConsole unit tests
// ---------------------------------------------------------------------------

import { act, render, screen } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import type { RunSummaryEvent } from '@syncvault/core';
import { bufferHiddenLine, LogConsole, type LogEntry } from './LogConsole.js';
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

function renderConsole(names: ReadonlyMap<string, string> = NAMES, maxLines?: number) {
  return render(
    <I18nextProvider i18n={i18n}>
      <FakeWebSocketProvider socket={socket}>
        <LogConsole names={names} maxLines={maxLines} />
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

// #130 follow-up: a large sync while the window sits in the tray kept one
// entry per file for as long as it stayed hidden.
describe('bufferHiddenLine', () => {
  const line = (id: number, type: LogEntry['type'] = 'job:progress'): LogEntry => ({
    id,
    type,
    message: `line ${id}`,
    level: 'info',
    timestamp: id,
  });

  it('never holds more than twice maxLines, and keeps the newest and the start lines', () => {
    let pending: LogEntry[] = [line(0, 'job:started')];
    for (let i = 1; i <= 10_000; i++) {
      pending = bufferHiddenLine(pending, line(i), 100);
      expect(pending.length).toBeLessThanOrEqual(200);
    }
    expect(pending.at(-1)?.id).toBe(10_000);
    expect(pending[0]?.type).toBe('job:started');
  });
});

// Review 2026-11-12 #27: parallel runs no longer flood the console with one
// line per file, the start/end/error lines outlive the per-file lines, and a
// user who scrolled up stays where they are.
describe('LogConsole — parallel runs (#27)', () => {
  const T0 = 1_760_000_000_000;
  function progress(runId: string, file: string): Parameters<FakeWebSocket['emit']>[0] {
    return {
      type: 'job:progress',
      payload: {
        runId,
        currentFile: file,
        filesTotal: 100,
        filesCopied: 1,
        bytesTotal: 1000,
        bytesCopied: 10,
        bytesPerSecond: 0,
      },
    };
  }

  beforeEach(async () => {
    socket = createFakeWebSocket();
    await i18n.changeLanguage('en');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
  });
  afterEach(() => vi.useRealTimers());

  it('logs at most one progress line per run and second', () => {
    renderConsole();
    for (let i = 0; i < 20; i++) {
      vi.setSystemTime(T0 + i * 25);
      socket.emit(progress(i % 2 === 0 ? 'run-a' : 'run-b', `file-${i}.txt`));
    }
    expect(lines()).toHaveLength(2);
    vi.setSystemTime(T0 + 1_500);
    socket.emit(progress('run-a', 'later.txt'));
    expect(lines()).toHaveLength(3);
  });

  it('two runs alternating between the same two files log each once', () => {
    renderConsole();
    socket.emit(progress('run-a', 'file1'), progress('run-b', 'file2'));
    vi.setSystemTime(T0 + 2_000);
    socket.emit(progress('run-a', 'file1'), progress('run-b', 'file2'));
    expect(lines()).toHaveLength(2);
  });

  it('a full console drops progress lines before an error line', () => {
    renderConsole(NAMES, 10);
    socket.emit({
      type: 'job:error',
      payload: { runId: 'run-x', jobId: 'job-1', error: 'Disk full' },
    });
    for (let i = 0; i < 50; i++) {
      vi.setSystemTime(T0 + (i + 1) * 1_000);
      socket.emit(progress(`run-${i % 3}`, `f-${i}`));
    }
    expect(lines()).toHaveLength(10);
    expect(document.querySelector('.sv-log-console__line--error')).not.toBeNull();
  });

  it('follows new lines only while the view is at the bottom', () => {
    renderConsole();
    const el = screen.getByTestId('log-console');
    let top = 0;
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 1000 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 240 });
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        top = v;
      },
    });
    // Scrolled up: stays put.
    top = 0;
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });
    socket.emit({ type: 'job:started', payload: { runId: 'run-1', jobId: 'job-1' } });
    expect(top).toBe(0);
    // Back at the bottom: follows again.
    top = 760;
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });
    socket.emit({ type: 'job:started', payload: { runId: 'run-2', jobId: 'job-1' } });
    expect(top).toBe(1000);
  });
});

// Review 2026-11-12 #66: a screen reader hears starts, ends and errors —
// not every copied file path.
describe('LogConsole — what a screen reader hears (#66)', () => {
  beforeEach(async () => {
    socket = createFakeWebSocket();
    await i18n.changeLanguage('en');
  });

  function announced(): string {
    return screen.getByTestId('log-console-announce').textContent ?? '';
  }

  it('the visual console is not a live region; progress paths are never announced', () => {
    renderConsole();
    socket.emit({ type: 'job:started', payload: { runId: 'run-1', jobId: 'job-1' } });
    socket.emit({
      type: 'job:progress',
      payload: {
        runId: 'run-1',
        currentFile: 'D:\\praxisdaten\\Befund_0012.pdf',
        filesTotal: 5000,
        filesCopied: 12,
        bytesTotal: 1000,
        bytesCopied: 10,
        bytesPerSecond: 0,
      },
    });
    expect(screen.getByTestId('log-console')).toHaveAttribute('aria-live', 'off');
    expect(lines().some((l) => l.includes('Befund_0012.pdf'))).toBe(true);
    for (const region of document.querySelectorAll(
      '[aria-live="polite"], [aria-live="assertive"]',
    )) {
      expect(region.textContent).not.toContain('Befund_0012.pdf');
    }
    expect(announced()).toContain('Test Backup');
  });

  it('announces the end and the error of a run', () => {
    renderConsole();
    socket.emit({
      type: 'job:finished',
      payload: { runId: 'run-1', jobId: 'job-1', status: 'success' },
    });
    expect(announced()).toContain('Test Backup');
    socket.emit({
      type: 'job:error',
      payload: { runId: 'run-2', jobId: 'job-1', error: 'Connection refused' },
    });
    expect(announced()).toContain('Connection refused');
  });
});
