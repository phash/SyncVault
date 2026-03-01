// ---------------------------------------------------------------------------
// SyncVault — LogConsole unit tests
// ---------------------------------------------------------------------------

import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { LogConsole } from './LogConsole.js';
import type { ServiceEvent } from '../hooks/useWebSocket.js';
import type { Job } from '@syncvault/core';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const JOB: Job = {
  id: 'job-1',
  name: 'Test Backup',
  type: 'backup' as never,
  source: { type: 'local', path: '/src' } as never,
  destination: { type: 'local', path: '/dst' } as never,
  triggers: [],
  options: {} as never,
  enabled: true,
  createdAt: Date.now(),
  updatedAt: Date.now(),
};

function renderConsole(lastEvent: ServiceEvent | null = null, jobs: Job[] = [JOB]) {
  return render(
    <I18nextProvider i18n={i18n}>
      <LogConsole lastEvent={lastEvent} jobs={jobs} />
    </I18nextProvider>,
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('LogConsole', () => {
  it('renders empty state when no events', () => {
    renderConsole(null);
    expect(screen.getByTestId('log-empty')).toBeInTheDocument();
  });

  it('renders log console container', () => {
    renderConsole(null);
    expect(screen.getByTestId('log-console')).toBeInTheDocument();
  });

  it('appends a line for job:started event', () => {
    const event: ServiceEvent = {
      type: 'job:started',
      payload: { runId: 'run-1', jobId: 'job-1' },
    };
    const { rerender } = renderConsole(null);
    rerender(
      <I18nextProvider i18n={i18n}>
        <LogConsole lastEvent={event} jobs={[JOB]} />
      </I18nextProvider>,
    );
    const lines = screen.getAllByTestId('log-line');
    expect(lines.length).toBeGreaterThanOrEqual(1);
  });

  it('appends a line for job:error event', () => {
    const event: ServiceEvent = {
      type: 'job:error',
      payload: { runId: 'run-1', jobId: 'job-1', message: 'Connection refused' },
    };
    const { rerender } = renderConsole(null);
    rerender(
      <I18nextProvider i18n={i18n}>
        <LogConsole lastEvent={event} jobs={[JOB]} />
      </I18nextProvider>,
    );
    const lines = screen.getAllByTestId('log-line');
    const errorLine = lines.find((l) => l.classList.contains('sv-log-console__line--error'));
    expect(errorLine).toBeTruthy();
  });

  it('appends a line for job:finished event', () => {
    const event: ServiceEvent = {
      type: 'job:finished',
      payload: { runId: 'run-1', jobId: 'job-1', status: 'success' },
    };
    const { rerender } = renderConsole(null);
    rerender(
      <I18nextProvider i18n={i18n}>
        <LogConsole lastEvent={event} jobs={[JOB]} />
      </I18nextProvider>,
    );
    const lines = screen.getAllByTestId('log-line');
    const successLine = lines.find((l) => l.classList.contains('sv-log-console__line--success'));
    expect(successLine).toBeTruthy();
  });

  it('throttles job:progress events by currentFile', () => {
    const event1: ServiceEvent = {
      type: 'job:progress',
      payload: {
        runId: 'run-1',
        currentFile: 'file-a.txt',
        filesTotal: 100,
        filesCopied: 10,
        bytesTotal: 1000,
        bytesCopied: 100,
      },
    };
    const event2: ServiceEvent = {
      type: 'job:progress',
      payload: {
        ...event1.payload,
        currentFile: 'file-a.txt', // same file
        filesCopied: 11,
      },
    };
    const { rerender } = renderConsole(null);
    rerender(
      <I18nextProvider i18n={i18n}>
        <LogConsole lastEvent={event1} jobs={[JOB]} />
      </I18nextProvider>,
    );
    const linesAfterFirst = screen.getAllByTestId('log-line').length;

    rerender(
      <I18nextProvider i18n={i18n}>
        <LogConsole lastEvent={event2} jobs={[JOB]} />
      </I18nextProvider>,
    );
    // Should NOT add another line for the same file
    expect(screen.getAllByTestId('log-line').length).toBe(linesAfterFirst);
  });

  it('has role="log" on the container', () => {
    renderConsole(null);
    expect(screen.getByTestId('log-console').getAttribute('role')).toBe('log');
  });
});
