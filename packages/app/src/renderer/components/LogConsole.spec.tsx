// ---------------------------------------------------------------------------
// SyncVault — LogConsole unit tests
// ---------------------------------------------------------------------------

import { render, screen } from '@testing-library/react';
import { describe, it, expect, beforeEach } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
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

  it('names workflow (Sicherung) runs instead of "Unknown" (APP-15)', () => {
    renderConsole();
    socket.emit({
      type: 'run:summary',
      payload: {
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
      },
    });
    expect(lines()[0]).toContain('Fotos sichern');
    expect(lines()[0]).not.toContain('Unknown');
  });

  it('a partial Sicherung (skipped files) is a warning line, not ✓ (CORE-19)', () => {
    renderConsole();
    socket.emit({
      type: 'run:summary',
      payload: {
        runId: 'wf-run-2',
        workflowId: 'wf-1',
        success: true,
        partial: true,
        durationMs: 1,
        filesScanned: 3,
        filesCopied: 2,
        bytesTransferred: 1,
        errors: 0,
        skipped: 1,
        stepResults: [],
        throughputBytes: 0,
      },
    });
    const line = screen.getAllByTestId('log-line')[0]!;
    expect(line).toHaveClass('sv-log-console__line--warning');
    expect(line.textContent).toContain('⚠');
    expect(line.textContent).not.toContain('✓');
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
