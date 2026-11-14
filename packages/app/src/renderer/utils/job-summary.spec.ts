// ---------------------------------------------------------------------------
// SyncVault — Job card summary tests
// ---------------------------------------------------------------------------
// The card summary is the user's only at-a-glance answer to "what does this
// job do, and when?". These specs run against the REAL locale files through a
// real i18next instance (same interpolation settings as the app), so a
// missing key, a dropped placeholder or a broken plural shows up here as the
// literal text the user would see.
// ---------------------------------------------------------------------------

import { beforeAll, describe, expect, it } from 'vitest';
import i18next, { type TFunction } from 'i18next';
import { ConflictStrategy, JobType, TriggerType } from '@syncvault/core';
import type { Job, Trigger, Workflow, WorkflowStep } from '@syncvault/core';
import de from '../i18n/locales/de.json';
import en from '../i18n/locales/en.json';
import es from '../i18n/locales/es.json';
import fr from '../i18n/locales/fr.json';
import itLocale from '../i18n/locales/it.json';
import { describeJob } from './job-summary.js';

const LOCALES = { de, en, it: itLocale, fr, es } as const;
type Lang = keyof typeof LOCALES;

/** A `t` bound to one real locale, configured like `i18n/index.ts`. */
async function realT(lng: Lang): Promise<TFunction> {
  const instance = i18next.createInstance();
  await instance.init({
    lng,
    fallbackLng: false,
    resources: { [lng]: { translation: LOCALES[lng] } },
    interpolation: { escapeValue: false },
  });
  return instance.getFixedT(lng);
}

function job(over: Partial<Job> = {}): Job {
  return {
    id: 'j1',
    name: 'Job',
    description: '',
    type: JobType.SyncOne,
    source: { type: 'local', path: 'E:\\backup' },
    destination: { type: 'local', path: 'D:\\backup' },
    triggers: [{ type: TriggerType.Schedule, cron: '0 3 * * *' }],
    filters: {},
    options: { conflictStrategy: ConflictStrategy.NewerWins, deleteOrphans: true },
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    ...over,
  };
}

function step(
  id: string,
  type: WorkflowStep['type'],
  config: Record<string, unknown>,
): WorkflowStep {
  return { id, type, config, retryCount: 0, retryDelayMs: 5000 };
}

/** A Sicherung exactly as the simple builder writes it. */
function backupWorkflow(
  opts: {
    sources?: string[];
    destDir?: string;
    packed?: boolean;
    format?: string;
    keepCount?: number;
    triggers?: Trigger[];
  } = {},
): Workflow {
  const sources = opts.sources ?? ['E:\\a', 'E:\\b'];
  const destDir = opts.destDir ?? 'D:\\backup';
  return {
    id: 'w1',
    name: 'Sicherung',
    description: '',
    steps: [
      ...sources.map((p, i) => step(`source-${i + 1}`, 'source', { path: p })),
      step('backup-1', 'backup', {
        destDir,
        nameTemplate: 'backup-%YYYY-%MM-%DD',
        packed: opts.packed ?? true,
        format: opts.format ?? '7z',
      }),
      step('retention-1', 'retention', { destDir, keepCount: opts.keepCount ?? 7 }),
    ],
    edges: [],
    triggers: opts.triggers ?? [{ type: TriggerType.Schedule, cron: '0 3 * * *' }],
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
  };
}

/** The pre-v0.9 "Zip-Backup" shape: source → pack (fixed name) → destination. */
function legacyPackWorkflow(): Workflow {
  return pipelineWorkflow(
    [
      step('s', 'source', { path: 'E:\\a' }),
      step('p', 'pack', { format: 'zip', outputName: 'backup' }),
      step('d', 'destination', { path: 'D:\\bak' }),
    ],
    [{ type: TriggerType.Schedule, cron: '0 3 * * *' }],
  );
}

function pipelineWorkflow(steps: WorkflowStep[], triggers: Trigger[]): Workflow {
  return {
    id: 'w2',
    name: 'Pipeline',
    description: '',
    steps,
    edges: [],
    triggers,
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
  };
}

describe('describeJob (de)', () => {
  let t: TFunction;
  beforeAll(async () => {
    t = await realT('de');
  });

  describe('What line', () => {
    it('describes a mirror job with a daily schedule in two plain lines', () => {
      expect(describeJob(job(), undefined, t)).toEqual({
        what: 'Spiegeln von E:\\backup nach D:\\backup',
        when: 'Täglich um 03:00',
      });
    });

    it.each([
      [JobType.Backup, 'Kopieren von E:\\backup nach D:\\backup'],
      [JobType.SyncOne, 'Spiegeln von E:\\backup nach D:\\backup'],
      [JobType.SyncTwo, 'Abgleichen zwischen E:\\backup und D:\\backup'],
    ])('job type %s gets its own full sentence', (type, expected) => {
      expect(describeJob(job({ type }), undefined, t)?.what).toBe(expected);
    });

    // A one-way job that never deletes is no mirror: the destination keeps
    // what the source dropped. Older wizards and the REST API write it.
    it('a one-way job without orphan deletion reads as copying, not mirroring', () => {
      const summary = describeJob(
        job({ options: { conflictStrategy: ConflictStrategy.NewerWins, deleteOrphans: false } }),
        undefined,
        t,
      );
      expect(summary?.what).toBe('Kopieren von E:\\backup nach D:\\backup');
    });

    it('a backup workflow lists every source, comma-joined', () => {
      const summary = describeJob(undefined, backupWorkflow(), t);
      expect(summary?.what).toBe('Sichern von E:\\a, E:\\b nach D:\\backup');
    });

    it('a job with a non-local source gets no What line, but still a When line', () => {
      const remote = job({
        source: {
          type: 'ftp',
          host: 'nas',
          port: 21,
          username: 'u',
          password: 'p',
          path: '/share',
          secure: true,
        },
      });
      const summary = describeJob(remote, undefined, t);
      expect(summary?.what).toBeUndefined();
      expect(summary?.when).toBe('Täglich um 03:00');
    });

    it('a pipeline workflow without a source step gets no What line, but a When line', () => {
      const w = pipelineWorkflow(
        [step('wait-1', 'wait', { ms: 1000 })],
        [{ type: TriggerType.Schedule, cron: '0 3 * * *' }],
      );
      const summary = describeJob(undefined, w, t);
      expect(summary?.what).toBeUndefined();
      expect(summary?.details).toBeUndefined();
      expect(summary?.when).toBe('Täglich um 03:00');
    });

    it('a pipeline workflow the simple builder cannot map (source → copy → destination) gets no What line', () => {
      const w = pipelineWorkflow(
        [
          step('s', 'source', { path: 'E:\\a' }),
          step('c', 'copy', {}),
          step('d', 'destination', { path: 'D:\\b' }),
        ],
        [{ type: TriggerType.FileWatcher }],
      );
      const summary = describeJob(undefined, w, t);
      expect(summary?.what).toBeUndefined();
      expect(summary?.when).toBe('Automatisch bei Änderungen');
    });

    it('a backup without a destination folder never renders a dangling "nach"', () => {
      const summary = describeJob(undefined, backupWorkflow({ destDir: '' }), t);
      expect(summary?.what).toBeUndefined();
    });

    it('returns null when there is nothing to describe', () => {
      expect(describeJob(undefined, undefined, t)).toBeNull();
    });
  });

  describe('When line', () => {
    it('file-event triggers read as "Automatisch bei Änderungen"', () => {
      const summary = describeJob(
        job({ triggers: [{ type: TriggerType.FileWatcher }, { type: TriggerType.FileAdded }] }),
        undefined,
        t,
      );
      expect(summary?.when).toBe('Automatisch bei Änderungen');
    });

    it('a manual trigger reads as "Nur manuell"', () => {
      expect(
        describeJob(job({ triggers: [{ type: TriggerType.Manual }] }), undefined, t)?.when,
      ).toBe('Nur manuell');
    });

    it('no trigger at all reads as "Nur manuell"', () => {
      expect(describeJob(job({ triggers: [] }), undefined, t)?.when).toBe('Nur manuell');
    });

    it('lists a system-start trigger after the schedule', () => {
      const summary = describeJob(
        job({
          triggers: [
            { type: TriggerType.SystemStart },
            { type: TriggerType.Schedule, cron: '0 3 * * *' },
          ],
        }),
        undefined,
        t,
      );
      expect(summary?.when).toBe('Täglich um 03:00, beim Systemstart');
    });

    it('lists a shutdown trigger after the automatic one', () => {
      const summary = describeJob(
        job({
          triggers: [{ type: TriggerType.FileWatcher }, { type: TriggerType.SystemShutdown }],
        }),
        undefined,
        t,
      );
      expect(summary?.when).toBe('Automatisch bei Änderungen, beim Herunterfahren');
    });

    it('a line that starts with a system trigger starts with a capital letter', () => {
      const summary = describeJob(
        job({ triggers: [{ type: TriggerType.SystemStart }, { type: TriggerType.Manual }] }),
        undefined,
        t,
      );
      expect(summary?.when).toBe('Beim Systemstart');
    });

    it('a cron the schedule picker cannot map reads "Nach Zeitplan" — never the cron text', () => {
      // Quarterly: the month field is beyond the picker.
      const cron = '0 3 1 */3 *';
      const summary = describeJob(
        job({ triggers: [{ type: TriggerType.Schedule, cron }] }),
        undefined,
        t,
      );
      expect(summary?.when).toBe('Nach Zeitplan');
      expect(summary?.when).not.toContain('*');
    });

    it('a Monday-to-Friday cron reads in words (#158)', () => {
      const summary = describeJob(
        job({ triggers: [{ type: TriggerType.Schedule, cron: '0 3 * * 1-5' }] }),
        undefined,
        t,
      );
      expect(summary?.when).toBe('Montag bis Freitag um 03:00');
    });

    it('describes a weekly schedule in words', () => {
      const summary = describeJob(
        job({ triggers: [{ type: TriggerType.Schedule, cron: '30 14 * * 5' }] }),
        undefined,
        t,
      );
      expect(summary?.when).toBe('Jeden Fr um 14:30');
    });
  });

  describe('Details line (Sicherung only)', () => {
    it('two sources, 7z, keep 7 → format label + retention', () => {
      expect(describeJob(undefined, backupWorkflow(), t)).toEqual({
        what: 'Sichern von E:\\a, E:\\b nach D:\\backup',
        when: 'Täglich um 03:00',
        details: '7-Zip (.7z), die letzten 7 behalten',
      });
    });

    it('unpacked + keepCount 0 → "Ungepackt (Ordner), alle behalten"', () => {
      const summary = describeJob(undefined, backupWorkflow({ packed: false, keepCount: 0 }), t);
      expect(summary?.details).toBe('Ungepackt (Ordner), alle behalten');
    });

    it('keepCount 1 uses the singular form', () => {
      const summary = describeJob(undefined, backupWorkflow({ format: 'zip', keepCount: 1 }), t);
      expect(summary?.details).toBe('ZIP (.zip), nur die letzte behalten');
    });

    it('tar.gz uses its existing label', () => {
      const summary = describeJob(undefined, backupWorkflow({ format: 'tar.gz', keepCount: 3 }), t);
      expect(summary?.details).toBe('tar.gz, die letzten 3 behalten');
    });

    // The pre-v0.9 "Zip-Backup" shape (and the pipeline editor's pack step)
    // writes one fixed file name and replaces it on every run. There is no
    // history to keep, so the card must not promise "alle behalten".
    it('a legacy pack workflow says the archive is replaced on every run', () => {
      const summary = describeJob(undefined, legacyPackWorkflow(), t);
      expect(summary).toEqual({
        what: 'Sichern von E:\\a nach D:\\bak',
        when: 'Täglich um 03:00',
        details: 'ZIP (.zip), wird bei jedem Lauf überschrieben',
      });
    });

    it('a sync job has no details line', () => {
      expect(describeJob(job(), undefined, t)?.details).toBeUndefined();
    });
  });

  // The card renders this on every job of the Jobs page: a row the builder
  // cannot read must cost its own What line, never the whole page. Found by
  // 04-screenshots.spec.ts, whose mocks use an older shape (no source /
  // destination, `cronExpression` instead of `cron`) — the page crashed.
  describe('malformed rows', () => {
    const malformed = {
      ...job(),
      source: undefined,
      destination: undefined,
      triggers: [{ type: TriggerType.Schedule, cronExpression: '0 2 * * *' }],
    } as unknown as Job;

    it('does not throw for a job without source / destination', () => {
      expect(() => describeJob(malformed, undefined, t)).not.toThrow();
    });

    it('drops only the What line and falls back to "Nach Zeitplan"', () => {
      expect(describeJob(malformed, undefined, t)).toEqual({ when: 'Nach Zeitplan' });
    });
  });
});

describe('describeJob (en)', () => {
  let t: TFunction;
  beforeAll(async () => {
    t = await realT('en');
  });

  it('keeps POSIX paths intact (no HTML escaping of "/")', () => {
    const summary = describeJob(
      job({
        source: { type: 'local', path: '/home/anna/Documents' },
        destination: { type: 'local', path: '/mnt/backup' },
        triggers: [{ type: TriggerType.Manual }],
      }),
      undefined,
      t,
    );
    expect(summary).toEqual({
      what: 'Mirror /home/anna/Documents to /mnt/backup',
      when: 'Manual only',
    });
  });

  it('says a legacy pack archive is replaced on every run', () => {
    expect(describeJob(undefined, legacyPackWorkflow(), t)?.details).toBe(
      'ZIP (.zip), replaced on every run',
    );
  });

  it('pluralises the retention count', () => {
    expect(describeJob(undefined, backupWorkflow({ keepCount: 1 }), t)?.details).toBe(
      '7-Zip (.7z), keep only the latest',
    );
    expect(describeJob(undefined, backupWorkflow({ keepCount: 5 }), t)?.details).toBe(
      '7-Zip (.7z), keep the last 5',
    );
  });
});

describe('describeJob — every locale resolves every line', () => {
  it.each(Object.keys(LOCALES) as Lang[])('%s renders no raw keys', async (lng) => {
    const t = await realT(lng);
    const samples = [
      describeJob(job({ type: JobType.Backup }), undefined, t),
      describeJob(job({ type: JobType.SyncOne }), undefined, t),
      describeJob(job({ type: JobType.SyncTwo, triggers: [] }), undefined, t),
      describeJob(
        job({
          triggers: [{ type: TriggerType.SystemStart }, { type: TriggerType.SystemShutdown }],
        }),
        undefined,
        t,
      ),
      describeJob(undefined, backupWorkflow({ keepCount: 1 }), t),
      describeJob(undefined, backupWorkflow({ keepCount: 7 }), t),
      describeJob(undefined, backupWorkflow({ packed: false, keepCount: 0 }), t),
      describeJob(undefined, legacyPackWorkflow(), t),
      describeJob(
        job({ options: { conflictStrategy: ConflictStrategy.NewerWins, deleteOrphans: false } }),
        undefined,
        t,
      ),
    ];
    for (const s of samples) {
      for (const line of [s?.what, s?.when, s?.details]) {
        if (line === undefined) continue;
        expect(line).not.toMatch(/jobs\.|simpleJob\.|schedule\./);
        expect(line).not.toMatch(/\{\{|\}\}/);
      }
    }
  });
});
