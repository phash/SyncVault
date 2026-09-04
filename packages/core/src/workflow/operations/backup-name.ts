// ---------------------------------------------------------------------------
// SyncVault — Backup Name Templates
// ---------------------------------------------------------------------------
// The pure half (token expansion, template validation, the error class) now
// lives in the sibling `backup-name-pure.ts`, which imports nothing from
// `node:*` so it can be re-exported through the renderer's browser-safe
// `@syncvault/core` alias (`models/types.ts`) without risking a bundler
// pulling `node:path` into the Electron renderer. Re-exported here
// unchanged so every existing importer of this module keeps working.
//
// This file keeps only what genuinely needs `node:path`: resolving
// collisions with a `_2`, `_3`, … counter against disk + the artifact
// ledger.
//
// Nothing here silently repairs a bad template: a forbidden character is
// rejected, never substituted. A user who is shown one name and gets another
// cannot trust the tool.
// ---------------------------------------------------------------------------

import path from 'node:path';
import { SyncVaultError } from '../../models/errors.js';
import {
  NAME_TOKENS,
  InvalidNameTemplateError,
  expandNameTemplate,
  nameTemplatePrefix,
  assertValidNameTemplate,
} from './backup-name-pure.js';

export {
  NAME_TOKENS,
  InvalidNameTemplateError,
  expandNameTemplate,
  nameTemplatePrefix,
  assertValidNameTemplate,
};

const MAX_SUFFIX = 999;

/** Thrown when 999 suffixes were all taken. */
export class BackupNameExhaustedError extends SyncVaultError {
  constructor(expandedName: string) {
    super(
      `No free backup name after ${MAX_SUFFIX} attempts for "${expandedName}"`,
      'BACKUP_NAME_EXHAUSTED',
      { expandedName },
    );
    this.name = 'BackupNameExhaustedError';
  }
}

export interface ResolveNameOptions {
  /** Directory the artifact is written into. */
  destDir: string;
  /** Already-expanded base name, without extension. */
  expandedName: string;
  /** `.7z` / `.zip` / `.tar.gz`, or `''` for a run folder. */
  extension: string;
  existsOnDisk: (absolutePath: string) => Promise<boolean>;
  existsInLedger: (absolutePath: string) => boolean;
}

/**
 * First free absolute path: `<name><ext>`, then `<name>_2<ext>`, …
 *
 * Both disk AND ledger are consulted. If an archive is deleted outside
 * SyncVault its number must stay reserved while the ledger row lives, or two
 * rows end up pointing at one path and the retention counter miscounts.
 */
export async function resolveArtifactName(o: ResolveNameOptions): Promise<string> {
  for (let n = 1; n <= MAX_SUFFIX; n++) {
    const name = n === 1 ? o.expandedName : `${o.expandedName}_${n}`;
    const full = path.join(o.destDir, `${name}${o.extension}`);
    if (!o.existsInLedger(full) && !(await o.existsOnDisk(full))) {
      return full;
    }
  }
  throw new BackupNameExhaustedError(o.expandedName);
}
