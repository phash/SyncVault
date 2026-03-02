import { Tray, Menu, nativeImage } from 'electron';
import type { BrowserWindow } from 'electron';
import path from 'node:path';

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

function getTooltip(status: TrayStatus): string {
  switch (status) {
    case 'running':
      return 'SyncVault - Syncing...';
    case 'error':
      return 'SyncVault - Error';
    case 'idle':
    default:
      return 'SyncVault - Idle';
  }
}

export class TrayManager {
  private tray: Tray | null = null;
  private status: TrayStatus = 'idle';

  create(mainWindow: BrowserWindow): void {
    const iconPath = getIconPath(this.status);
    const icon = nativeImage.createFromPath(iconPath);
    this.tray = new Tray(icon);
    this.tray.setToolTip(getTooltip(this.status));

    const contextMenu = Menu.buildFromTemplate([
      {
        label: 'Show / Hide',
        click: () => {
          if (mainWindow.isVisible()) {
            mainWindow.hide();
          } else {
            mainWindow.show();
            mainWindow.focus();
          }
        },
      },
      {
        label: `Status: ${this.status}`,
        enabled: false,
      },
      { type: 'separator' },
      {
        label: 'Quit',
        click: () => {
          mainWindow.destroy();
        },
      },
    ]);

    this.tray.setContextMenu(contextMenu);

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
    const contextMenu = Menu.buildFromTemplate([
      {
        label: 'Show / Hide',
        click: () => {
          if (mainWindow.isVisible()) {
            mainWindow.hide();
          } else {
            mainWindow.show();
            mainWindow.focus();
          }
        },
      },
      {
        label: `Status: ${status}`,
        enabled: false,
      },
      { type: 'separator' },
      {
        label: 'Quit',
        click: () => {
          mainWindow.destroy();
        },
      },
    ]);

    this.tray.setContextMenu(contextMenu);
  }

  destroy(): void {
    if (this.tray) {
      this.tray.destroy();
      this.tray = null;
    }
  }
}
