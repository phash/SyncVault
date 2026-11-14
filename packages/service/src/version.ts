// ---------------------------------------------------------------------------
// SyncVault — the service package's version, from its own package.json
// ---------------------------------------------------------------------------
// Review 2026-11-12 #164: a hard-coded '0.1.0' made `syncvault --version`
// answer 0.1.0 on every release. package.json sits one level above both
// src/ and dist/, and the packaged app ships it beside dist/.
// ---------------------------------------------------------------------------

import { createRequire } from 'node:module';

const pkg: unknown = createRequire(import.meta.url)('../package.json');

export const SERVICE_VERSION: string =
  pkg !== null &&
  typeof pkg === 'object' &&
  typeof (pkg as Record<string, unknown>)['version'] === 'string'
    ? String((pkg as Record<string, unknown>)['version'])
    : '0.0.0';
