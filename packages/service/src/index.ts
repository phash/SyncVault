export const SERVICE_VERSION = '0.1.0';

export { createServer } from './server.js';
export type { ServerOptions, Repositories } from './server.js';
export { SyncEngineService } from './services/sync-engine-service.js';
export type { SyncEngineEvents } from './services/sync-engine-service.js';
export { initFileLogger, getFileLogger } from './logger.js';
export { RegistryHelper } from './shell-extension/index.js';
export { clearPeers } from './routes/peer-routes.js';
export type { Peer } from './routes/peer-routes.js';
