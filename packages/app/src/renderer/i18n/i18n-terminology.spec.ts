// ---------------------------------------------------------------------------
// SyncVault — one word, one meaning in the German texts
// ---------------------------------------------------------------------------
// Review 2026-11-12 #160: "freigeben" / "Freigabe" meant three things in the
// same folder notices — SyncVault's own list of allowed folders, the
// service account's NTFS access, and an SMB share. For a Windows admin
// "Freigabe" is an SMB share, so it keeps only that meaning: the allowlist
// is "erlauben", the service account gets "Zugriff".
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import de from './locales/de.json';

type Tree = { [key: string]: string | Tree };

function leaves(tree: Tree, prefix = ''): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') out.push([path, value]);
    else out.push(...leaves(value, path));
  }
  return out;
}

const DE = new Map(leaves(de));
const FREIGABE = /freigeb|freigegeben|Freigabe/i;

function value(key: string): string {
  const text = DE.get(key);
  if (text === undefined) throw new Error(`missing de key ${key}`);
  return text;
}

describe('"Freigabe" means an SMB share only (#160)', () => {
  it('the folder notices use it only for a network share', () => {
    const offenders = [...DE]
      .filter(
        ([key]) => key.startsWith('simpleJob.access.') && key !== 'simpleJob.access.networkPath',
      )
      .filter(([, text]) => FREIGABE.test(text))
      .map(([key]) => key);
    expect(offenders).toEqual([]);
  });

  it.each([
    'settings.paths.title',
    'settings.paths.intro',
    'settings.paths.empty',
    'settings.paths.errorDenied',
    'settings.paths.errorSave',
    'settings.paths.errorLoad',
    'settings.backup.folderNotAllowed',
    'simpleJob.error.folderNotGranted',
    'simpleJob.error.pathNotAllowed',
    'photoSync.errorPathNotAllowed',
  ])('%s does not call the allowlist a "Freigabe"', (key) => {
    expect(value(key)).not.toMatch(FREIGABE);
  });

  it('the save error names the button the notice really shows', () => {
    expect(value('simpleJob.error.folderNotGranted')).toContain(
      `„${value('simpleJob.access.grant')}“`,
    );
  });

  it('the service grant has its own busy label', () => {
    expect(value('simpleJob.access.serviceGranting')).not.toBe(value('simpleJob.access.granting'));
  });
});
