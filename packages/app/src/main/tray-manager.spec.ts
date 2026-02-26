import { describe, it, expect, vi } from 'vitest';

// Mock electron before importing TrayManager
vi.mock('electron', () => {
  const mockTrayInstance = {
    setToolTip: vi.fn(),
    setContextMenu: vi.fn(),
    setImage: vi.fn(),
    on: vi.fn(),
    destroy: vi.fn(),
  };

  // Use a regular function so it can be called with `new`
  const TrayConstructor = vi.fn(function TrayMock(this: typeof mockTrayInstance) {
    Object.assign(this, mockTrayInstance);
  });

  return {
    Tray: TrayConstructor,
    Menu: {
      buildFromTemplate: vi.fn(() => ({})),
    },
    nativeImage: {
      createFromPath: vi.fn(() => ({})),
    },
  };
});

describe('TrayManager', () => {
  it('should be importable and constructable', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    expect(manager).toBeInstanceOf(TrayManager);
  });

  it('should create a tray with a BrowserWindow', async () => {
    const { Tray } = await import('electron');
    const { TrayManager } = await import('./tray-manager.js');

    const manager = new TrayManager();
    const mockWindow = {
      isVisible: vi.fn().mockReturnValue(true),
      hide: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      destroy: vi.fn(),
    };

    manager.create(mockWindow as never);
    expect(Tray).toHaveBeenCalled();
  });

  it('should handle destroy gracefully when no tray exists', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    // Should not throw
    manager.destroy();
  });

  it('should destroy the tray when one exists', async () => {
    const { TrayManager } = await import('./tray-manager.js');
    const manager = new TrayManager();
    const mockWindow = {
      isVisible: vi.fn().mockReturnValue(true),
      hide: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      destroy: vi.fn(),
    };

    manager.create(mockWindow as never);
    manager.destroy();
    // Destroy was called on the mock tray — just verify no error
  });
});
