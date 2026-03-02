import { app, BrowserWindow, nativeImage } from 'electron';
import path from 'node:path';
import { ServiceManager } from './service-manager.js';
import { TrayManager } from './tray-manager.js';
import { registerIpcHandlers, removeIpcHandlers } from './ipc-handlers.js';
import { setupAutoUpdater } from './auto-updater.js';
import { setupDeepLinks } from './deep-links.js';

let mainWindow: BrowserWindow | null = null;
let isQuitting = false;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let embeddedServer: any = null;

const serviceManager = new ServiceManager();
const trayManager = new TrayManager();

async function startEmbeddedService(): Promise<void> {
  if (process.env['NODE_ENV'] === 'development') return;
  try {
    const { createServer } = await import('@syncvault/service');
    const dbPath = path.join(app.getPath('userData'), 'syncvault.db');
    embeddedServer = await createServer({ dbPath, enableAuth: false, logger: false });
    await embeddedServer.listen({ port: 7432, host: '127.0.0.1' });
    embeddedServer.syncEngine.start();
    console.log('Embedded service started on :7432');
  } catch (err) {
    console.error('Failed to start embedded service:', err);
  }
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    frame: false, // custom titlebar
    backgroundColor: '#151921', // Prevent white flash while renderer loads
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
    icon: nativeImage.createFromPath(path.join(__dirname, '../assets/icon.png')),
  });

  // CSP headers (relaxed in dev for Vite HMR)
  const isDev = process.env['NODE_ENV'] === 'development';
  mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': isDev
          ? [
              "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://localhost:7432 http://localhost:7432 ws://localhost:5173 http://localhost:5173",
            ]
          : [
              "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://localhost:7432 http://localhost:7432",
            ],
      },
    });
  });

  // Load renderer (in dev: localhost, in prod: file://)
  if (process.env['NODE_ENV'] === 'development') {
    void mainWindow.loadURL('http://localhost:5173');
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  // Wire up IPC handlers
  registerIpcHandlers(mainWindow, serviceManager);

  // Connect service manager to window for WebSocket notifications
  serviceManager.setMainWindow(mainWindow);
  serviceManager.connectWebSocket();

  // Tray icon
  trayManager.create(mainWindow);

  // Auto-update (production only)
  if (process.env['NODE_ENV'] !== 'development') {
    setupAutoUpdater(mainWindow);
  }

  // Minimize → hide to tray instead of minimizing to taskbar
  mainWindow.on('minimize', () => {
    mainWindow?.hide();
  });

  // Close button → hide to tray; only truly close when isQuitting
  mainWindow.on('close', (event: { preventDefault: () => void }) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    removeIpcHandlers();
    mainWindow = null;
  });
}

// Deep links — must be set before app.whenReady()
setupDeepLinks();

// Single instance lock
const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, _argv) => {
    if (mainWindow) {
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  });

  void app.whenReady().then(async () => {
    await startEmbeddedService();
    createWindow();

    app.on('activate', () => {
      // macOS: re-create window when dock icon is clicked
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });
}

app.on('window-all-closed', () => {
  // On macOS, keep app running until Cmd+Q
  if (process.platform !== 'darwin') {
    serviceManager.disconnect();
    trayManager.destroy();
    app.quit();
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  serviceManager.disconnect();
  trayManager.destroy();
  if (embeddedServer) {
    void embeddedServer.close();
  }
});
