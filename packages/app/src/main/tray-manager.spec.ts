// ---------------------------------------------------------------------------
// SyncVault — TrayManager tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setMainLocaleProvider } from './main-i18n.js';

// Hoist mock instance methods so they're accessible in both factory and tests
const mockTrayMethods = vi.hoisted(() => ({
  setToolTip: vi.fn(),
  setContextMenu: vi.fn(),
  setImage: vi.fn(),
  on: vi.fn(),
  destroy: vi.fn(),
}));

vi.mock('electron', () => ({
  Tray: vi.fn(function TrayMock(this: object) {
    Object.assign(this, mockTrayMethods);
  }),
  Menu: {
    buildFromTemplate: vi.fn(() => ({})),
  },
  nativeImage: {
    createFromPath: vi.fn(() => ({})),
  },
}));

// ---------------------------------------------------------------------------
// Shared mock window
// ---------------------------------------------------------------------------

const mockWindow = {
  isVisible: vi.fn(),
  isMinimized: vi.fn(),
  restore: vi.fn(),
  hide: vi.fn(),
  show: vi.fn(),
  focus: vi.fn(),
  destroy: vi.fn(),
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('TrayManager', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockWindow.isVisible.mockReturnValue(true);
    mockWindow.isMinimized.mockReturnValue(false);
    // APP-29: labels are localized; most tests assert the English table.
    setMainLocaleProvider(() => 'en');
  });

  afterEach(() => {
    setMainLocaleProvider(() => 'de');
  });

  it('labels the menu in the app language (APP-29)', async () => {
    setMainLocaleProvider(() => 'de');
    const { Menu } = await import('electron');
    const { TrayManager } = await import('./tray-manager.js');
    new TrayManager().create(mockWindow as never);
    type MenuItem = { label?: string };
    const template = vi.mocked(Menu.buildFromTemplate).mock.calls[0]![0] as MenuItem[];
    const labels = template.map((i) => i.label);
    expect(labels).toContain('Beenden');
    expect(labels).toContain('Status: Bereit');
    expect(mockTrayMethods.setToolTip).toHaveBeenCalledWith('SyncVault – Bereit');
  });

  it('context menu Quit runs the injected quit handler (APP-30)', async () => {
    const { Menu } = await import('electron');
    const { TrayManager } = await import('./tray-manager.js');
    const onQuit = vi.fn();
    new TrayManager({ onQuit }).create(mockWindow as never);
    type MenuItem = { label?: string; click?: () => void };
    const template = vi.mocked(Menu.buildFromTemplate).mock.calls[0]![0] as MenuItem[];
    template.find((item) => item.label === 'Quit')!.click!();
    expect(onQuit).toHaveBeenCalled();
    expect(mockWindow.destroy).not.toHaveBeenCalled();
  });

  it('should be importable and constructable', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    expect(manager).toBeInstanceOf(TrayManager);
  });

  it('should create a tray icon with a BrowserWindow', async () => {
    const { Tray } = await import('electron');
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    manager.create(mockWindow as never);
    expect(Tray).toHaveBeenCalled();
  });

  it('should set idle tooltip on create', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    manager.create(mockWindow as never);
    expect(mockTrayMethods.setToolTip).toHaveBeenCalledWith('SyncVault – Idle');
  });

  it('should register a double-click handler', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    manager.create(mockWindow as never);
    expect(mockTrayMethods.on).toHaveBeenCalledWith('double-click', expect.any(Function));
  });

  it('double-click focuses window when it is visible', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    mockWindow.isVisible.mockReturnValue(true);
    manager.create(mockWindow as never);

    const call = mockTrayMethods.on.mock.calls.find((c) => c[0] === 'double-click');
    const handler = call![1] as () => void;
    handler();

    expect(mockWindow.focus).toHaveBeenCalled();
    expect(mockWindow.show).not.toHaveBeenCalled();
  });

  it('double-click shows and focuses window when it is hidden', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    mockWindow.isVisible.mockReturnValue(false);
    manager.create(mockWindow as never);

    const call = mockTrayMethods.on.mock.calls.find((c) => c[0] === 'double-click');
    const handler = call![1] as () => void;
    handler();

    expect(mockWindow.show).toHaveBeenCalled();
    expect(mockWindow.focus).toHaveBeenCalled();
  });

  it('a single click opens the window, as the settings hint promises', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    mockWindow.isVisible.mockReturnValue(false);
    new TrayManager().create(mockWindow as never);

    const call = mockTrayMethods.on.mock.calls.find((c) => c[0] === 'click');
    expect(call).toBeDefined();
    (call![1] as () => void)();

    expect(mockWindow.show).toHaveBeenCalled();
    expect(mockWindow.focus).toHaveBeenCalled();
  });

  it('a single click on a visible window never hides it', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    mockWindow.isVisible.mockReturnValue(true);
    new TrayManager().create(mockWindow as never);

    const call = mockTrayMethods.on.mock.calls.find((c) => c[0] === 'click');
    (call![1] as () => void)();

    expect(mockWindow.hide).not.toHaveBeenCalled();
    expect(mockWindow.focus).toHaveBeenCalled();
  });

  it.each(['click', 'double-click'])(
    '%s restores a window that was minimized to the tray',
    async (event) => {
      const { TrayManager } = await import('./tray-manager.js');
      // Minimize hides the window (electron-main) but it stays minimized:
      // show() alone brings back a minimized window the user cannot see.
      mockWindow.isVisible.mockReturnValue(false);
      mockWindow.isMinimized.mockReturnValue(true);
      new TrayManager().create(mockWindow as never);

      const call = mockTrayMethods.on.mock.calls.find((c) => c[0] === event);
      (call![1] as () => void)();

      expect(mockWindow.restore).toHaveBeenCalled();
      expect(mockWindow.focus).toHaveBeenCalled();
    },
  );

  it('context menu Show/Hide restores a minimized window instead of hiding it', async () => {
    const { Menu } = await import('electron');
    const { TrayManager } = await import('./tray-manager.js');
    mockWindow.isVisible.mockReturnValue(true);
    mockWindow.isMinimized.mockReturnValue(true);
    new TrayManager().create(mockWindow as never);

    type MenuItem = { label?: string; click?: () => void };
    const template = vi.mocked(Menu.buildFromTemplate).mock.calls[0]![0] as MenuItem[];
    template.find((item) => item.label === 'Show / Hide')!.click!();

    expect(mockWindow.hide).not.toHaveBeenCalled();
    expect(mockWindow.restore).toHaveBeenCalled();
    expect(mockWindow.focus).toHaveBeenCalled();
  });

  it('should build a context menu on create', async () => {
    const { Menu } = await import('electron');
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    manager.create(mockWindow as never);
    expect(Menu.buildFromTemplate).toHaveBeenCalled();
  });

  it('context menu Show/Hide click hides window when visible', async () => {
    const { Menu } = await import('electron');
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    mockWindow.isVisible.mockReturnValue(true);
    manager.create(mockWindow as never);

    type MenuItem = { label?: string; click?: () => void; type?: string };
    const template = vi.mocked(Menu.buildFromTemplate).mock.calls[0]![0] as MenuItem[];
    template.find((item) => item.label === 'Show / Hide')!.click!();

    expect(mockWindow.hide).toHaveBeenCalled();
    expect(mockWindow.show).not.toHaveBeenCalled();
  });

  it('context menu Show/Hide click shows window when hidden', async () => {
    const { Menu } = await import('electron');
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    mockWindow.isVisible.mockReturnValue(false);
    manager.create(mockWindow as never);

    type MenuItem = { label?: string; click?: () => void; type?: string };
    const template = vi.mocked(Menu.buildFromTemplate).mock.calls[0]![0] as MenuItem[];
    template.find((item) => item.label === 'Show / Hide')!.click!();

    expect(mockWindow.show).toHaveBeenCalled();
    expect(mockWindow.focus).toHaveBeenCalled();
  });

  it('context menu Quit click destroys the window when no quit handler is injected', async () => {
    const { Menu } = await import('electron');
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    manager.create(mockWindow as never);

    type MenuItem = { label?: string; click?: () => void; type?: string };
    const template = vi.mocked(Menu.buildFromTemplate).mock.calls[0]![0] as MenuItem[];
    template.find((item) => item.label === 'Quit')!.click!();

    expect(mockWindow.destroy).toHaveBeenCalled();
  });

  it('updateStatus updates icon, tooltip and context menu', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    manager.create(mockWindow as never);
    vi.clearAllMocks();

    manager.updateStatus('running', mockWindow as never);

    expect(mockTrayMethods.setImage).toHaveBeenCalled();
    expect(mockTrayMethods.setToolTip).toHaveBeenCalledWith('SyncVault – Syncing…');
    expect(mockTrayMethods.setContextMenu).toHaveBeenCalled();
  });

  it('updateStatus with error status sets error tooltip', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    manager.create(mockWindow as never);
    vi.clearAllMocks();

    manager.updateStatus('error', mockWindow as never);

    expect(mockTrayMethods.setToolTip).toHaveBeenCalledWith(
      'SyncVault – Last run had problems – see the history in SyncVault',
    );
  });

  // Review 2026-11-12 #165: the red tray now says which job had problems.
  it('names the failed job, and how many more, in the error tooltip (#165)', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    manager.create(mockWindow as never);
    vi.clearAllMocks();

    manager.updateStatus('error', mockWindow as never, null, { name: 'Praxisdaten', count: 1 });
    expect(mockTrayMethods.setToolTip).toHaveBeenLastCalledWith(
      'SyncVault – Problems in "Praxisdaten" – see the history in SyncVault',
    );

    manager.updateStatus('error', mockWindow as never, null, { name: 'Praxisdaten', count: 3 });
    expect(mockTrayMethods.setToolTip).toHaveBeenLastCalledWith(
      'SyncVault – Problems in "Praxisdaten" and 2 more – see the history in SyncVault',
    );
  });

  it('cuts a long job name so the tooltip stays within the Windows limit (#165)', async () => {
    setMainLocaleProvider(() => 'de');
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    manager.create(mockWindow as never);
    vi.clearAllMocks();
    manager.updateStatus('error', mockWindow as never, null, { name: 'x'.repeat(200), count: 12 });
    const tooltip = String(mockTrayMethods.setToolTip.mock.calls.at(-1)?.[0]);
    expect(tooltip.length).toBeLessThanOrEqual(127);
    expect(tooltip).toContain('…');
    expect(tooltip).toContain('11');
  });

  it('a backend problem text wins over the job name, and no name keeps the old text', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    manager.create(mockWindow as never);
    vi.clearAllMocks();
    manager.updateStatus('error', mockWindow as never, 'tray.statusStartFailed', {
      name: 'Praxisdaten',
      count: 1,
    });
    expect(String(mockTrayMethods.setToolTip.mock.calls.at(-1)?.[0])).not.toContain('Praxisdaten');
    manager.updateStatus('error', mockWindow as never, null, { name: null, count: 2 });
    expect(mockTrayMethods.setToolTip).toHaveBeenLastCalledWith(
      'SyncVault – Last run had problems – see the history in SyncVault',
    );
  });

  // Review 2026-11-12 #128: the red status line leads to the failed run.
  describe('status line opens the problems (#128)', () => {
    async function statusItem(
      status: 'idle' | 'running' | 'error',
      detailKey: 'tray.statusServiceUnreachable' | null,
      onShowProblems = vi.fn(),
    ): Promise<{
      item: { enabled?: boolean; click?: () => void };
      onShowProblems: typeof onShowProblems;
    }> {
      const electron = await import('electron');
      const { TrayManager } = await import('./tray-manager.js');
      const manager = new TrayManager({ onShowProblems });
      manager.create(mockWindow as never);
      manager.updateStatus(status, mockWindow as never, detailKey, {
        name: 'Praxisdaten',
        count: 1,
      });
      const calls = vi.mocked(electron.Menu.buildFromTemplate).mock.calls;
      const template = calls.at(-1)?.[0] as Array<{ enabled?: boolean; click?: () => void }>;
      return { item: template[1] ?? {}, onShowProblems };
    }

    it('is clickable on a red tray and opens the problems', async () => {
      const { item, onShowProblems } = await statusItem('error', null);
      expect(item.enabled).toBe(true);
      item.click?.();
      expect(onShowProblems).toHaveBeenCalledTimes(1);
    });

    it('stays plain text when idle, running or for a backend problem', async () => {
      expect((await statusItem('idle', null)).item.enabled).toBe(false);
      expect((await statusItem('running', null)).item.enabled).toBe(false);
      expect((await statusItem('error', 'tray.statusServiceUnreachable')).item.enabled).toBe(false);
    });
  });

  // Review 2026-11-12 #127: a paused job is not "Bereit".
  it('a paused job gets its own text, with the job name when known', async () => {
    setMainLocaleProvider(() => 'de');
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    manager.create(mockWindow as never);
    vi.clearAllMocks();
    manager.updateStatus('paused', mockWindow as never);
    const plain = String(mockTrayMethods.setToolTip.mock.calls.at(-1)?.[0]);
    expect(plain).toContain('Pausiert');
    expect(plain).not.toContain('Bereit');
    manager.updateStatus('paused', mockWindow as never, null, { name: 'Praxisdaten', count: 1 });
    expect(String(mockTrayMethods.setToolTip.mock.calls.at(-1)?.[0])).toContain('Praxisdaten');
  });

  // Review 2026-11-12 #74: the same status again must not rebuild the tray
  // (it came ~10 times a second during a sync).
  it('updateStatus with an unchanged status touches nothing', async () => {
    const { nativeImage } = await import('electron');
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    manager.create(mockWindow as never);
    vi.clearAllMocks();

    manager.updateStatus('running', mockWindow as never);
    manager.updateStatus('running', mockWindow as never);
    expect(mockTrayMethods.setImage).toHaveBeenCalledTimes(1);
    expect(mockTrayMethods.setToolTip).toHaveBeenCalledTimes(1);
    expect(mockTrayMethods.setContextMenu).toHaveBeenCalledTimes(1);

    // Flipping back and forth reads every icon from disk once.
    manager.updateStatus('idle', mockWindow as never);
    manager.updateStatus('running', mockWindow as never);
    manager.updateStatus('idle', mockWindow as never);
    expect(mockTrayMethods.setImage).toHaveBeenCalledTimes(4);
    expect(vi.mocked(nativeImage.createFromPath)).toHaveBeenCalledTimes(1);
  });

  it('updateStatus with the same status follows a language change', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    manager.create(mockWindow as never);
    manager.updateStatus('running', mockWindow as never);
    setMainLocaleProvider(() => 'de');
    manager.updateStatus('running', mockWindow as never);
    expect(mockTrayMethods.setToolTip).toHaveBeenLastCalledWith('SyncVault – Synchronisiert…');
  });

  it('updateStatus with idle status sets idle tooltip', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    manager.create(mockWindow as never);
    manager.updateStatus('running', mockWindow as never);
    vi.clearAllMocks();

    manager.updateStatus('idle', mockWindow as never);

    expect(mockTrayMethods.setToolTip).toHaveBeenCalledWith('SyncVault – Idle');
  });

  // Review 2026-11-12 #90: "Fehler" alone does not say that no backup runs.
  it('updateStatus shows a specific text in the tooltip and the menu line', async () => {
    const { Menu } = await import('electron');
    const { TrayManager } = await import('./tray-manager.js');
    const tray = new TrayManager();
    tray.create(mockWindow as never);
    tray.updateStatus('error', mockWindow as never, 'tray.statusServiceUnreachable');
    expect(mockTrayMethods.setToolTip).toHaveBeenLastCalledWith(
      'SyncVault – Service not reachable – no backups are running',
    );
    const template = vi.mocked(Menu.buildFromTemplate).mock.calls.at(-1)![0];
    expect(template[1]?.label).toBe('Status: Service not reachable – no backups are running');
    // Back to plain activity: the specific text is gone.
    tray.updateStatus('idle', mockWindow as never);
    expect(mockTrayMethods.setToolTip).toHaveBeenLastCalledWith('SyncVault – Idle');
  });

  it('a status set before create() is the one the tray starts with', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    const tray = new TrayManager();
    tray.updateStatus('error', mockWindow as never, 'tray.statusStartFailed');
    tray.create(mockWindow as never);
    expect(mockTrayMethods.setToolTip).toHaveBeenLastCalledWith(
      'SyncVault – Service not started – no backups are running',
    );
  });

  it('updateStatus is a no-op when no tray has been created', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    // Do not call create() first
    manager.updateStatus('running', mockWindow as never);
    expect(mockTrayMethods.setImage).not.toHaveBeenCalled();
  });

  it('should handle destroy gracefully when no tray exists', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    expect(() => manager.destroy()).not.toThrow();
  });

  it('should call tray.destroy() when destroying an existing tray', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    manager.create(mockWindow as never);
    manager.destroy();
    expect(mockTrayMethods.destroy).toHaveBeenCalled();
  });
});
