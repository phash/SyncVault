// ---------------------------------------------------------------------------
// SyncVault — Simple Job mapping tests
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { JobType, TriggerType, ConflictStrategy } from '@syncvault/core';
import type { Job } from '@syncvault/core';
import {
  buildJobPayload,
  validateSimpleForm,
  defaultSimpleForm,
  jobToSimpleForm,
  applyTemplate,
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

  it('mode=zip → workflow with a pack step (format zip) named after the job', () => {
    const r = buildJobPayload(form({ mode: 'zip', name: 'Archive' }));
    expect(r.kind).toBe('workflow');
    if (r.kind !== 'workflow') return;
    const pack = r.payload.steps.find((s) => s.type === 'pack');
    expect(pack).toBeTruthy();
    expect(pack?.config).toMatchObject({ format: 'zip' });
    expect(String(pack?.config['outputName'])).toContain('Archive');
    expect(r.payload.steps.some((s) => s.type === 'source')).toBe(true);
    expect(r.payload.steps.some((s) => s.type === 'destination')).toBe(true);
    // source → pack → destination
    expect(r.payload.edges).toHaveLength(2);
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
  it('multiple sources → createWorkflow with one source step each', () => {
    const r = buildJobPayload(form({ sources: ['C:\\a', 'C:\\b'] }));
    expect(r.kind).toBe('workflow');
    if (r.kind !== 'workflow') return;
    expect(r.payload.steps.filter((s) => s.type === 'source')).toHaveLength(2);
    expect(r.payload.steps.some((s) => s.type === 'copy')).toBe(true);
    expect(r.payload.steps.some((s) => s.type === 'destination')).toBe(true);
    expect(r.payload.edges).toHaveLength(3);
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
        retryCount: 3,
        retryDelayMs: 5000,
        versionBackup: false,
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
        retryCount: 3,
        retryDelayMs: 5000,
        versionBackup: false,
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
        'zip',
        'custom',
      ]),
    );
  });

  it('applyTemplate("two-way") merges mode + when onto defaults', () => {
    const f = applyTemplate('two-way');
    expect(f.mode).toBe('two-way');
    expect(f.when).toBe('auto');
  });

  it('applyTemplate("zip") selects the zip mode', () => {
    expect(applyTemplate('zip').mode).toBe('zip');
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
