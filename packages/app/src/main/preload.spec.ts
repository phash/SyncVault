// ---------------------------------------------------------------------------
// SyncVault — preload bridge tests (APP-21)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';

const ipc = vi.hoisted(() => {
  const listeners = new Map<string, Set<(event: unknown, ...args: unknown[]) => void>>();
  const exposed: { value: unknown } = { value: null };
  return {
    listeners,
    on: vi.fn((ch: string, fn: (event: unknown, ...args: unknown[]) => void) => {
      if (!listeners.has(ch)) listeners.set(ch, new Set());
      listeners.get(ch)!.add(fn);
    }),
    removeListener: vi.fn((ch: string, fn: (event: unknown, ...args: unknown[]) => void) => {
      listeners.get(ch)?.delete(fn);
    }),
    removeAllListeners: vi.fn((ch: string) => listeners.delete(ch)),
    invoke: vi.fn(),
    exposed,
  };
});

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_key: string, api: unknown) => {
      ipc.exposed.value = api;
    },
  },
  ipcRenderer: ipc,
}));

interface UpdateBridge {
  onAvailable: (cb: (info: { version: string; releaseDate?: string }) => void) => () => void;
  onBackupFailed: (cb: (info: { version?: string; message?: string }) => void) => () => void;
}

function emit(channel: string, ...args: unknown[]): void {
  for (const fn of ipc.listeners.get(channel) ?? []) fn({}, ...args);
}

describe('preload update subscriptions (APP-21)', () => {
  let update: UpdateBridge;

  beforeEach(async () => {
    ipc.listeners.clear();
    vi.resetModules();
    await import('./preload.js');
    update = (ipc.exposed.value as { update: UpdateBridge }).update;
  });

  it('onAvailable delivers the payload and unsubscribes only its own listener', () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = update.onAvailable(a);
    update.onAvailable(b);
    emit('update:available', { version: '1.2.3', releaseDate: '2026-10-01' });
    expect(a).toHaveBeenCalledWith({ version: '1.2.3', releaseDate: '2026-10-01' });

    offA();
    emit('update:available', { version: '1.2.4' });
    expect(a).toHaveBeenCalledTimes(1);
    // The Update page's own listener must survive an app-level unsubscribe.
    expect(b).toHaveBeenCalledTimes(2);
  });

  it('onBackupFailed delivers the payload (or an empty object for old senders)', () => {
    const cb = vi.fn();
    update.onBackupFailed(cb);
    emit('update:backup-failed', { version: '2.0.0', message: 'disk full' });
    emit('update:backup-failed');
    expect(cb).toHaveBeenNthCalledWith(1, { version: '2.0.0', message: 'disk full' });
    expect(cb).toHaveBeenNthCalledWith(2, {});
  });
});
