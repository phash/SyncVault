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

// Review 2026-10-04: `getHardening`/`harden` were declared in preload.d.ts,
// handled in the main process and called by ServiceHardeningPanel — but never
// exposed here. Component specs stub `window.syncvault`, so nothing noticed,
// and "Dienst härten" never rendered in the real app. Every service method
// the renderer type promises must reach its IPC channel.
describe('preload service bridge', () => {
  const expected: Record<string, string> = {
    getStatus: 'service:status',
    getAuthToken: 'service:authToken',
    getLink: 'service:link',
    pair: 'service:pair',
    grant: 'service:grant',
    getUnreachableFolders: 'service:unreachableFolders',
    recheckUnreachableFolders: 'service:recheckFolders',
    getHardening: 'service:hardening',
    getHardeningOffer: 'service:hardeningOffer',
    getInstallOffer: 'service:installOffer',
    harden: 'service:harden',
    waitReady: 'service:waitReady',
    getStartupPhase: 'service:startupPhase',
    restart: 'service:restart',
  };

  beforeEach(async () => {
    vi.resetModules();
    ipc.invoke.mockReset();
    await import('./preload.js');
  });

  it.each(Object.entries(expected))('service.%s invokes %s', async (method, channel) => {
    const service = (ipc.exposed.value as { service: Record<string, unknown> }).service;
    const fn = service[method];
    expect(typeof fn, `service.${method} is not exposed`).toBe('function');
    await (fn as (...args: unknown[]) => unknown)();
    expect(ipc.invoke).toHaveBeenCalledWith(channel, ...(method === 'grant' ? [undefined] : []));
  });

  it('exposes exactly the methods preload.d.ts declares', async () => {
    const { readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const dts = readFileSync(path.resolve(__dirname, '..', 'types', 'preload.d.ts'), 'utf8');
    const block = /service: \{([\s\S]*?)\n {2}\};/.exec(dts)?.[1] ?? '';
    const declared = [...block.matchAll(/^ {4}(\w+): /gm)].map((m) => m[1]).sort();
    const service = (ipc.exposed.value as { service: Record<string, unknown> }).service;
    expect(Object.keys(service).sort()).toEqual(declared);
  });
});

// Review 2026-11-12 #54: the per-user UI language reaches main (tray,
// dialogs) in service mode.
describe('preload app bridge — UI language', () => {
  beforeEach(async () => {
    vi.resetModules();
    ipc.invoke.mockReset();
    await import('./preload.js');
  });

  it('app.setUiLanguage invokes app:setUiLanguage with the language', async () => {
    const app = (ipc.exposed.value as { app: Record<string, unknown> }).app;
    expect(typeof app['setUiLanguage']).toBe('function');
    await (app['setUiLanguage'] as (l: string) => Promise<void>)('en');
    expect(ipc.invoke).toHaveBeenCalledWith('app:setUiLanguage', 'en');
  });

  it('preload.d.ts declares it', async () => {
    const { readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const dts = readFileSync(path.resolve(__dirname, '..', 'types', 'preload.d.ts'), 'utf8');
    const block = /\n {2}app: \{([\s\S]*?)\n {2}\};/.exec(dts)?.[1] ?? '';
    expect(block).toMatch(/^ {4}setUiLanguage: /m);
  });
});

// H-2 / F4 / F8: main pushes link and folder-scan changes; a component that
// subscribes must be able to unsubscribe ONLY its own listener.
describe('preload service subscriptions', () => {
  interface ServiceSubs {
    onLinkChanged: (cb: (state: string) => void) => () => void;
    onUnreachableFoldersChanged: (cb: (folders: string[]) => void) => () => void;
  }
  let service: ServiceSubs;

  beforeEach(async () => {
    ipc.listeners.clear();
    vi.resetModules();
    await import('./preload.js');
    service = (ipc.exposed.value as { service: ServiceSubs }).service;
  });

  it('onLinkChanged delivers the state and unsubscribes only its own listener', () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = service.onLinkChanged(a);
    service.onLinkChanged(b);
    emit('service:link-changed', 'paired');
    expect(a).toHaveBeenCalledWith('paired');
    offA();
    emit('service:link-changed', 'unreachable');
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenLastCalledWith('unreachable');
  });

  it('onUnreachableFoldersChanged delivers the folder list', () => {
    const cb = vi.fn();
    const off = service.onUnreachableFoldersChanged(cb);
    emit('service:unreachable-folders-changed', ['D:\\Fotos']);
    expect(cb).toHaveBeenCalledWith(['D:\\Fotos']);
    off();
  });

  // Review 2026-11-12 #1: main pushes the result of every service (re)start.
  it('onReady delivers the start result and unsubscribes only its own listener', () => {
    const svc = (
      ipc.exposed.value as {
        service: { onReady: (cb: (r: { success: boolean; error?: string }) => void) => () => void };
      }
    ).service;
    const a = vi.fn();
    const b = vi.fn();
    const offA = svc.onReady(a);
    svc.onReady(b);
    emit('service:ready', { success: true });
    expect(a).toHaveBeenCalledWith({ success: true });
    offA();
    emit('service:ready', { success: false, error: 'x' });
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenLastCalledWith({ success: false, error: 'x' });
  });

  it('accepts the new channels on the generic on() allowlist', () => {
    const api = ipc.exposed.value as { on: (ch: string, cb: () => void) => void };
    api.on('service:link-changed', vi.fn());
    api.on('service:unreachable-folders-changed', vi.fn());
    expect(ipc.listeners.get('service:link-changed')?.size).toBe(1);
    expect(ipc.listeners.get('service:unreachable-folders-changed')?.size).toBe(1);
  });
});

describe('preload app bridge: start in tray', () => {
  beforeEach(async () => {
    vi.resetModules();
    ipc.invoke.mockReset();
    await import('./preload.js');
  });

  it('getStartInTray / setStartInTray reach their channels', async () => {
    const app = (ipc.exposed.value as { app: Record<string, (...a: unknown[]) => unknown> }).app;
    await app['getStartInTray']?.();
    expect(ipc.invoke).toHaveBeenCalledWith('app:getStartInTray');
    await app['setStartInTray']?.(false);
    expect(ipc.invoke).toHaveBeenCalledWith('app:setStartInTray', false);
  });

  it('preload.d.ts declares both methods', async () => {
    const { readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const dts = readFileSync(path.resolve(__dirname, '..', 'types', 'preload.d.ts'), 'utf8');
    const block = /\n {2}app: \{([\s\S]*?)\n {2}\};/.exec(dts)?.[1] ?? '';
    expect(block).toContain('getStartInTray: () => Promise<boolean>;');
    expect(block).toContain('setStartInTray: (enabled: boolean) => Promise<void>;');
  });
});

// Review 2026-11-12 #92: a deep link is fetched, not only pushed.
describe('preload deep-link bridge', () => {
  interface DeepLinkBridge {
    consumePending: () => Promise<unknown>;
    onNavigate: (cb: () => void) => () => void;
  }
  let deepLink: DeepLinkBridge;

  beforeEach(async () => {
    ipc.listeners.clear();
    vi.resetModules();
    ipc.invoke.mockReset();
    await import('./preload.js');
    deepLink = (ipc.exposed.value as { deepLink: DeepLinkBridge }).deepLink;
  });

  it('consumePending reaches its channel', async () => {
    await deepLink.consumePending();
    expect(ipc.invoke).toHaveBeenCalledWith('deep-link:consumePending');
  });

  it('onNavigate unsubscribes only its own listener', () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = deepLink.onNavigate(a);
    deepLink.onNavigate(b);
    emit('deep-link:navigate', { action: 'open/jobs', params: {} });
    offA();
    emit('deep-link:navigate', { action: 'open/jobs', params: {} });
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
  });

  it('preload.d.ts declares both methods', async () => {
    const { readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const dts = readFileSync(path.resolve(__dirname, '..', 'types', 'preload.d.ts'), 'utf8');
    const block = /deepLink: \{([\s\S]*?)\n {2}\};/.exec(dts)?.[1] ?? '';
    expect(block).toMatch(/consumePending: /);
    expect(block).toMatch(/onNavigate: /);
  });
});

// Review 2026-11-12 #78: the folder notice asks main whether the USER sees a
// folder the service cannot (a mapped network drive).
describe('preload fs bridge', () => {
  beforeEach(async () => {
    vi.resetModules();
    ipc.invoke.mockReset();
    await import('./preload.js');
  });

  it('fs.existsForUser invokes fs:existsForUser with the path', async () => {
    const fsBridge = (ipc.exposed.value as { fs?: { existsForUser?: (p: string) => unknown } }).fs;
    expect(typeof fsBridge?.existsForUser).toBe('function');
    await fsBridge?.existsForUser?.('M:\\Sicherung');
    expect(ipc.invoke).toHaveBeenCalledWith('fs:existsForUser', 'M:\\Sicherung');
  });

  it('is declared in preload.d.ts', async () => {
    const { readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const dts = readFileSync(path.resolve(__dirname, '..', 'types', 'preload.d.ts'), 'utf8');
    expect(dts).toMatch(/fs: \{\s*[^}]*existsForUser: \(path: string\) => Promise<boolean>;/);
  });
});

// Review 2026-11-12 #180: the titlebar follows the window's maximized state.
describe('preload window bridge', () => {
  interface WindowBridge {
    isMaximized: () => Promise<boolean>;
    onMaximizedChange: (cb: (maximized: boolean) => void) => () => void;
  }
  let win: WindowBridge;

  beforeEach(async () => {
    ipc.listeners.clear();
    vi.resetModules();
    await import('./preload.js');
    win = (ipc.exposed.value as { window: WindowBridge }).window;
  });

  it('onMaximizedChange delivers the state and unsubscribes only its own listener', () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = win.onMaximizedChange(a);
    win.onMaximizedChange(b);
    emit('window:maximized-changed', true);
    expect(a).toHaveBeenCalledWith(true);
    offA();
    emit('window:maximized-changed', false);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenLastCalledWith(false);
  });

  it('preload.d.ts declares every window method', async () => {
    const { readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const dts = readFileSync(path.resolve(__dirname, '..', 'types', 'preload.d.ts'), 'utf8');
    const block = /\n {2}window: \{([\s\S]*?)\n {2}\};/.exec(dts)?.[1] ?? '';
    const declared = [...block.matchAll(/^ {4}(\w+): /gm)].map((m) => m[1]).sort();
    expect(Object.keys(win).sort()).toEqual(declared);
  });
});

// Review 2026-11-12 #153
describe('preload update auto-check bridge', () => {
  it('maps getAutoCheck / setAutoCheck to their IPC channels', async () => {
    vi.resetModules();
    await import('./preload.js');
    const update = (
      ipc.exposed.value as {
        update: { getAutoCheck: () => unknown; setAutoCheck: (v: boolean) => unknown };
      }
    ).update;
    void update.getAutoCheck();
    expect(ipc.invoke).toHaveBeenLastCalledWith('update:getAutoCheck');
    void update.setAutoCheck(false);
    expect(ipc.invoke).toHaveBeenLastCalledWith('update:setAutoCheck', false);
  });
});

// 0.11.2: "Fehler an den Entwickler schicken". Component specs stub the
// bridge, so a method missing here would never surface there.
describe('preload report bridge', () => {
  const INPUT = { description: 'Das Update bricht ab.', includedIds: ['meta'] };

  beforeEach(async () => {
    vi.resetModules();
    ipc.invoke.mockReset();
    await import('./preload.js');
  });

  it.each([
    ['collect', 'report:collect', []],
    ['preview', 'report:preview', [INPUT]],
    ['send', 'report:send', [INPUT]],
    ['save', 'report:save', [INPUT]],
  ] as const)('report.%s invokes %s', async (method, channel, args) => {
    const report = (ipc.exposed.value as { report?: Record<string, unknown> }).report;
    const fn = report?.[method];
    expect(typeof fn, `report.${method} is not exposed`).toBe('function');
    await (fn as (...a: unknown[]) => unknown)(...args);
    expect(ipc.invoke).toHaveBeenCalledWith(channel, ...args);
  });

  it('exposes exactly the methods preload.d.ts declares', async () => {
    const { readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const dts = readFileSync(path.resolve(__dirname, '..', 'types', 'preload.d.ts'), 'utf8');
    const block = /\n {2}report: \{([\s\S]*?)\n {2}\};/.exec(dts)?.[1] ?? '';
    const declared = [...block.matchAll(/^ {4}(\w+): /gm)].map((m) => m[1]).sort();
    const report = (ipc.exposed.value as { report?: Record<string, unknown> }).report ?? {};
    expect(declared).toEqual(['collect', 'preview', 'save', 'send']);
    expect(Object.keys(report).sort()).toEqual(declared);
  });
});
