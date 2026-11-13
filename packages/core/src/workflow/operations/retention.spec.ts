import { describe, it, expect } from 'vitest';
import path from 'node:path';
import type { BackupArtifact } from '../../db/repositories/backup-artifact-repository.js';
import { planRetention, type RetentionGuards } from './retention.js';

// Absolute, platform-native destination directory. Built from the current
// filesystem root — the same idiom `packages/service/src/test-helpers.ts`
// (`applyTestAllowlist`) and `file-path-policy.spec.ts` use to avoid a
// hard-coded drive letter — so these fixtures are valid on whichever OS
// runs the suite, and Guard 3's `path.basename` call (production code,
// platform-native — see retention.ts) parses them exactly the way it would
// parse a real ledger row recorded by this same host.
const ROOT = path.parse(process.cwd()).root;
const DEST_DIR = path.join(ROOT, 'sicherung');

function artifact(
  id: string,
  createdAt: number,
  over: Partial<BackupArtifact> = {},
): BackupArtifact {
  return {
    id,
    workflowId: 'wf1',
    runId: `run-${id}`,
    path: path.join(DEST_DIR, `meinesicherung_${id}.7z`),
    kind: 'archive',
    namePrefix: 'meinesicherung_',
    destDir: DEST_DIR,
    size: 10,
    createdAt,
    sha256: null,
    ...over,
  };
}

/** All guards pass — the baseline every test starts from. */
const allowAll: RetentionGuards = {
  isInsideDestDir: () => true,
  probeOnDisk: () => 'present',
};

/** Four backups, newest first, matching the spec's `keepCount: 3` scenario. */
const four = [artifact('d', 400), artifact('c', 300), artifact('b', 200), artifact('a', 100)];

function actionsOf(decisions: ReturnType<typeof planRetention>): Record<string, string> {
  return Object.fromEntries(decisions.map((d) => [d.artifact.id, d.action]));
}

/**
 * A backslash is a LEGAL POSIX filename character but the path separator on
 * Windows, so a basename containing a literal backslash can only exist on
 * POSIX — on win32 the string would already have been split into separate
 * path segments before `path.basename` ever saw it.
 */
const itPosix = process.platform !== 'win32' ? it : it.skip;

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

  // L3. `NaN <= 0` is FALSE, so a non-finite keepCount used to walk past the
  // unlimited guard, and then `kept < NaN` is false for EVERY row — so every
  // artifact was deleted. Reverting the `Number.isFinite` guard makes both of
  // these come back all-`delete`.
  it('keeps everything when keepCount is NaN', () => {
    const actions = Object.values(actionsOf(planRetention(four, Number.NaN, allowAll)));
    expect(actions).toEqual(['keep', 'keep', 'keep', 'keep']);
  });

  it('keeps everything when keepCount is Infinity', () => {
    const actions = Object.values(
      actionsOf(planRetention(four, Number.POSITIVE_INFINITY, allowAll)),
    );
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
    const escaped = artifact('a', 100, {
      path: path.join(ROOT, 'elsewhere', 'meinesicherung_a.7z'),
    });
    const guards: RetentionGuards = {
      ...allowAll,
      isInsideDestDir: (p) => p.startsWith(DEST_DIR),
    };
    const decision = planRetention([...four.slice(0, 3), escaped], 3, guards).find(
      (d) => d.artifact.id === 'a',
    );
    expect(decision?.action).toBe('skip-guard');
    expect(decision?.reason).toContain('destDir');
  });

  // The test above never inspects the SECOND argument `isInsideDestDir`
  // receives, so an accidental positional swap at the call site (passing
  // e.g. `(artifact.destDir, artifact.path)`, or a hardcoded destDir shared
  // across every artifact) would go uncaught. Capture the exact call and
  // assert both positions against the artifact's own recorded fields.
  it("calls isInsideDestDir with the artifact's own path AND its own recorded destDir", () => {
    const calls: Array<[string, string]> = [];
    const guards: RetentionGuards = {
      ...allowAll,
      isInsideDestDir: (p, destDir) => {
        calls.push([p, destDir]);
        return true;
      },
    };
    planRetention(four, 3, guards);
    // Every row is consulted, not only the ones past the cutoff: since the
    // keep-slot fix, a row inside the keep window has to be validated too, or
    // a ledger entry whose file is gone keeps occupying a slot. What matters
    // here is the PAIRING — each row's own path with its OWN recorded destDir,
    // never another row's.
    expect(calls).toEqual(four.map((a) => [a.path, a.destDir]));
  });

  // ── Guard 3: basename starts with the recorded prefix ────────────────────
  it('refuses to delete an artifact whose name does not match the prefix', () => {
    const foreign = artifact('a', 100, { path: path.join(DEST_DIR, 'urlaubsfotos.7z') });
    const decision = planRetention([...four.slice(0, 3), foreign], 3, allowAll).find(
      (d) => d.artifact.id === 'a',
    );
    expect(decision?.action).toBe('skip-guard');
    expect(decision?.reason).toContain('prefix');
  });

  it('accepts a name that starts with the prefix but continues differently', () => {
    const ours = artifact('a', 100, { path: path.join(DEST_DIR, 'meinesicherung_manuell.7z') });
    const decision = planRetention([...four.slice(0, 3), ours], 3, allowAll).find(
      (d) => d.artifact.id === 'a',
    );
    expect(decision?.action).toBe('delete');
  });

  // Regression: an earlier version of Guard 3 used `path.win32.basename`
  // unconditionally (to make Windows-style fixture paths parse correctly on
  // a Linux test host). That silently weakened the guard in PRODUCTION too:
  // on POSIX a backslash has no separator meaning, so a stranger's file
  // literally named "evil\meinesicherung_x.7z" is one filename whose
  // basename does not start with the prefix. `path.win32.basename` treats
  // the backslash as a directory separator and returns
  // "meinesicherung_x.7z" instead — incorrectly satisfying Guard 3 and
  // making the stranger's file eligible for deletion. This pins the
  // correct, platform-native behaviour. POSIX-only: on Windows a backslash
  // IS the separator, so a basename can never contain one and this exact
  // scenario cannot arise there.
  itPosix(
    'refuses to delete a POSIX file whose literal backslash-containing name does not match the prefix',
    () => {
      const stranger = artifact('a', 100, {
        path: path.join(DEST_DIR, 'evil\\meinesicherung_2026.7z'),
      });
      const decision = planRetention([...four.slice(0, 3), stranger], 3, allowAll).find(
        (d) => d.artifact.id === 'a',
      );
      expect(decision?.action).toBe('skip-guard');
      expect(decision?.reason).toContain('prefix');
    },
  );

  // ── Guard 5: still present, and of the recorded kind ─────────────────────
  it('reports a vanished artifact as skip-missing so only the row is dropped', () => {
    const guards: RetentionGuards = { ...allowAll, probeOnDisk: () => 'missing' };
    const decision = planRetention(four, 3, guards).find((d) => d.artifact.id === 'a');
    expect(decision?.action).toBe('skip-missing');
  });

  it('refuses to delete when the on-disk kind does not match the record', () => {
    // Recorded as an archive, but a directory sits there now.
    const guards: RetentionGuards = {
      ...allowAll,
      probeOnDisk: (_p, kind) => (kind === 'directory' ? 'present' : 'missing'),
    };
    const decision = planRetention(four, 3, guards).find((d) => d.artifact.id === 'a');
    expect(decision?.action).toBe('skip-missing');
  });

  // The test above cannot fail on a broken implementation: every fixture in
  // `four` has `kind: 'archive'` (the default), so a hardcoded
  // `guards.probeOnDisk(artifact.path, 'archive')` — ignoring the recorded
  // kind entirely — would satisfy it too. Force a mismatch through the
  // artifact's OWN recorded kind instead of the guard's returned answer,
  // and capture what the guard was actually called with.
  it("forwards the artifact's own recorded kind to probeOnDisk, not a hardcoded value", () => {
    const calls: Array<[string, BackupArtifact['kind']]> = [];
    // Ledger says "directory"; the guard only reports "archive" as present.
    const directoryArtifact = artifact('a', 100, { kind: 'directory' });
    const guards: RetentionGuards = {
      ...allowAll,
      probeOnDisk: (p, kind) => {
        calls.push([p, kind]);
        return kind === 'archive' ? 'present' : 'missing';
      },
    };
    const rows = [...four.slice(0, 3), directoryArtifact];
    const decision = planRetention(rows, 3, guards).find((d) => d.artifact.id === 'a');
    // If the recorded kind ('directory') were not forwarded — e.g. a
    // hardcoded 'archive' — the guard would answer 'present' and this would be
    // 'delete' instead.
    expect(decision?.action).toBe('skip-missing');
    // Paired with its OWN recorded kind. (Every row is consulted now — see the
    // isInsideDestDir test above — so this asserts the pairing, not the count.)
    expect(calls).toContainEqual([directoryArtifact.path, 'directory']);
    expect(calls.filter(([p]) => p === directoryArtifact.path)).toEqual([
      [directoryArtifact.path, 'directory'],
    ]);
  });

  // ── IMPORTANT 6: a ledger row whose file is gone occupies no keep slot ───
  //
  // The disk probe used to be consulted only PAST the `index < keepCount`
  // cutoff, so rows inside the keep window were never validated. A user who
  // deleted their two newest backups in Explorer to free space had their
  // remaining real backup deleted on the next run and ended up with ONE
  // backup after asking for three.
  it('does not let a vanished backup inside the keep window consume a keep slot', () => {
    // Newest first: d real, c gone, b gone, a real. keepCount 3.
    const gone = new Set([
      path.join(DEST_DIR, 'meinesicherung_c.7z'),
      path.join(DEST_DIR, 'meinesicherung_b.7z'),
    ]);
    const guards: RetentionGuards = {
      isInsideDestDir: () => true,
      probeOnDisk: (p) => (gone.has(p) ? 'missing' : 'present'),
    };
    expect(actionsOf(planRetention(four, 3, guards))).toEqual({
      d: 'keep',
      // Their ledger rows are dropped; they were never backups to begin with.
      c: 'skip-missing',
      b: 'skip-missing',
      // …and the one real backup that is left survives, because only ONE of
      // the three slots was actually taken.
      a: 'keep',
    });
  });

  it('still refuses to drop the row of a guard-blocked artifact it cannot stat', () => {
    // A row that fails the destDir guard must NOT be existence-checked (there
    // is no path we are willing to resolve for it), so it keeps its slot and
    // its ledger row rather than being reported as vanished. `probeOnDisk`
    // answering "gone" for everything proves the guard short-circuits it.
    const guards: RetentionGuards = {
      isInsideDestDir: (p) => !p.endsWith('meinesicherung_c.7z'),
      probeOnDisk: () => 'missing',
    };
    expect(actionsOf(planRetention(four, 3, guards))).toEqual({
      // Real path, reported gone → row dropped.
      d: 'skip-missing',
      // Guard-blocked → never stat-ed, keeps its slot AND its row.
      c: 'keep',
      b: 'skip-missing',
      a: 'skip-missing',
    });
  });

  // ── W2-2: "I could not look" is not "it is gone" ─────────────────────────
  //
  // The probe used to be a boolean whose `catch` swallowed every errno, and
  // `skip-missing` unconditionally deletes the ledger row. One EACCES / EBUSY
  // / SMB re-auth — ordinary on Windows, where an AV scanner or the indexer
  // can hold a handle for a moment — therefore orphaned an artifact that
  // really existed: never listed, never counted, never prunable, and the
  // `keepCount` budget silently broken from then on.

  it('keeps the ledger row of an artifact it could not check, instead of dropping it', () => {
    const guards: RetentionGuards = { ...allowAll, probeOnDisk: () => 'unverifiable' };
    const actions = actionsOf(planRetention(four, 3, guards));
    // Nothing is dropped and nothing is deleted — a `skip-missing` anywhere
    // here would be a permanently orphaned backup.
    expect(Object.values(actions)).not.toContain('skip-missing');
    expect(Object.values(actions)).not.toContain('delete');
  });

  it('counts an unverifiable artifact as present, so it holds its keep slot', () => {
    // Newest first: d unverifiable (a transient), c/b/a real. keepCount 3.
    const guards: RetentionGuards = {
      isInsideDestDir: () => true,
      probeOnDisk: (p) => (p.endsWith('meinesicherung_d.7z') ? 'unverifiable' : 'present'),
    };
    expect(actionsOf(planRetention(four, 3, guards))).toEqual({
      // Presumed to be there — because it almost certainly is — so it takes a
      // slot. Treating it as gone would free the slot and keep a FOURTH
      // backup; treating its row as gone would orphan it forever.
      d: 'keep',
      c: 'keep',
      b: 'keep',
      a: 'delete',
    });
  });

  it('refuses to delete an artifact past the keep window that it could not check', () => {
    const guards: RetentionGuards = {
      isInsideDestDir: () => true,
      probeOnDisk: (p) => (p.endsWith('meinesicherung_a.7z') ? 'unverifiable' : 'present'),
    };
    const decision = planRetention(four, 3, guards).find((d) => d.artifact.id === 'a');
    // Deleting on the strength of a check that failed would also mean deleting
    // without having confirmed the recorded KIND — the difference between
    // removing one archive and removing a directory tree.
    expect(decision?.action).toBe('skip-guard');
    expect(decision?.reason).toContain('could not be checked');
  });

  // ── IMPORTANT 7: never delete the artifact this run just created ─────────
  //
  // Ordering is `createdAt` alone. A machine whose clock ran ahead for
  // `keepCount` runs and was then corrected leaves three future-dated rows
  // above the artifact this very run wrote, so with `keepCount: 3` the ONLY
  // delete decision was the brand-new backup: `Created backup: X` followed by
  // `Removed old backup: X`, run green. Self-perpetuating, because the
  // future-dated rows never age out.
  it('never deletes an artifact recorded by the current run, whatever the clock says', () => {
    const fresh = artifact('fresh', Date.now(), { runId: 'wf-run-now' });
    // Three rows dated in the future — a clock that ran ahead.
    const skewed = [
      artifact('f1', Date.now() + 86_400_000),
      artifact('f2', Date.now() + 86_400_001),
      artifact('f3', Date.now() + 86_400_002),
    ];
    const rows = [...skewed, fresh];

    // Without the exemption the just-created artifact is the only delete.
    expect(actionsOf(planRetention(rows, 3, allowAll))['fresh']).toBe('delete');

    // With it, the run cannot destroy its own output.
    const withRun = planRetention(rows, 3, allowAll, { currentRunId: 'wf-run-now' });
    expect(actionsOf(withRun)['fresh']).toBe('keep');
  });

  it('exempts only the CURRENT run, not every row that carries some run id', () => {
    const rows = [
      artifact('f1', Date.now() + 1000, { runId: 'wf-run-old' }),
      artifact('f2', Date.now() + 1001, { runId: 'wf-run-old' }),
      artifact('f3', Date.now() + 1002, { runId: 'wf-run-old' }),
      artifact('old', 100, { runId: 'wf-run-old' }),
    ];
    const actions = actionsOf(planRetention(rows, 3, allowAll, { currentRunId: 'wf-run-now' }));
    expect(actions['old']).toBe('delete');
  });

  it('never reports delete for an empty ledger', () => {
    expect(planRetention([], 3, allowAll)).toEqual([]);
  });

  it('treats a negative keepCount as unlimited rather than deleting everything', () => {
    const actions = Object.values(actionsOf(planRetention(four, -1, allowAll)));
    expect(actions).toEqual(['keep', 'keep', 'keep', 'keep']);
  });

  // ── Defensive re-sort: matches the repository's own tiebreak ─────────────
  it('breaks a createdAt tie using ascending id, matching the repository ORDER BY created_at DESC, id ASC', () => {
    const tie1 = artifact('tie-1', 500);
    const tie2 = artifact('tie-2', 500);
    // Deliberately pass them in reverse-id order — if planRetention trusted
    // the caller's array order (or a bare stable sort with no tiebreaker)
    // instead of re-sorting with the repository's own secondary key, the
    // one kept would flip depending on this input order alone.
    const decisions = planRetention([tie2, tie1], 1, allowAll);
    expect(actionsOf(decisions)).toEqual({ 'tie-1': 'keep', 'tie-2': 'delete' });
  });
});

// Review 2026-11-12 #65: after the clock was set back, three rows written
// while it ran ahead sorted above every new backup, and each run deleted the
// previous run's backup to keep them. The recording order (`seq`) decides.
describe('planRetention — recording order beats a clock set back (#65)', () => {
  it('keeps the newest recorded backups, not the future-dated ones', () => {
    const rows = [
      artifact('r1', 3000, { seq: 1 }),
      artifact('r2', 2000, { seq: 2 }),
      artifact('r3', 1000, { seq: 3 }),
      artifact('n1', 10, { seq: 4, runId: 'r-prev' }),
      artifact('n2', 20, { seq: 5, runId: 'r-now' }),
    ];
    const actions = actionsOf(planRetention(rows, 3, allowAll, { currentRunId: 'r-now' }));
    expect(actions).toEqual({ n2: 'keep', n1: 'keep', r3: 'keep', r2: 'delete', r1: 'delete' });
  });

  it('falls back to createdAt for rows without a seq', () => {
    const actions = actionsOf(planRetention(four, 3, allowAll));
    expect(actions).toEqual({ d: 'keep', c: 'keep', b: 'keep', a: 'delete' });
  });
});
