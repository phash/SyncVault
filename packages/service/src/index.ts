export { SERVICE_VERSION } from './version.js';

export { createServer } from './server.js';
export type { ServerOptions, Repositories } from './server.js';
export { SyncEngineService } from './services/sync-engine-service.js';
export type { SyncEngineEvents } from './services/sync-engine-service.js';
export { initFileLogger, getFileLogger } from './logger.js';
export {
  createScrubbedBackup,
  createPreUpdateBackup,
  PRE_UPDATE_BACKUP_KEEP,
} from './scrubbed-backup.js';
export {
  isUserSid,
  pairingFilePath,
  parsePairingRecord,
  verifyServiceIdentity,
} from './pairing.js';
export type { IdentityVerdict, PairingRecord } from './pairing.js';
export {
  ACL_TARGET_ENV,
  aclReportScript,
  grantServiceAccessArgs,
  grantsModify,
  ownedFileReadScript,
  parseOwnedFileRead,
  parseAclReport,
  psSingleQuoted,
  serviceSid,
} from './windows-acl.js';
export { collectConfiguredFolders, isSwitchedOn, uncShareKey } from './service-account.js';
export {
  folderRights,
  folderRightKey,
  grantsFolderRight,
  rightFor,
  type FolderRight,
  type FolderRights,
} from './folder-rights.js';
