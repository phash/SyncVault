export const APP_VERSION = '0.1.0';

// Main process modules
export { ServiceManager } from './main/service-manager.js';
export type { ServiceStatus } from './main/service-manager.js';
export { TrayManager } from './main/tray-manager.js';
export type { TrayStatus } from './main/tray-manager.js';
export { registerIpcHandlers, removeIpcHandlers } from './main/ipc-handlers.js';
export { setupAutoUpdater } from './main/auto-updater.js';
export { setupDeepLinks, handleDeepLink } from './main/deep-links.js';

// Types
export type { SyncVaultAPI } from './types/preload.js';
