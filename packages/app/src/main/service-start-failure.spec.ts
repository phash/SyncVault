// ---------------------------------------------------------------------------
// SyncVault — telling the user that the service did not start
// ---------------------------------------------------------------------------
// Review 2026-11-12 #61: `dialog.showErrorBox` is synchronous and parentless.
// Until it was dismissed the main process answered no IPC call (the renderer
// could not show its own failure screen, the tray and title bar were dead),
// and on a start in the tray the box stood alone, or behind the window.
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { reportServiceStartFailure, type StartFailureDeps } from './service-start-failure.js';

interface FakeWindow {
  isDestroyed: () => boolean;
}

function makeDeps(over: Partial<StartFailureDeps<FakeWindow>> = {}) {
  const order: string[] = [];
  const window: FakeWindow = { isDestroyed: () => false };
  const deps: StartFailureDeps<FakeWindow> = {
    getWindow: () => window,
    revealWindow: vi.fn(() => {
      order.push('reveal');
    }),
    showMessageBox: vi.fn(() => {
      order.push('dialog');
      return new Promise<unknown>(() => undefined);
    }),
    translate: (key, vars) => `${key}${vars ? ` ${JSON.stringify(vars)}` : ''}`,
    logPath: 'C:\\Users\\x\\service-error.log',
    logError: vi.fn(),
    ...over,
  };
  return { deps, order, window };
}

describe('reportServiceStartFailure', () => {
  it('does nothing for a successful start', () => {
    const { deps } = makeDeps();
    reportServiceStartFailure({ success: true }, deps);
    expect(deps.showMessageBox).not.toHaveBeenCalled();
    expect(deps.revealWindow).not.toHaveBeenCalled();
  });

  it('reveals the window first, then shows the box attached to it', () => {
    const { deps, order, window } = makeDeps();
    reportServiceStartFailure({ success: false, error: 'X' }, deps);
    expect(order).toEqual(['reveal', 'dialog']);
    const [parent, options] = vi.mocked(deps.showMessageBox).mock.calls[0]!;
    expect(parent).toBe(window);
    expect(options.type).toBe('error');
    expect(options.message).toContain('X');
    expect(options.message).toContain('service-error.log');
    expect(options.buttons).toEqual(['common.ok']);
  });

  it('returns while the box is still open — the main process keeps serving IPC', () => {
    const { deps } = makeDeps();
    // The fake dialog never resolves; a blocking implementation would hang here.
    expect(reportServiceStartFailure({ success: false, error: 'X' }, deps)).toBeUndefined();
    expect(deps.showMessageBox).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no window', (): null => null],
    ['a destroyed window', (): FakeWindow => ({ isDestroyed: () => true })],
  ])('shows the box on its own with %s', (_name, getWindow) => {
    const { deps } = makeDeps({ getWindow });
    expect(() => reportServiceStartFailure({ success: false }, deps)).not.toThrow();
    expect(deps.revealWindow).not.toHaveBeenCalled();
    const [parent, options] = vi.mocked(deps.showMessageBox).mock.calls[0]!;
    expect(parent).toBeNull();
    expect(options.message).toContain('common.unknownError');
  });

  it('logs a dialog that fails instead of leaving an unhandled rejection', async () => {
    const boom = new Error('headless');
    const { deps } = makeDeps({ showMessageBox: vi.fn(() => Promise.reject(boom)) });
    reportServiceStartFailure({ success: false, error: 'X' }, deps);
    await Promise.resolve();
    await Promise.resolve();
    expect(deps.logError).toHaveBeenCalledWith(expect.any(String), boom);
  });

  it('logs a dialog that throws', () => {
    const boom = new Error('no display');
    const { deps } = makeDeps({
      showMessageBox: vi.fn(() => {
        throw boom;
      }),
    });
    expect(() => reportServiceStartFailure({ success: false }, deps)).not.toThrow();
    expect(deps.logError).toHaveBeenCalledWith(expect.any(String), boom);
  });
});

describe('electron-main', () => {
  it('never calls the blocking showErrorBox', () => {
    const source = readFileSync(path.join(__dirname, 'electron-main.ts'), 'utf8');
    expect(source).not.toMatch(/showErrorBox\s*\(/);
  });
});
