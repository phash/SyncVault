import { describe, it, expect } from 'vitest';
import type { BackupArtifact } from '../../db/repositories/backup-artifact-repository.js';
import { planRetention, type RetentionGuards } from './retention.js';

function artifact(
  id: string,
  createdAt: number,
  over: Partial<BackupArtifact> = {},
): BackupArtifact {
  return {
    id,
    workflowId: 'wf1',
    runId: `run-${id}`,
    path: `d:\\sicherung\\meinesicherung_${id}.7z`,
    kind: 'archive',
    namePrefix: 'meinesicherung_',
    destDir: 'd:\\sicherung',
    size: 10,
    createdAt,
    ...over,
  };
}

/** All guards pass — the baseline every test starts from. */
const allowAll: RetentionGuards = {
  isInsideDestDir: () => true,
  existsOnDisk: () => true,
};

/** Four backups, newest first, matching the spec's `keepCount: 3` scenario. */
const four = [artifact('d', 400), artifact('c', 300), artifact('b', 200), artifact('a', 100)];

function actionsOf(decisions: ReturnType<typeof planRetention>): Record<string, string> {
  return Object.fromEntries(decisions.map((d) => [d.artifact.id, d.action]));
}

describe('planRetention', () => {
  it('keeps the newest N and deletes the rest', () => {
    expect(actionsOf(planRetention(four, 3, allowAll))).toEqual({
      d: 'keep',
      c: 'keep',
      b: 'keep',
      a: 'delete',
    });
  });

  it('keeps everything when keepCount is 0 (unlimited)', () => {
    const actions = Object.values(actionsOf(planRetention(four, 0, allowAll)));
    expect(actions).toEqual(['keep', 'keep', 'keep', 'keep']);
  });

  it('deletes nothing when there are fewer artifacts than keepCount', () => {
    const actions = Object.values(actionsOf(planRetention(four.slice(0, 2), 3, allowAll)));
    expect(actions).toEqual(['keep', 'keep']);
  });

  it('sorts by createdAt itself instead of trusting the input order', () => {
    const shuffled = [four[3]!, four[0]!, four[2]!, four[1]!];
    expect(actionsOf(planRetention(shuffled, 3, allowAll)).a).toBe('delete');
  });

  // ── Guard 2: inside the recorded destination directory ───────────────────
  it('refuses to delete an artifact outside its recorded destDir', () => {
    const escaped = artifact('a', 100, { path: 'c:\\windows\\system32\\meinesicherung_a.7z' });
    const guards: RetentionGuards = {
      ...allowAll,
      isInsideDestDir: (p) => p.startsWith('d:\\sicherung'),
    };
    const decision = planRetention([...four.slice(0, 3), escaped], 3, guards).find(
      (d) => d.artifact.id === 'a',
    );
    expect(decision?.action).toBe('skip-guard');
    expect(decision?.reason).toContain('destDir');
  });

  // ── Guard 3: basename starts with the recorded prefix ────────────────────
  it('refuses to delete an artifact whose name does not match the prefix', () => {
    const foreign = artifact('a', 100, { path: 'd:\\sicherung\\urlaubsfotos.7z' });
    const decision = planRetention([...four.slice(0, 3), foreign], 3, allowAll).find(
      (d) => d.artifact.id === 'a',
    );
    expect(decision?.action).toBe('skip-guard');
    expect(decision?.reason).toContain('prefix');
  });

  it('accepts a name that starts with the prefix but continues differently', () => {
    const ours = artifact('a', 100, { path: 'd:\\sicherung\\meinesicherung_manuell.7z' });
    const decision = planRetention([...four.slice(0, 3), ours], 3, allowAll).find(
      (d) => d.artifact.id === 'a',
    );
    expect(decision?.action).toBe('delete');
  });

  // ── Guard 5: still present, and of the recorded kind ─────────────────────
  it('reports a vanished artifact as skip-missing so only the row is dropped', () => {
    const guards: RetentionGuards = { ...allowAll, existsOnDisk: () => false };
    const decision = planRetention(four, 3, guards).find((d) => d.artifact.id === 'a');
    expect(decision?.action).toBe('skip-missing');
  });

  it('refuses to delete when the on-disk kind does not match the record', () => {
    // Recorded as an archive, but a directory sits there now.
    const guards: RetentionGuards = {
      ...allowAll,
      existsOnDisk: (_p, kind) => kind === 'directory',
    };
    const decision = planRetention(four, 3, guards).find((d) => d.artifact.id === 'a');
    expect(decision?.action).toBe('skip-missing');
  });

  it('never reports delete for an empty ledger', () => {
    expect(planRetention([], 3, allowAll)).toEqual([]);
  });

  it('treats a negative keepCount as unlimited rather than deleting everything', () => {
    const actions = Object.values(actionsOf(planRetention(four, -1, allowAll)));
    expect(actions).toEqual(['keep', 'keep', 'keep', 'keep']);
  });
});
