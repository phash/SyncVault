// ---------------------------------------------------------------------------
// SyncVault — Simple Job mapping tests
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import {
  JobType,
  TriggerType,
  ConflictStrategy,
  WorkflowStepSchema,
  JobSchema,
} from '@syncvault/core';
import type { Job, Workflow } from '@syncvault/core';
import {
  buildJobPayload,
  validateSimpleForm,
  defaultSimpleForm,
  jobToSimpleForm,
  workflowToSimpleForm,
  applyTemplate,
  previewBackupPath,
  SIMPLE_TEMPLATES,
  type SimpleJobForm,
} from './simple-job-mapping.js';

function form(over: Partial<SimpleJobForm> = {}): SimpleJobForm {
  return {
    ...defaultSimpleForm(),
    name: 'B',
    sources: ['C:\\a'],
    destination: 'D:\\b',
    ...over,
  };
}

describe('buildJobPayload — mode', () => {
  it('single source → createJob payload, mode=copy → Backup, no orphan delete', () => {
    const r = buildJobPayload(form({ mode: 'copy', when: 'manual' }));
    expect(r.kind).toBe('job');
    if (r.kind !== 'job') return;
    expect(r.payload.type).toBe(JobType.Backup);
    expect(r.payload.source).toEqual({ type: 'local', path: 'C:\\a' });
    expect(r.payload.destination).toEqual({ type: 'local', path: 'D:\\b' });
    expect(r.payload.options.deleteOrphans).toBe(false);
    expect(r.payload.triggers).toEqual([{ type: TriggerType.Manual }]);
  });

  it('mode=mirror → SyncOne + deleteOrphans=true', () => {
    const r = buildJobPayload(form({ mode: 'mirror' }));
    if (r.kind !== 'job') throw new Error('expected job');
    expect(r.payload.type).toBe(JobType.SyncOne);
    expect(r.payload.options.deleteOrphans).toBe(true);
  });

  it('mode=two-way → SyncTwo (bidirectional)', () => {
    const r = buildJobPayload(form({ mode: 'two-way' }));
    if (r.kind !== 'job') throw new Error('expected job');
    expect(r.payload.type).toBe(JobType.SyncTwo);
  });

  // Detailed compile-shape coverage (steps, edge condition, step configs,
  // path preview) lives in the "backup mode" describe block below — this
  // mode replaced the old zip-only mode (see ENGINE-B1-adjacent Task 8).
  it('mode=backup → workflow, not a single-source job', () => {
    const r = buildJobPayload(form({ mode: 'backup', name: 'Archive', nameTemplate: 'Archive' }));
    expect(r.kind).toBe('workflow');
    if (r.kind !== 'workflow') return;
    expect(r.payload.steps.some((s) => s.type === 'backup')).toBe(true);
    expect(r.payload.steps.some((s) => s.type === 'retention')).toBe(true);
  });
});

describe('buildJobPayload — when / events', () => {
  it('when=auto, only changed → FileWatcher only', () => {
    const r = buildJobPayload(
      form({ when: 'auto', events: { changed: true, added: false, deleted: false } }),
    );
    if (r.kind !== 'job') throw new Error('expected job');
    expect(r.payload.triggers).toEqual([{ type: TriggerType.FileWatcher }]);
  });

  it('when=auto, only new → FileAdded only', () => {
    const r = buildJobPayload(
      form({ when: 'auto', events: { changed: false, added: true, deleted: false } }),
    );
    if (r.kind !== 'job') throw new Error('expected job');
    expect(r.payload.triggers).toEqual([{ type: TriggerType.FileAdded }]);
  });

  it('when=auto with deleted → includes FileDeleted', () => {
    const r = buildJobPayload(
      form({ when: 'auto', events: { changed: true, added: true, deleted: true } }),
    );
    if (r.kind !== 'job') throw new Error('expected job');
    const types = r.payload.triggers.map((t) => t.type);
    expect(types).toEqual([
      TriggerType.FileWatcher,
      TriggerType.FileAdded,
      TriggerType.FileDeleted,
    ]);
  });

  it('when=schedule → Schedule trigger with cron', () => {
    const r = buildJobPayload(form({ when: 'schedule', cron: '0 3 * * *' }));
    if (r.kind !== 'job') throw new Error('expected job');
    expect(r.payload.triggers).toEqual([{ type: TriggerType.Schedule, cron: '0 3 * * *' }]);
  });

  it('when=manual → Manual trigger', () => {
    const r = buildJobPayload(form({ when: 'manual' }));
    if (r.kind !== 'job') throw new Error('expected job');
    expect(r.payload.triggers).toEqual([{ type: TriggerType.Manual }]);
  });
});

describe('buildJobPayload — sources / filters', () => {
  // CORE-7: the multi-source SYNC branch used to emit a `copy` step carrying
  // conflictStrategy/deleteOrphans/filters and a `destination` step carrying
  // `type` — both configs are `.strict()`, so every such workflow was a 400
  // on save. Multiple folders are a Sicherung feature; a sync job has
  // exactly one source.
  it.each(['copy', 'mirror', 'two-way'] as const)(
    'refuses multiple sources for mode=%s in validation',
    (mode) => {
      const e = validateSimpleForm(form({ mode, sources: ['C:\\a', 'C:\\b'] }));
      expect(e.sources).toBe('simpleJob.error.multiSourceBackupOnly');
    },
  );

  it.each(['copy', 'mirror', 'two-way'] as const)(
    'buildJobPayload throws instead of producing an unsavable workflow for mode=%s',
    (mode) => {
      expect(() => buildJobPayload(form({ mode, sources: ['C:\\a', 'C:\\b'] }))).toThrow();
    },
  );

  it('still allows several folders for a Sicherung', () => {
    const e = validateSimpleForm(
      form({
        mode: 'backup',
        sources: ['C:\\a', 'C:\\b'],
        nameTemplate: 'x_%YYYY%MM%DD',
      }),
    );
    expect(e.sources).toBeUndefined();
  });

  it('blank extra source rows do not count as a second folder', () => {
    const e = validateSimpleForm(form({ mode: 'copy', sources: ['C:\\a', '  '] }));
    expect(e.sources).toBeUndefined();
  });

  it('include/exclude/hidden map into filters', () => {
    const r = buildJobPayload(
      form({ include: ['*.txt'], exclude: ['*.tmp'], includeHidden: true }),
    );
    if (r.kind !== 'job') throw new Error('expected job');
    expect(r.payload.filters).toEqual({
      include: ['*.txt'],
      exclude: ['*.tmp'],
      includeHidden: true,
    });
  });

  it('trims the job name', () => {
    const r = buildJobPayload(form({ name: '  Backup  ' }));
    if (r.kind !== 'job') throw new Error('expected job');
    expect(r.payload.name).toBe('Backup');
  });
});

describe('validateSimpleForm', () => {
  it('flags empty name, no sources, empty destination', () => {
    const e = validateSimpleForm({ ...defaultSimpleForm() });
    expect(e.name).toBeTruthy();
    expect(e.sources).toBeTruthy();
    expect(e.destination).toBeTruthy();
  });

  it('rejects source equal to destination', () => {
    const e = validateSimpleForm(form({ sources: ['C:\\x'], destination: 'C:\\x' }));
    expect(e.destination).toBeTruthy();
  });

  it('flags auto with no event selected', () => {
    const e = validateSimpleForm(
      form({ when: 'auto', events: { changed: false, added: false, deleted: false } }),
    );
    expect(e.events).toBeTruthy();
  });

  it('requires a cron when scheduled', () => {
    const e = validateSimpleForm(form({ when: 'schedule', cron: '' }));
    expect(e.cron).toBeTruthy();
  });

  // Review 2026-11-12 #50: any non-empty text was accepted and saved; the
  // scheduler refused it later and the job never ran on its schedule.
  it.each(['0 2 * *', '0 25 * * *', 'NaN 0 * * *', 'jeden Tag um 3'])(
    'refuses a schedule that cannot run: %s',
    (cron) => {
      const e = validateSimpleForm(form({ when: 'schedule', cron }));
      expect(e.cron).toBe('simpleJob.error.cronInvalid');
    },
  );

  it.each(['0 2 * * *', '*/5 * * * *', '*/10 * * * * *', '30 18 * * 1-5'])(
    'accepts the schedule %s',
    (cron) => {
      expect(validateSimpleForm(form({ when: 'schedule', cron })).cron).toBeUndefined();
    },
  );

  it('does not judge the schedule of a job that is not scheduled', () => {
    expect(validateSimpleForm(form({ when: 'manual', cron: 'kaputt' })).cron).toBeUndefined();
  });

  it('accepts a complete form', () => {
    expect(Object.keys(validateSimpleForm(form())).length).toBe(0);
  });
});

describe('jobToSimpleForm', () => {
  it('round-trips a simple local backup job (manual)', () => {
    const job = {
      id: '1',
      name: 'B',
      description: '',
      type: JobType.Backup,
      source: { type: 'local', path: 'C:\\a' },
      destination: { type: 'local', path: 'D:\\b' },
      triggers: [{ type: TriggerType.Manual }],
      filters: {},
      options: {
        conflictStrategy: ConflictStrategy.NewerWins,
        deleteOrphans: false,
      },
      enabled: true,
      createdAt: 0,
      updatedAt: 0,
    } as Job;
    const f = jobToSimpleForm(job);
    expect(f?.sources).toEqual(['C:\\a']);
    expect(f?.destination).toBe('D:\\b');
    expect(f?.mode).toBe('copy');
    expect(f?.when).toBe('manual');
  });

  it('maps file-watch triggers back to when=auto + events', () => {
    const job = {
      id: '1',
      name: 'B',
      description: '',
      type: JobType.SyncOne,
      source: { type: 'local', path: 'C:\\a' },
      destination: { type: 'local', path: 'D:\\b' },
      triggers: [{ type: TriggerType.FileWatcher }, { type: TriggerType.FileDeleted }],
      filters: {},
      options: {
        conflictStrategy: ConflictStrategy.NewerWins,
        deleteOrphans: true,
      },
      enabled: true,
      createdAt: 0,
      updatedAt: 0,
    } as Job;
    const f = jobToSimpleForm(job);
    expect(f?.mode).toBe('mirror');
    expect(f?.when).toBe('auto');
    expect(f?.events).toEqual({ changed: true, added: false, deleted: true });
  });

  it('returns null for a non-local source', () => {
    const job = {
      source: { type: 'ftp' },
      destination: { type: 'local', path: 'x' },
    } as unknown as Job;
    expect(jobToSimpleForm(job)).toBeNull();
  });
});

describe('SIMPLE_TEMPLATES / applyTemplate', () => {
  it('includes the key presets', () => {
    const ids = SIMPLE_TEMPLATES.map((t) => t.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        'copy-change',
        'copy-schedule',
        'two-way',
        'mirror',
        'backup',
        'custom',
      ]),
    );
  });

  it('applyTemplate("two-way") merges mode + when onto defaults', () => {
    const f = applyTemplate('two-way');
    expect(f.mode).toBe('two-way');
    expect(f.when).toBe('auto');
  });

  it('applyTemplate("backup") selects the backup mode', () => {
    expect(applyTemplate('backup').mode).toBe('backup');
  });

  it('applyTemplate("custom") returns a clean default form', () => {
    const f = applyTemplate('custom');
    expect(f.mode).toBe('copy');
    expect(f.sources).toEqual([]);
  });

  it('applyTemplate(unknown) falls back to defaults', () => {
    expect(applyTemplate('nope').mode).toBe('copy');
  });
});

describe('backup mode', () => {
  function form(): SimpleJobForm {
    return {
      ...defaultSimpleForm(),
      name: 'meinesicherung',
      sources: ['c:\\a', 'c:\\b'],
      destination: 'd:\\sicherung',
      mode: 'backup',
      when: 'schedule',
      cron: '0 3 * * *',
      packed: true,
      packFormat: '7z',
      nameTemplate: 'meinesicherung_%YYYY%MM%DD',
      keepCount: 3,
    };
  }

  it('compiles to source-per-folder → backup → retention', () => {
    const built = buildJobPayload(form());
    expect(built.kind).toBe('workflow');
    if (built.kind !== 'workflow') return;

    expect(built.payload.steps.map((s) => s.type)).toEqual([
      'source',
      'source',
      'backup',
      'retention',
    ]);
  });

  it('joins backup to retention with an on-success edge', () => {
    const built = buildJobPayload(form());
    if (built.kind !== 'workflow') return;
    const edge = built.payload.edges.find((e) => e.to === 'retention-1');
    expect(edge?.from).toBe('backup-1');
    expect(edge?.condition).toBe('on-success');
  });

  it('carries the template, format and keep count into the step configs', () => {
    const built = buildJobPayload(form());
    if (built.kind !== 'workflow') return;
    const backup = built.payload.steps.find((s) => s.id === 'backup-1');
    const retention = built.payload.steps.find((s) => s.id === 'retention-1');
    expect(backup?.config).toMatchObject({
      destDir: 'd:\\sicherung',
      nameTemplate: 'meinesicherung_%YYYY%MM%DD',
      packed: true,
      format: '7z',
    });
    expect(retention?.config).toMatchObject({ destDir: 'd:\\sicherung', keepCount: 3 });
  });

  it('stays a workflow even with a single source folder', () => {
    const built = buildJobPayload({ ...form(), sources: ['c:\\a'] });
    expect(built.kind).toBe('workflow');
  });

  it('sets packed false for the unpacked choice', () => {
    const built = buildJobPayload({ ...form(), packed: false });
    if (built.kind !== 'workflow') return;
    expect(built.payload.steps.find((s) => s.id === 'backup-1')?.config).toMatchObject({
      packed: false,
    });
  });

  it('previews the next artifact path', () => {
    expect(previewBackupPath(form(), new Date(2026, 8, 5))).toBe(
      'd:\\sicherung\\meinesicherung_20260905.7z',
    );
  });

  it('previews a folder path when unpacked', () => {
    expect(previewBackupPath({ ...form(), packed: false }, new Date(2026, 8, 5))).toBe(
      'd:\\sicherung\\meinesicherung_20260905',
    );
  });
});

describe('backup mode validation', () => {
  const base = {
    ...defaultSimpleForm(),
    name: 'x',
    sources: ['c:\\a'],
    destination: 'd:\\s',
    mode: 'backup' as const,
  };

  it('rejects an empty name template', () => {
    expect(validateSimpleForm({ ...base, nameTemplate: '' }).nameTemplate).toBeTruthy();
  });

  it('rejects a template with a forbidden character', () => {
    expect(validateSimpleForm({ ...base, nameTemplate: 'a:b' }).nameTemplate).toBeTruthy();
  });

  it('rejects a keep count above 999', () => {
    expect(validateSimpleForm({ ...base, keepCount: 1000 }).keepCount).toBeTruthy();
  });

  it('rejects a destination inside one of the sources', () => {
    // Otherwise the second run backs up the first run's backup.
    const errors = validateSimpleForm({ ...base, sources: ['c:\\a'], destination: 'c:\\a\\sich' });
    expect(errors.destination).toBeTruthy();
  });

  it('rejects an unrecognised pack format when packed (e.g. a legacy tar.bz2 value)', () => {
    // Runtime-only cast, same justification as the two in
    // workflowToSimpleForm: SimpleJobForm['packFormat'] narrows to the
    // three current members, but workflowToSimpleForm's legacy branch
    // (reading an old `pack` step) can still produce a string outside it.
    // This must be caught here, before it ever reaches the server
    // unconstrained.
    const legacyValue = 'tar.bz2' as SimpleJobForm['packFormat'];
    const errors = validateSimpleForm({ ...base, packed: true, packFormat: legacyValue });
    expect(errors.packFormat).toBeTruthy();
  });

  it('does not flag packFormat when unpacked is chosen, even if the stored value is stale', () => {
    // Runtime-only cast — see comment above.
    const legacyValue = 'tar.bz2' as SimpleJobForm['packFormat'];
    const errors = validateSimpleForm({ ...base, packed: false, packFormat: legacyValue });
    expect(errors.packFormat).toBeUndefined();
  });

  it('accepts every current packFormat member when packed', () => {
    for (const packFormat of ['7z', 'zip', 'tar.gz'] as const) {
      expect(
        validateSimpleForm({ ...base, nameTemplate: 'x', packed: true, packFormat }).packFormat,
      ).toBeUndefined();
    }
  });
});

describe('backup mode — include/exclude filters actually reach the workflow', () => {
  function backupForm(over: Partial<SimpleJobForm> = {}): SimpleJobForm {
    return {
      ...defaultSimpleForm(),
      name: 'meinesicherung',
      sources: ['c:\\a'],
      destination: 'd:\\sicherung',
      mode: 'backup',
      nameTemplate: 'meinesicherung_%YYYY%MM%DD',
      keepCount: 3,
      ...over,
    };
  }

  it('emits a filter step between the sources and the backup', () => {
    // THE REGRESSION THIS PINS. `buildJobPayload` computed `filters` and never
    // used them in the backup branch, while the UI kept rendering the
    // "Erweiterte Optionen" fields — so a user who excluded
    // `node_modules, *.iso` got all of it backed up and was told nothing.
    const built = buildJobPayload(backupForm({ exclude: ['node_modules', '*.iso'] }));
    expect(built.kind).toBe('workflow');
    if (built.kind !== 'workflow') return;

    expect(built.payload.steps.map((s) => s.type)).toEqual([
      'source',
      'filter',
      'backup',
      'retention',
    ]);

    const filter = built.payload.steps.find((s) => s.type === 'filter');
    expect(filter?.config['exclude']).toBe('node_modules,*.iso');
    // Every source feeds the FILTER, and the filter feeds the backup —
    // a filter step wired anywhere else would not remove a single file.
    const toFilter = built.payload.edges.filter((e) => e.to === filter?.id);
    expect(toFilter.map((e) => e.from)).toEqual(['source-1']);
    expect(built.payload.edges.some((e) => e.from === filter?.id && e.to === 'backup-1')).toBe(
      true,
    );
    expect(built.payload.edges.some((e) => e.from === 'source-1' && e.to === 'backup-1')).toBe(
      false,
    );
  });

  it('routes EVERY source through the filter, not just the first', () => {
    const built = buildJobPayload(backupForm({ sources: ['c:\\a', 'c:\\b'], include: ['*.docx'] }));
    if (built.kind !== 'workflow') return;
    const filter = built.payload.steps.find((s) => s.type === 'filter');
    expect(built.payload.edges.filter((e) => e.to === filter?.id).map((e) => e.from)).toEqual([
      'source-1',
      'source-2',
    ]);
    expect(filter?.config['include']).toBe('*.docx');
  });

  it('emits NO filter step when the user configured no patterns', () => {
    const built = buildJobPayload(backupForm());
    if (built.kind !== 'workflow') return;
    expect(built.payload.steps.map((s) => s.type)).toEqual(['source', 'backup', 'retention']);
  });

  it('always includes hidden files, so adding one exclude cannot silently drop dot-files', () => {
    // The filter step drops dot-files when `includeHidden` is false. Passing
    // the form default (false) through would mean typing `*.iso` quietly
    // removed `.env` / `.ssh` / `.gitignore` from the backup.
    const built = buildJobPayload(backupForm({ exclude: ['*.iso'], includeHidden: false }));
    if (built.kind !== 'workflow') return;
    const filter = built.payload.steps.find((s) => s.type === 'filter');
    expect(filter?.config['includeHidden']).toBe(true);
  });

  it('passes the real service schema with a filter step in the graph', () => {
    const built = buildJobPayload(backupForm({ include: ['*.docx'], exclude: ['~$*'] }));
    if (built.kind !== 'workflow') return;
    for (const step of built.payload.steps) {
      const parsed = WorkflowStepSchema.safeParse(step);
      expect(parsed.success, `step "${step.id}" (${step.type}) rejected`).toBe(true);
    }
  });

  it('round-trips the patterns, so reopening and saving does not drop the filter', () => {
    const built = buildJobPayload(
      backupForm({ include: ['*.docx', '*.pdf'], exclude: ['node_modules'] }),
    );
    if (built.kind !== 'workflow') return;

    const back = workflowToSimpleForm({
      id: 'wf1',
      createdAt: 0,
      updatedAt: 0,
      ...built.payload,
    } as unknown as Workflow);

    expect(back?.include).toEqual(['*.docx', '*.pdf']);
    expect(back?.exclude).toEqual(['node_modules']);

    // And re-saving what was read back reproduces the same filter step.
    const again = buildJobPayload(back!);
    if (again.kind !== 'workflow') return;
    const filter = again.payload.steps.find((s) => s.type === 'filter');
    expect(filter?.config['include']).toBe('*.docx,*.pdf');
    expect(filter?.config['exclude']).toBe('node_modules');
  });

  it('reads a Sicherung without a filter step back as empty pattern lists', () => {
    const built = buildJobPayload(backupForm());
    if (built.kind !== 'workflow') return;
    const back = workflowToSimpleForm({
      id: 'wf1',
      createdAt: 0,
      updatedAt: 0,
      ...built.payload,
    } as unknown as Workflow);
    expect(back?.include).toEqual([]);
    expect(back?.exclude).toEqual([]);
  });
});

describe('workflowToSimpleForm', () => {
  it('reads a stored Sicherung workflow back into the form', () => {
    const built = buildJobPayload({
      ...defaultSimpleForm(),
      name: 'meinesicherung',
      sources: ['c:\\a'],
      destination: 'd:\\sicherung',
      mode: 'backup',
      when: 'schedule',
      cron: '0 3 * * *',
      packed: true,
      packFormat: '7z',
      nameTemplate: 'meinesicherung_%YYYY%MM%DD',
      keepCount: 3,
    });
    if (built.kind !== 'workflow') return;

    const back = workflowToSimpleForm({
      id: 'wf1',
      createdAt: 0,
      updatedAt: 0,
      ...built.payload,
    } as unknown as Workflow);

    expect(back?.mode).toBe('backup');
    expect(back?.nameTemplate).toBe('meinesicherung_%YYYY%MM%DD');
    expect(back?.keepCount).toBe(3);
    expect(back?.sources).toEqual(['c:\\a']);
  });

  it('reads a legacy zip workflow as an unlimited-retention backup', () => {
    const legacy = {
      id: 'wf-old',
      name: 'alt',
      description: '',
      enabled: true,
      createdAt: 0,
      updatedAt: 0,
      triggers: [{ type: 'schedule', cron: '0 2 * * *' }],
      steps: [
        {
          id: 'source-1',
          type: 'source',
          config: { type: 'local', path: 'c:\\a' },
          retryCount: 0,
          retryDelayMs: 5000,
        },
        {
          id: 'pack-1',
          type: 'pack',
          config: { format: 'zip', outputName: 'alt.zip' },
          retryCount: 3,
          retryDelayMs: 5000,
        },
        {
          id: 'dest-1',
          type: 'destination',
          config: { type: 'local', path: 'd:\\alt' },
          retryCount: 0,
          retryDelayMs: 5000,
        },
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'pack-1', condition: 'always' },
        { id: 'e2', from: 'pack-1', to: 'dest-1', condition: 'always' },
      ],
    } as unknown as Workflow;

    const back = workflowToSimpleForm(legacy);
    expect(back?.mode).toBe('backup');
    expect(back?.packed).toBe(true);
    expect(back?.packFormat).toBe('zip');
    expect(back?.keepCount).toBe(0);
    expect(back?.nameTemplate).toBe('alt');
  });
});

// ---------------------------------------------------------------------------
// Schema round-trip
// ---------------------------------------------------------------------------
// Every other test in this file asserts on the SHAPE of the payload the
// builder produces. Not one of them ever fed that payload to the schema the
// service actually validates with — and that gap hid a defect that made the
// Sicherung unsavable: the `source` step carried `config.type = 'local'`,
// `SourceConfigSchema` is `.strict()`, and `POST /api/workflows` answered
// every single save with 400 `Unrecognized key: "type"`. It was the real-sync
// e2e (`17-backup-action.spec.ts`) that finally surfaced it.
//
// So: parse the produced steps with the real `WorkflowStepSchema`. A shape
// assertion cannot replace this, because the failure mode is an extra key
// that every shape assertion is happy to ignore.
//
// The multi-source COPY workflow that used to have the same class of defect
// is no longer produced at all (CORE-7: several folders are Sicherung-only);
// the job branch is covered by the "every job branch" block at the end.
describe('buildJobPayload — the Sicherung workflow passes the real service schema', () => {
  const cases: Array<[string, Partial<SimpleJobForm>]> = [
    ['one source, packed 7z', { sources: ['C:\\a'] }],
    ['two sources, packed 7z', { sources: ['C:\\a', 'C:\\b'] }],
    ['unpacked run folder', { sources: ['C:\\a'], packed: false }],
    ['zip with unlimited retention', { sources: ['C:\\a'], packFormat: 'zip', keepCount: 0 }],
    ['tar.gz with a date template', { sources: ['C:\\a'], packFormat: 'tar.gz' }],
  ];

  for (const [label, over] of cases) {
    it(`accepts every step of: ${label}`, () => {
      const built = buildJobPayload(
        form({ mode: 'backup', nameTemplate: 'meinesicherung_%YYYY%MM%DD', ...over }),
      );
      expect(built.kind).toBe('workflow');
      if (built.kind !== 'workflow') return;

      for (const step of built.payload.steps) {
        const parsed = WorkflowStepSchema.safeParse(step);
        expect(
          parsed.success,
          `step "${step.id}" (${step.type}) rejected: ${
            parsed.success ? '' : JSON.stringify(parsed.error.issues)
          }`,
        ).toBe(true);
      }
    });
  }

  it('emits no location `type` key on the source step config', () => {
    const built = buildJobPayload(form({ mode: 'backup', sources: ['C:\\a', 'C:\\b'] }));
    expect(built.kind).toBe('workflow');
    if (built.kind !== 'workflow') return;
    for (const step of built.payload.steps.filter((s) => s.type === 'source')) {
      expect(Object.keys(step.config)).toEqual(['path']);
    }
  });
});

// ---------------------------------------------------------------------------
// IMPORTANT 9 — the recursive-self-backup guards
// ---------------------------------------------------------------------------
// A destination inside a source means run 2 archives run 1's artifact, run 3
// archives both, and the folder grows exponentially to ENOSPC. The guards
// compared with `dest.startsWith(source + '\\')` and exact `===`, both of
// which missed two ordinary spellings on the PRIMARY target platform.

describe('validateSimpleForm — destination inside a source', () => {
  function backupForm(sources: string[], destination: string): SimpleJobForm {
    return {
      ...defaultSimpleForm(),
      name: 'meinesicherung',
      sources,
      destination,
      mode: 'backup',
      when: 'manual',
      nameTemplate: 'meinesicherung_%YYYY%MM%DD',
    };
  }

  it('rejects a destination below a source that carries a trailing separator', () => {
    // `'C:\\Daten\\' + '\\'` is `C:\\Daten\\\\`, which no real path starts with.
    const errors = validateSimpleForm(backupForm(['C:\\Daten\\'], 'C:\\Daten\\Sicherung'));
    expect(errors.destination).toBe('simpleJob.error.destInsideSource');
  });

  it('rejects a destination below a source spelled in a different case', () => {
    const errors = validateSimpleForm(backupForm(['C:\\Daten'], 'c:\\daten\\Sicherung'));
    expect(errors.destination).toBe('simpleJob.error.destInsideSource');
  });

  it('rejects a destination that IS the source, however it is spelled', () => {
    const errors = validateSimpleForm(backupForm(['C:\\Daten\\'], 'c:\\DATEN'));
    expect(errors.destination).toBe('simpleJob.error.sameAsSource');
  });

  it('still accepts a sibling folder whose name merely starts the same way', () => {
    // `C:\Daten-Sicherung` is NOT inside `C:\Daten`; a prefix compare without
    // the separator would wrongly reject it.
    const errors = validateSimpleForm(backupForm(['C:\\Daten'], 'C:\\Daten-Sicherung'));
    expect(errors.destination).toBeUndefined();
  });

  it('does not fold case for POSIX paths, where /Daten and /daten differ', () => {
    // SyncVault ships an AppImage and a .deb. Folding case there would block a
    // legal configuration.
    const errors = validateSimpleForm(backupForm(['/daten'], '/Daten/sicherung'));
    expect(errors.destination).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// IMPORTANT 10 — reopening an auto-triggered Sicherung must not disarm it
// ---------------------------------------------------------------------------
// `workflowToSimpleForm` computed `when: schedule ? 'schedule' : 'manual'` and
// never reconstructed the FileWatcher / FileAdded / FileDeleted triggers,
// while the page offers all three `when` options in Sicherung mode. Opening
// such a job and pressing Save rewrote it as MANUAL — the automatic backup
// stopped firing and the card still showed it as enabled.

describe('workflowToSimpleForm — automatic triggers survive a round trip', () => {
  function autoSicherung(): Workflow {
    const built = buildJobPayload({
      ...defaultSimpleForm(),
      name: 'meinesicherung',
      sources: ['c:\\a'],
      destination: 'd:\\sicherung',
      mode: 'backup',
      when: 'auto',
      events: { changed: true, added: false, deleted: true },
      nameTemplate: 'meinesicherung_%YYYY%MM%DD',
      keepCount: 3,
    });
    if (built.kind !== 'workflow') throw new Error('expected a workflow payload');
    return { id: 'wf1', createdAt: 0, updatedAt: 0, ...built.payload } as unknown as Workflow;
  }

  it('reads the file-event triggers back as an auto job with the same events', () => {
    const back = workflowToSimpleForm(autoSicherung());
    expect(back?.when).toBe('auto');
    expect(back?.events).toEqual({ changed: true, added: false, deleted: true });
  });

  it('re-saving without touching anything keeps the same triggers', () => {
    const back = workflowToSimpleForm(autoSicherung());
    expect(back).not.toBeNull();
    const resaved = buildJobPayload(back!);
    expect(resaved.payload.triggers.map((t) => t.type)).toEqual([
      TriggerType.FileWatcher,
      TriggerType.FileDeleted,
    ]);
  });

  it('leaves a scheduled Sicherung on schedule, with the safe default events', () => {
    const built = buildJobPayload({
      ...defaultSimpleForm(),
      name: 'meinesicherung',
      sources: ['c:\\a'],
      destination: 'd:\\sicherung',
      mode: 'backup',
      when: 'schedule',
      cron: '0 3 * * *',
      nameTemplate: 'meinesicherung_%YYYY%MM%DD',
    });
    if (built.kind !== 'workflow') throw new Error('expected a workflow payload');
    const back = workflowToSimpleForm({
      id: 'wf1',
      createdAt: 0,
      updatedAt: 0,
      ...built.payload,
    } as unknown as Workflow);
    expect(back?.when).toBe('schedule');
    // Not blanked: switching the form to "automatisch" must not land on a
    // state that immediately fails its own validation.
    expect(back?.events).toEqual(defaultSimpleForm().events);
  });
});

// ---------------------------------------------------------------------------
// CORE-7 — EVERY branch the mapper can produce passes the real service schema
// ---------------------------------------------------------------------------
// The job branch is checked against `JobSchema` minus the server-assigned
// fields — the same building blocks the service's `CreateJobBodySchema` is
// made of (LocationSchema, TriggerSchema, FileFilterSchema, JobOptionsSchema).

describe('buildJobPayload — every job branch passes the real service schema', () => {
  const CreateJobLike = JobSchema.omit({ id: true, createdAt: true, updatedAt: true });
  const modes = ['copy', 'mirror', 'two-way'] as const;
  const whens: Array<Partial<SimpleJobForm>> = [
    { when: 'manual' },
    { when: 'schedule', cron: '0 3 * * *' },
    { when: 'auto', events: { changed: true, added: true, deleted: true } },
    { when: 'auto', events: { changed: true, added: false, deleted: false } },
  ];
  for (const mode of modes) {
    for (const w of whens) {
      for (const filters of [
        {},
        { include: ['*.txt'], exclude: ['*.tmp'], includeHidden: true },
      ] as Array<Partial<SimpleJobForm>>) {
        it(`mode=${mode} when=${String(w.when)} filters=${Object.keys(filters).length > 0}`, () => {
          const built = buildJobPayload(form({ mode, ...w, ...filters }));
          expect(built.kind).toBe('job');
          if (built.kind !== 'job') return;
          const parsed = CreateJobLike.safeParse(built.payload);
          expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues)).toBe(
            true,
          );
        });
      }
    }
  }

  it('every Sicherung variant (filters × sources × format) passes the step schema', () => {
    for (const sources of [['C:\\a'], ['C:\\a', 'C:\\b']]) {
      for (const pats of [{}, { include: ['*.docx'] }, { exclude: ['~$*'] }]) {
        for (const fmt of [
          { packed: true, packFormat: '7z' as const },
          { packed: true, packFormat: 'zip' as const },
          { packed: true, packFormat: 'tar.gz' as const },
          { packed: false },
        ]) {
          const built = buildJobPayload(
            form({ mode: 'backup', nameTemplate: 'n_%YYYY%MM%DD', sources, ...pats, ...fmt }),
          );
          expect(built.kind).toBe('workflow');
          if (built.kind !== 'workflow') continue;
          for (const step of built.payload.steps) {
            const parsed = WorkflowStepSchema.safeParse(step);
            expect(parsed.success, `${step.id} rejected`).toBe(true);
          }
        }
      }
    }
  });
});
