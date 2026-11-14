import { Tray, Menu, nativeImage } from 'electron';
import type { BrowserWindow, MenuItemConstructorOptions, NativeImage } from 'electron';
import path from 'node:path';
import { mt } from './main-i18n.js';
import type { MainStringKey } from './main-i18n.js';
import type { FailedSummary } from './service-manager.js';

/** #127: 'paused' — a job is paused and its automatic runs wait. */
export type TrayStatus = 'idle' | 'running' | 'error' | 'paused';

const ICON_DIR = path.join(__dirname, '../../assets');

function getIconPath(status: TrayStatus): string {
  switch (status) {
    case 'running':
      return path.join(ICON_DIR, 'tray-running.png');
    case 'error':
      return path.join(ICON_DIR, 'tray-error.png');
    // #127: no own icon; the text (tooltip and menu line) says "paused".
    case 'paused':
    case 'idle':
    default:
      return path.join(ICON_DIR, 'tray-idle.png');
  }
}

const STATUS_KEY: Record<TrayStatus, MainStringKey> = {
  idle: 'tray.statusIdle',
  running: 'tray.statusRunning',
  error: 'tray.statusError',
  paused: 'tray.statusPaused',
};

/**
 * #165: a job name in the tooltip is cut here. Windows shows at most 127
 * characters of a tray tooltip; the longest locale's frame plus this stays
 * below that.
 */
const MAX_TRAY_NAME = 30;

function shortName(name: string): string {
  return name.length <= MAX_TRAY_NAME ? name : `${name.slice(0, MAX_TRAY_NAME - 1)}…`;
}

/**
 * APP-29: localized status word ("Bereit", "Idle", …) — or the specific text
 * for a backend problem ("Dienst nicht erreichbar – …"). #165: a red tray
 * without a backend problem names the job that failed most recently.
 */
function statusLabel(
  status: TrayStatus,
  detailKey: MainStringKey | null,
  failed: FailedSummary | null,
): string {
  if (detailKey !== null) return mt(detailKey);
  if (status === 'error' && failed !== null && failed.name !== null && failed.count > 0) {
    const name = shortName(failed.name);
    return failed.count === 1
      ? mt('tray.statusErrorNamed', { name })
      : mt('tray.statusErrorNamedMore', { name, count: failed.count - 1 });
  }
  if (status === 'paused' && failed !== null && failed.name !== null && failed.count === 1) {
    return mt('tray.statusPausedNamed', { name: shortName(failed.name) });
  }
  return mt(STATUS_KEY[status]);
}

function getTooltip(
  status: TrayStatus,
  detailKey: MainStringKey | null,
  failed: FailedSummary | null,
): string {
  return mt('tray.tooltip', { status: statusLabel(status, detailKey, failed) });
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
  /**
   * Review 2026-11-12 #128: what the red status line does when clicked —
   * electron-main opens the Verlauf filtered to the problems. Without it the
   * line stays plain text.
   */
  onShowProblems?: () => void;
}

export class TrayManager {
  private tray: Tray | null = null;
  private status: TrayStatus = 'idle';
  private detailKey: MainStringKey | null = null;
  private failed: FailedSummary | null = null;
  /** #74: the tooltip last shown — equal text and status means nothing to do. */
  private shownTooltip: string | null = null;
  /** #74: each icon is read from disk once, not on every status report. */
  private readonly icons = new Map<TrayStatus, NativeImage>();
  private readonly onQuit: (() => void) | undefined;
  private readonly onShowProblems: (() => void) | undefined;

  constructor(options: TrayManagerOptions = {}) {
    this.onQuit = options.onQuit;
    this.onShowProblems = options.onShowProblems;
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
        label: mt('tray.status', {
          status: statusLabel(this.status, this.detailKey, this.failed),
        }),
        // #128: a red tray for failed runs leads to them; a backend problem
        // (detailKey) and every other state stay plain text.
        enabled:
          this.status === 'error' && this.detailKey === null && this.onShowProblems !== undefined,
        click: (): void => this.onShowProblems?.(),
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
    this.shownTooltip = getTooltip(this.status, this.detailKey, this.failed);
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
   * line (status is icon AND text). `failed` (#165) names the failed job in
   * the error text. Before `create()` the values are kept and used by it.
   */
  updateStatus(
    status: TrayStatus,
    mainWindow: BrowserWindow,
    detailKey: MainStringKey | null = null,
    failed: FailedSummary | null = null,
  ): void {
    // The tooltip carries the detail text and the language: the same status
    // with the same text needs no rebuild (#74). A language change still
    // reaches the tray at the next report.
    const tooltip = getTooltip(status, detailKey, failed);
    const unchanged = this.tray !== null && status === this.status && tooltip === this.shownTooltip;
    this.status = status;
    this.detailKey = detailKey;
    this.failed = failed;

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
