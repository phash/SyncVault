import { Tray, Menu, nativeImage } from 'electron';
import type { BrowserWindow, MenuItemConstructorOptions, NativeImage } from 'electron';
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

/**
 * APP-29: localized status word ("Bereit", "Idle", …) — or the specific text
 * for a backend problem ("Dienst nicht erreichbar – …").
 */
function statusLabel(status: TrayStatus, detailKey: MainStringKey | null): string {
  return mt(detailKey ?? STATUS_KEY[status]);
}

function getTooltip(status: TrayStatus, detailKey: MainStringKey | null): string {
  return mt('tray.tooltip', { status: statusLabel(status, detailKey) });
}

/**
 * Bring the window to the front. Minimizing hides the window to the tray
 * (electron-main), but it stays minimized: `show()` alone would leave it in
 * that state, so the tray click seemed to do nothing.
 */
export function revealWindow(mainWindow: BrowserWindow): void {
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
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
  private detailKey: MainStringKey | null = null;
  /** #74: the tooltip last shown — equal text and status means nothing to do. */
  private shownTooltip: string | null = null;
  /** #74: each icon is read from disk once, not on every status report. */
  private readonly icons = new Map<TrayStatus, NativeImage>();
  private readonly onQuit: (() => void) | undefined;

  constructor(options: TrayManagerOptions = {}) {
    this.onQuit = options.onQuit;
  }

  private buildMenu(mainWindow: BrowserWindow): Menu {
    const template: MenuItemConstructorOptions[] = [
      {
        label: mt('tray.showHide'),
        click: (): void => {
          if (mainWindow.isVisible() && !mainWindow.isMinimized()) {
            mainWindow.hide();
          } else {
            revealWindow(mainWindow);
          }
        },
      },
      {
        label: mt('tray.status', { status: statusLabel(this.status, this.detailKey) }),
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

  private iconFor(status: TrayStatus): NativeImage {
    let icon = this.icons.get(status);
    if (!icon) {
      icon = nativeImage.createFromPath(getIconPath(status));
      this.icons.set(status, icon);
    }
    return icon;
  }

  create(mainWindow: BrowserWindow): void {
    this.tray = new Tray(this.iconFor(this.status));
    this.shownTooltip = getTooltip(this.status, this.detailKey);
    this.tray.setToolTip(this.shownTooltip);
    this.tray.setContextMenu(this.buildMenu(mainWindow));

    // A single click opens the window (Windows convention, and what the
    // "start in tray" hint promises); the double-click stays for habit.
    // Both only reveal, never hide — a double-click also fires two clicks.
    this.tray.on('click', () => revealWindow(mainWindow));
    this.tray.on('double-click', () => revealWindow(mainWindow));
  }

  /**
   * `detailKey` replaces the plain status word in the tooltip and the menu
   * line (status is icon AND text). Before `create()` the values are kept and
   * used by it.
   */
  updateStatus(
    status: TrayStatus,
    mainWindow: BrowserWindow,
    detailKey: MainStringKey | null = null,
  ): void {
    // The tooltip carries the detail text and the language: the same status
    // with the same text needs no rebuild (#74). A language change still
    // reaches the tray at the next report.
    const tooltip = getTooltip(status, detailKey);
    const unchanged = this.tray !== null && status === this.status && tooltip === this.shownTooltip;
    this.status = status;
    this.detailKey = detailKey;

    if (!this.tray || unchanged) return;

    this.tray.setImage(this.iconFor(status));
    this.shownTooltip = tooltip;
    this.tray.setToolTip(tooltip);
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
