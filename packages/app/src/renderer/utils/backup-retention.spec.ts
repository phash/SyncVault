import { describe, it, expect } from 'vitest';
import {
  DEFAULT_KEEP_COUNT,
  unboundedBackupStepIds,
  withDefaultRetention,
  type RetentionGraphStep,
  type RetentionGraphEdge,
} from './backup-retention.js';

// Field feedback 2026-12 (WP6): a dated run folder written daily without a
// retention step filled a NAS in a week. These pin when the UI warns and what
// the one-click fix changes.

const backup = (id: string, destDir: string): RetentionGraphStep => ({
  id,
  type: 'backup',
  config: { destDir, nameTemplate: 'x', packed: false },
});
const retention = (id: string, keepCount: unknown, destDir?: string): RetentionGraphStep => ({
  id,
  type: 'retention',
  config: { ...(destDir === undefined ? {} : { destDir }), keepCount },
});
const source: RetentionGraphStep = { id: 's', type: 'source', config: { path: '/src' } };

describe('unboundedBackupStepIds', () => {
  it('flags a backup without any retention step', () => {
    expect(unboundedBackupStepIds([source, backup('b', '/nas')])).toEqual(['b']);
  });

  it('flags a backup whose retention keeps everything (keepCount 0)', () => {
    expect(unboundedBackupStepIds([backup('b', '/nas'), retention('r', 0, '/nas')])).toEqual(['b']);
  });

  it('accepts a retention with keepCount ≥ 1 for the same folder', () => {
    expect(unboundedBackupStepIds([backup('b', '/nas'), retention('r', 3, '/nas/')])).toEqual([]);
  });

  it('accepts a retention without a folder (prunes every destination)', () => {
    expect(unboundedBackupStepIds([backup('b', '/nas'), retention('r', 2)])).toEqual([]);
  });

  it('flags a backup whose only retention prunes ANOTHER folder', () => {
    expect(unboundedBackupStepIds([backup('b', '/nas'), retention('r', 3, '/usb')])).toEqual(['b']);
  });

  it('treats a non-numeric or non-finite keepCount as unlimited', () => {
    expect(unboundedBackupStepIds([backup('b', '/nas'), retention('r', 'x', '/nas')])).toEqual([
      'b',
    ]);
    expect(
      unboundedBackupStepIds([backup('b', '/nas'), retention('r', Number.NaN, '/nas')]),
    ).toEqual(['b']);
  });

  it('accepts a numeric string from the editor form', () => {
    expect(unboundedBackupStepIds([backup('b', '/nas'), retention('r', '5', '/nas')])).toEqual([]);
  });

  it('ignores workflows without a backup step', () => {
    expect(unboundedBackupStepIds([source])).toEqual([]);
  });
});

describe('withDefaultRetention', () => {
  const edges: RetentionGraphEdge[] = [{ id: 'e1', from: 's', to: 'b', condition: 'always' }];

  it('the default is the simple builder default', () => {
    expect(DEFAULT_KEEP_COUNT).toBe(3);
  });

  it('adds a retention step after the backup, on-success, for its folder', () => {
    const out = withDefaultRetention([source, backup('b', '/nas')], edges);
    const added = out.steps.find((s) => s.type === 'retention');
    expect(added?.config).toEqual({ destDir: '/nas', keepCount: DEFAULT_KEEP_COUNT });
    expect(out.edges).toContainEqual(
      expect.objectContaining({ from: 'b', to: added?.id, condition: 'on-success' }),
    );
    expect(out.addedStepIds).toEqual([added?.id]);
    expect(unboundedBackupStepIds(out.steps)).toEqual([]);
  });

  it('sets keepCount on an existing unlimited retention instead of adding one', () => {
    const out = withDefaultRetention(
      [source, backup('b', '/nas'), retention('r', 0, '/nas')],
      [...edges, { id: 'e2', from: 'b', to: 'r', condition: 'on-success' }],
    );
    expect(out.steps.filter((s) => s.type === 'retention')).toHaveLength(1);
    expect(out.steps.find((s) => s.id === 'r')?.config).toEqual({
      destDir: '/nas',
      keepCount: DEFAULT_KEEP_COUNT,
    });
    expect(out.edges).toHaveLength(2);
    expect(out.addedStepIds).toEqual([]);
  });

  it('never lowers a retention the user already set', () => {
    const steps = [backup('b', '/nas'), retention('r', 10, '/nas'), backup('c', '/usb')];
    const out = withDefaultRetention(steps, []);
    expect(out.steps.find((s) => s.id === 'r')?.config['keepCount']).toBe(10);
    expect(unboundedBackupStepIds(out.steps)).toEqual([]);
  });

  it('does not mutate its input', () => {
    const steps = [backup('b', '/nas'), retention('r', 0, '/nas')];
    const snapshot = JSON.stringify(steps);
    withDefaultRetention(steps, []);
    expect(JSON.stringify(steps)).toBe(snapshot);
  });

  it('picks ids that are not taken', () => {
    const out = withDefaultRetention(
      [backup('b', '/nas'), { id: 'retention-b', type: 'filter', config: {} }],
      [],
    );
    const ids = out.steps.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
