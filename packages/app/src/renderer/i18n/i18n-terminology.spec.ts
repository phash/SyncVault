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
import { MAIN_STRINGS } from '../../main/main-i18n';
import { SERVICE_FAILURE_TEXT } from '../service-failure-text';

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
        // `networkPath`, the WP10 `networkShare*` notices and the mapped-drive
        // notice (it points to the network shares) are about SMB shares.
        ([key]) =>
          key.startsWith('simpleJob.access.') &&
          key !== 'simpleJob.access.networkPath' &&
          key !== 'simpleJob.access.serviceCannotSeeDrive' &&
          !key.startsWith('simpleJob.access.networkShare'),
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

// Review 2026-11-12 #161: the first-run path mixed Backup/Sicherung, a
// "Workflow" never shown before, "(Rückgängig)" for a page called
// "Wiederherstellen", and three names for two-way sync.
describe('first-run terms (#161)', () => {
  it('the convert confirmation names the restore page, not "Workflow" or "Rückgängig"', () => {
    const text = value('jobs.convertConfirm');
    expect(text).not.toMatch(/Workflow/i);
    expect(text).not.toContain('(Rückgängig)');
    expect(text).toContain(`„${value('nav.undo')}“`);
  });

  it('the legacy hint does not promise to open the pipeline editor', () => {
    expect(value('simpleJob.legacyHint')).not.toContain('Pipeline-Editor');
    expect(value('simpleJob.legacyHint')).toContain('erweiterten Editor');
  });

  it.each(['emptyStates.onboardingDescription', 'jobs.noJobsLegacy', 'simpleJob.namePlaceholder'])(
    '%s does not say "Backup"',
    (key) => {
      expect(value(key)).not.toMatch(/Backup/);
    },
  );

  it('the configuration backup is not called just "Sicherung"', () => {
    expect(value('settings.backup.tab')).not.toBe(value('simpleJob.tpl.backup'));
    for (const key of [
      'settings.backup.createBtn',
      'settings.backup.creating',
      'settings.backup.created',
    ]) {
      expect(value(key), key).not.toMatch(/Backup/);
    }
  });

  it('two-way sync has one name', () => {
    for (const key of ['simpleJob.tpl.twoWay', 'jobs.syncTwo', 'simpleJob.modeTwoWay']) {
      expect(value(key), key).toMatch(/bgleich/i);
      expect(value(key), key).not.toMatch(/Bidirektional/i);
    }
  });

  it('a copy job is not labelled "Backup"', () => {
    expect(value('jobs.backup')).not.toMatch(/Backup/);
  });

  it.each([
    ['en', /workflow/i],
    ['it', /workflow/i],
    ['fr', /workflow/i],
    ['es', /flujo de trabajo/i],
  ] as const)('%s: the convert confirmation does not say "workflow"', async (lng, word) => {
    const table = ((await import(`./locales/${lng}.json`)) as { default: Tree }).default;
    const text = new Map(leaves(table)).get('jobs.convertConfirm') ?? '';
    expect(text).not.toBe('');
    expect(text).not.toMatch(word);
  });
});

// The path policy refuses every UNC path ("UNC/device paths are not allowed"),
// so no text may tell the user to put one into a job — the hardening panel's
// mapped-drive hint did, in every language, and ended in a job that could
// not be saved.
describe('no text recommends a UNC path the path policy refuses', () => {
  it.each(['de', 'en', 'it', 'fr', 'es'] as const)('%s', async (lng) => {
    const table = ((await import(`./locales/${lng}.json`)) as { default: Tree }).default;
    const text = new Map(leaves(table)).get('serviceHardening.state.mappedDrive') ?? '';
    expect(text).not.toBe('');
    expect(text).not.toMatch(/\\\\/);
  });
});

// Review 2026-11-12 #36: the service cannot use the user's network drives, and
// the texts say so plainly. Since 0.12.0 (WP10) a NAS works in service mode
// through a registered network share, so they name that way — they used to send
// NAS users away from the service.
describe('service mode and network drives (#36)', () => {
  const KEYS = [
    'simpleJob.access.serviceCannotSeeDrive',
    'serviceHardening.state.mappedDrive',
    'help.body.service.p2',
  ];
  // "administrator", and the former advice "without the Windows service".
  const WORDS = {
    de: { admin: /administrator/i, appMode: /ohne Windows-Dienst/ },
    en: { admin: /administrator/i, appMode: /without the Windows service/ },
    it: { admin: /amministratore/i, appMode: /senza il servizio Windows/ },
    fr: { admin: /administrateur/i, appMode: /sans le service Windows/ },
    es: { admin: /administrador/i, appMode: /sin el servicio de Windows/ },
  } as const;

  it.each(Object.keys(WORDS) as Array<keyof typeof WORDS>)('%s', async (lng) => {
    const table = ((await import(`./locales/${lng}.json`)) as { default: Tree }).default;
    const map = new Map(leaves(table));
    for (const key of KEYS) {
      const text = map.get(key) ?? '';
      expect(text, key).not.toBe('');
      expect(text, key).not.toMatch(WORDS[lng].admin);
      expect(text, key).not.toMatch(WORDS[lng].appMode);
      expect(text, key).toContain(
        `${map.get('settings.paths.tab')} › ${map.get('settings.shares.title')}`,
      );
    }
  });
});

// Review 2026-11-12 #142 (#174 follow-up): one component, three names —
// "Hintergrunddienst" in the message box, "Service" on the fatal screen
// behind it, "Backup-Dienst" in Settings. In service mode that is easy to
// confuse with the real Windows service. The German texts say
// "Hintergrunddienst" / "Dienst"; "Service" appears only in CLI commands.
describe('one German name for the background service (#142)', () => {
  const SERVICE_WORD = /\bService\b|Service-Status|Backup-Dienst/;
  const withoutCli = (text: string): string => text.replace(/syncvault service [\w-]+/g, '');

  it.each([
    ['de.json', leaves(de)],
    ['the main-process texts', Object.entries(MAIN_STRINGS.de)],
    ['the service failure screen', Object.entries(SERVICE_FAILURE_TEXT.de)],
  ] as const)('%s never call it "Service" or "Backup-Dienst"', (_label, entries) => {
    const offenders = entries
      .filter(([, text]) => typeof text === 'string' && SERVICE_WORD.test(withoutCli(text)))
      .map(([key]) => key);
    expect(offenders).toEqual([]);
  });

  it('the Settings row and the sidebar use the same word', () => {
    expect(value('settings.serviceStatus')).toBe(value('common.serviceStatus'));
  });

  it('the fatal screen names the same component as the message box', () => {
    expect(SERVICE_FAILURE_TEXT.de.title).toContain('Hintergrunddienst');
    expect(MAIN_STRINGS.de['serviceError.title']).toContain('Hintergrunddienst');
  });

  it('the AI welcome and the job-name example speak of Sicherungen', () => {
    expect(value('ai.welcome')).not.toMatch(/Backup-Jobs/);
    expect(value('pipeline.jobNamePlaceholder')).not.toMatch(/Backup/);
  });
});
