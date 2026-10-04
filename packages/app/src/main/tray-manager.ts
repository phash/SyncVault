import { Tray, Menu, nativeImage } from 'electron';
import type { BrowserWindow, MenuItemConstructorOptions } from 'electron';
import path from 'node:path';
import { mt } from './main-i18n.js';
import type { MainStringKey } from './main-i18n.js';

export type TrayStatus = 'idle' | 'running' | 'error';

const ICON_DIR = path.join(__dirname, '../../assets');

function getIconPath(status: TrayStatus): string {
  switch (status) {
    case 'running':
      return path.join(ICON_DIR, 'tray-running.png');
    case 'error':
      return path.join(ICON_DIR, 'tray-error.png');
    case 'idle':
    default:
      return path.join(ICON_DIR, 'tray-idle.png');
  }
}

const STATUS_KEY: Record<TrayStatus, MainStringKey> = {
  idle: 'tray.statusIdle',
  running: 'tray.statusRunning',
  error: 'tray.statusError',
};

/** APP-29: localized status word ("Bereit", "Idle", …). */
function statusLabel(status: TrayStatus): string {
  return mt(STATUS_KEY[status]);
}

function getTooltip(status: TrayStatus): string {
  return mt('tray.tooltip', { status: statusLabel(status) });
}

export interface TrayManagerOptions {
  /**
   * APP-30: what "Quit" does. electron-main injects a handler that asks for
   * confirmation while syncs are running and then calls `app.quit()` (which
   * runs the before-quit drain). Without one, the window is destroyed — the
   * pre-APP-30 behaviour, kept for standalone use.
   */
  onQuit?: () => void;
}

export class TrayManager {
  private tray: Tray | null = null;
  private status: TrayStatus = 'idle';
  private readonly onQuit: (() => void) | undefined;

  constructor(options: TrayManagerOptions = {}) {
    this.onQuit = options.onQuit;
  }

  private buildMenu(mainWindow: BrowserWindow): Menu {
    const template: MenuItemConstructorOptions[] = [
      {
        label: mt('tray.showHide'),
        click: (): void => {
          if (mainWindow.isVisible()) {
            mainWindow.hide();
          } else {
            mainWindow.show();
            mainWindow.focus();
          }
        },
      },
      {
        label: mt('tray.status', { status: statusLabel(this.status) }),
        enabled: false,
      },
      { type: 'separator' },
      {
        label: mt('tray.quit'),
        click: (): void => {
          if (this.onQuit) {
            this.onQuit();
          } else {
            mainWindow.destroy();
          }
        },
      },
    ];
    return Menu.buildFromTemplate(template);
  }

  create(mainWindow: BrowserWindow): void {
    const iconPath = getIconPath(this.status);
    const icon = nativeImage.createFromPath(iconPath);
    this.tray = new Tray(icon);
    this.tray.setToolTip(getTooltip(this.status));
    this.tray.setContextMenu(this.buildMenu(mainWindow));

    this.tray.on('double-click', () => {
      if (mainWindow.isVisible()) {
        mainWindow.focus();
      } else {
        mainWindow.show();
        mainWindow.focus();
      }
    });
  }

  updateStatus(status: TrayStatus, mainWindow: BrowserWindow): void {
    this.status = status;

    if (!this.tray) return;

    const iconPath = getIconPath(status);
    const icon = nativeImage.createFromPath(iconPath);
    this.tray.setImage(icon);
    this.tray.setToolTip(getTooltip(status));
    // Rebuild context menu with updated status
    this.tray.setContextMenu(this.buildMenu(mainWindow));
  }

  destroy(): void {
    if (this.tray) {
      this.tray.destroy();
      this.tray = null;
    }
  }
}
