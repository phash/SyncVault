// ---------------------------------------------------------------------------
// SyncVault — renderer recovery (Review 2026-11-12 #18, #27)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { MAIN_LOCALES, setMainLocaleProvider } from './main-i18n.js';
import {
  createRendererRecovery,
  recoveryChoiceFor,
  recoveryDialogFor,
  type RendererRecovery,
  type RecoveryChoice,
  type RecoveryKind,
  type RendererRecoveryDeps,
} from './renderer-recovery.js';

interface Harness {
  recovery: RendererRecovery;
  deps: { [K in keyof RendererRecoveryDeps]: Mock<RendererRecoveryDeps[K]> };
  state: { quitting: boolean; visible: boolean; now: number; answer: RecoveryChoice };
  asked: RecoveryKind[];
  signals: AbortSignal[];
  gone: (reason?: string) => void;
  loadFailed: (code?: number, isMainFrame?: boolean) => void;
}

function harness(): Harness {
  const state: Harness['state'] = { quitting: false, visible: true, now: 0, answer: 'reload' };
  const asked: RecoveryKind[] = [];
  const signals: AbortSignal[] = [];
  const deps: Harness['deps'] = {
    log: vi.fn<RendererRecoveryDeps['log']>(),
    reload: vi.fn<RendererRecoveryDeps['reload']>(),
    killRenderer: vi.fn<RendererRecoveryDeps['killRenderer']>(),
    isQuitting: vi.fn<RendererRecoveryDeps['isQuitting']>(() => state.quitting),
    isWindowVisible: vi.fn<RendererRecoveryDeps['isWindowVisible']>(() => state.visible),
    ask: vi.fn<RendererRecoveryDeps['ask']>((kind, signal) => {
      asked.push(kind);
      signals.push(signal);
      return Promise.resolve(state.answer);
    }),
    quit: vi.fn<RendererRecoveryDeps['quit']>(),
    now: vi.fn<RendererRecoveryDeps['now']>(() => state.now),
  };
  const recovery = createRendererRecovery(deps);
  return {
    recovery,
    deps,
    state,
    asked,
    signals,
    gone: (reason = 'crashed') => recovery.onGone({ reason, exitCode: 5 }),
    loadFailed: (code = -6, isMainFrame = true) =>
      recovery.onLoadFailed(code, 'ERR_FILE_NOT_FOUND', 'file:///app/index.html', isMainFrame),
  };
}

describe('createRendererRecovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('the renderer process is gone', () => {
    it('loads the window again and writes the reason to the log', () => {
      const h = harness();
      h.gone('oom');

      expect(h.deps.reload).toHaveBeenCalledTimes(1);
      expect(h.deps.log).toHaveBeenCalledWith(
        'Renderer gone',
        expect.stringContaining('reason=oom'),
      );
      expect(h.asked).toEqual([]);
    });

    it('does nothing for a clean exit or while the app is quitting', () => {
      const h = harness();
      h.gone('clean-exit');
      h.state.quitting = true;
      h.gone('crashed');

      expect(h.deps.reload).not.toHaveBeenCalled();
      expect(h.asked).toEqual([]);
    });

    it('stops reloading after three attempts within a minute and asks instead', async () => {
      const h = harness();
      h.state.answer = 'quit';
      for (let i = 0; i < 3; i++) {
        h.state.now += 5_000;
        h.gone();
      }
      expect(h.deps.reload).toHaveBeenCalledTimes(3);

      h.state.now += 5_000;
      h.gone();
      await vi.advanceTimersByTimeAsync(0);

      expect(h.deps.reload).toHaveBeenCalledTimes(3);
      expect(h.asked).toEqual(['failed']);
      expect(h.deps.quit).toHaveBeenCalledTimes(1);
    });

    it('"reload" in that dialog loads once more', async () => {
      const h = harness();
      for (let i = 0; i < 4; i++) h.gone();
      await vi.advanceTimersByTimeAsync(0);

      expect(h.asked).toEqual(['failed']);
      expect(h.deps.reload).toHaveBeenCalledTimes(4);
      expect(h.deps.quit).not.toHaveBeenCalled();
    });

    it('keeps reloading by itself when the crashes are more than a minute apart', () => {
      const h = harness();
      for (let i = 0; i < 6; i++) {
        h.state.now += 61_000;
        h.gone();
      }
      expect(h.deps.reload).toHaveBeenCalledTimes(6);
      expect(h.asked).toEqual([]);
    });

    it('shows only one dialog at a time', async () => {
      const h = harness();
      let answer: (choice: RecoveryChoice) => void = () => undefined;
      h.deps.ask.mockImplementation(
        (kind: RecoveryKind) =>
          new Promise<RecoveryChoice>((resolve) => {
            h.asked.push(kind);
            answer = resolve;
          }),
      );
      for (let i = 0; i < 6; i++) h.gone();
      expect(h.asked).toEqual(['failed']);

      answer('reload');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.deps.reload).toHaveBeenCalledTimes(4);
    });

    // A start in the tray: no dialog out of nowhere. The window is loaded
    // again the moment the user opens it.
    it('never asks while the window is hidden, and reloads when it is shown', async () => {
      const h = harness();
      h.state.visible = false;
      for (let i = 0; i < 5; i++) h.gone();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.asked).toEqual([]);
      expect(h.deps.reload).toHaveBeenCalledTimes(3);

      h.state.visible = true;
      h.recovery.onShow();

      expect(h.deps.reload).toHaveBeenCalledTimes(4);
      expect(h.asked).toEqual([]);
    });

    // "Abbrechen" leaves a dead window behind: opening it the next time
    // must not show the same dark rectangle again.
    it('after "wait" the window is loaded again the next time it is shown', async () => {
      const h = harness();
      h.state.answer = 'wait';
      for (let i = 0; i < 4; i++) h.gone();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.deps.reload).toHaveBeenCalledTimes(3);

      h.recovery.onShow();
      expect(h.deps.reload).toHaveBeenCalledTimes(4);
    });

    it('showing a healthy window does not reload it', () => {
      const h = harness();
      h.recovery.onShow();
      expect(h.deps.reload).not.toHaveBeenCalled();
    });
  });

  describe('the page fails to load', () => {
    it('ignores sub-frames and aborted loads', async () => {
      const h = harness();
      h.loadFailed(-6, false);
      h.loadFailed(-3, true);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(h.deps.reload).not.toHaveBeenCalled();
      expect(h.deps.log).not.toHaveBeenCalled();
    });

    it('logs it and loads again after a short pause', async () => {
      const h = harness();
      h.loadFailed();
      expect(h.deps.log).toHaveBeenCalledWith(
        'Renderer load failed',
        expect.stringContaining('ERR_FILE_NOT_FOUND'),
      );
      expect(h.deps.reload).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(500);
      expect(h.deps.reload).toHaveBeenCalledTimes(1);
    });

    it('asks after the attempts are used up', async () => {
      const h = harness();
      h.state.answer = 'quit';
      for (let i = 0; i < 4; i++) {
        h.loadFailed();
        await vi.advanceTimersByTimeAsync(500);
      }
      expect(h.deps.reload).toHaveBeenCalledTimes(3);
      expect(h.asked).toEqual(['failed']);
      expect(h.deps.quit).toHaveBeenCalledTimes(1);
    });

    it('does not load again when the app started quitting during the pause', async () => {
      const h = harness();
      h.loadFailed();
      h.state.quitting = true;
      await vi.advanceTimersByTimeAsync(500);
      expect(h.deps.reload).not.toHaveBeenCalled();
    });
  });

  describe('the window hangs', () => {
    it('logs it and offers to wait or reload; "reload" ends the hung process', async () => {
      const h = harness();
      h.recovery.onUnresponsive();
      await vi.advanceTimersByTimeAsync(0);

      expect(h.deps.log).toHaveBeenCalledWith('Renderer unresponsive', expect.any(String));
      expect(h.asked).toEqual(['unresponsive']);
      // The process is killed; "gone" then loads the window again.
      expect(h.deps.killRenderer).toHaveBeenCalledTimes(1);
      h.gone('killed');
      expect(h.deps.reload).toHaveBeenCalledTimes(1);
    });

    it('"wait" leaves the window alone', async () => {
      const h = harness();
      h.state.answer = 'wait';
      h.recovery.onUnresponsive();
      await vi.advanceTimersByTimeAsync(0);

      expect(h.deps.killRenderer).not.toHaveBeenCalled();
      expect(h.deps.reload).not.toHaveBeenCalled();
    });

    it('only logs while the window is hidden', async () => {
      const h = harness();
      h.state.visible = false;
      h.recovery.onUnresponsive();
      await vi.advanceTimersByTimeAsync(0);

      expect(h.deps.log).toHaveBeenCalledWith('Renderer unresponsive', expect.any(String));
      expect(h.asked).toEqual([]);
    });

    it('takes the dialog away when the window answers again', async () => {
      const h = harness();
      h.deps.ask.mockImplementation(
        (kind: RecoveryKind, signal: AbortSignal) =>
          new Promise<RecoveryChoice>((resolve) => {
            h.asked.push(kind);
            signal.addEventListener('abort', () => resolve('wait'));
          }),
      );
      h.recovery.onUnresponsive();
      h.recovery.onResponsive();
      await vi.advanceTimersByTimeAsync(0);

      expect(h.deps.log).toHaveBeenCalledWith('Renderer responsive again', expect.any(String));
      expect(h.deps.killRenderer).not.toHaveBeenCalled();

      // The dialog is gone: the next hang may ask again.
      h.recovery.onUnresponsive();
      expect(h.asked).toEqual(['unresponsive', 'unresponsive']);
    });
  });

  it('logs a preload that failed to run', () => {
    const h = harness();
    h.recovery.onPreloadError('/app/preload.js', new Error('boom'));
    expect(h.deps.log).toHaveBeenCalledWith('Preload failed', expect.stringContaining('boom'));
  });
});

describe('the recovery dialog', () => {
  afterEach(() => setMainLocaleProvider(() => 'de'));

  it('a window that does not come back: reload, quit or leave it', () => {
    const options = recoveryDialogFor('failed', 'C:\\data\\service-error.log');
    expect(options.message).toBe('Das Fenster von SyncVault konnte nicht angezeigt werden.');
    expect(options.detail).toContain('C:\\data\\service-error.log');
    expect(options.buttons).toEqual(['Fenster neu laden', 'SyncVault beenden', 'Abbrechen']);
    expect(options.cancelId).toBe(2);

    expect(recoveryChoiceFor('failed', 0)).toBe('reload');
    expect(recoveryChoiceFor('failed', 1)).toBe('quit');
    expect(recoveryChoiceFor('failed', 2)).toBe('wait');
  });

  it('a window that hangs: waiting is the default and what Esc does', () => {
    const options = recoveryDialogFor('unresponsive', 'x');
    expect(options.message).toBe('Das Fenster von SyncVault reagiert nicht.');
    expect(options.buttons).toEqual(['Warten', 'Fenster neu laden']);
    expect(options.defaultId).toBe(0);
    expect(options.cancelId).toBe(0);

    expect(recoveryChoiceFor('unresponsive', 0)).toBe('wait');
    expect(recoveryChoiceFor('unresponsive', 1)).toBe('reload');
  });

  it('is translated in all five languages', () => {
    const messages = MAIN_LOCALES.map((locale) => {
      setMainLocaleProvider(() => locale);
      return recoveryDialogFor('failed', 'x').message;
    });
    expect(new Set(messages).size).toBe(5);
  });
});
