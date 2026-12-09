// ---------------------------------------------------------------------------
// SyncVault — the light client entry (review 2026-11-12 #20)
// ---------------------------------------------------------------------------
// In service mode the desktop app needs six pairing and ACL helpers. It
// imported the whole package for them: Fastify, every route, nodemailer,
// winston and the core barrel, on the Electron main thread at every start.
// `@syncvault/service/client` carries the helpers and nothing else.
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as client from './client.js';
import * as full from './index.js';

const SRC = path.resolve(__dirname);

/** Relative and package imports of a source file, transitively from `entry`. */
function importGraph(entry: string): { local: Set<string>; packages: Set<string> } {
  const local = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: string): void => {
    if (local.has(file)) return;
    local.add(file);
    const src = readFileSync(path.join(SRC, file), 'utf8');
    for (const m of src.matchAll(/^(?:import|export)(?! type )[^;]*?from '([^']+)';/gm)) {
      const spec = m[1]!;
      if (spec.startsWith('./')) visit(spec.replace(/^\.\//, '').replace(/\.js$/, '.ts'));
      else if (!spec.startsWith('node:')) packages.add(spec);
    }
  };
  visit(entry);
  return { local, packages };
}

describe('@syncvault/service/client', () => {
  it('exports the pairing and ACL helpers the app uses, identical to the full entry', () => {
    const names = [
      'verifyServiceIdentity',
      'parsePairingRecord',
      'pairingFilePath',
      'ownedFileReadScript',
      'parseOwnedFileRead',
      'ACL_TARGET_ENV',
      'aclReportScript',
      'parseAclReport',
      'grantServiceAccessArgs',
      'grantsModify',
      'serviceSid',
      'collectConfiguredFolders',
      'isSwitchedOn',
      'folderRights',
      'grantsFolderRight',
      'rightFor',
    ] as const;
    for (const name of names) {
      expect(client[name], name).toBeDefined();
      expect(client[name], name).toBe(full[name]);
    }
  });

  it('loads no third-party package and no server module', () => {
    const graph = importGraph('client.ts');
    expect([...graph.packages]).toEqual([]);
    expect([...graph.local].filter((f) => /server|routes|logger|auth\.ts$/.test(f))).toEqual([]);
  });

  it('is published as a package export', () => {
    const pkg = JSON.parse(readFileSync(path.join(SRC, '..', 'package.json'), 'utf8')) as {
      exports: Record<string, { import?: string }>;
    };
    expect(pkg.exports['./client']?.import).toBe('./dist/client.js');
  });
});
