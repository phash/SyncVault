// ---------------------------------------------------------------------------
// SyncVault — absolute paths to the Windows system tools we spawn (SEC-21)
// ---------------------------------------------------------------------------
// Moved to @syncvault/core in 0.10.4 so the backup step's private work folder
// spawns icacls / PowerShell by absolute path too. Re-exported here so every
// service and CLI import stays unchanged.
// ---------------------------------------------------------------------------

export { system32Binary, windowsPowerShell } from '@syncvault/core';
