// ---------------------------------------------------------------------------
// SyncVault — light client entry: `@syncvault/service/client` (review #20)
// ---------------------------------------------------------------------------
// What the desktop app needs to pair with and check the Windows Service —
// without Fastify, the routes, winston, nodemailer or the core barrel, which
// the full entry (`@syncvault/service`) loads. Same objects as the full entry.
// ---------------------------------------------------------------------------

export {
  isUserSid,
  pairingFilePath,
  parsePairingRecord,
  verifyServiceIdentity,
  type IdentityVerdict,
  type PairingRecord,
} from './pairing.js';
export {
  ACL_TARGET_ENV,
  aclReportScript,
  grantServiceAccessArgs,
  grantsModify,
  ownedFileReadScript,
  parseAclReport,
  parseOwnedFileRead,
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
