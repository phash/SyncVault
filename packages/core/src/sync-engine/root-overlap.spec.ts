// ---------------------------------------------------------------------------
// ENG-1: a sync job whose source and destination overlap
// ---------------------------------------------------------------------------
// Reproduced data loss: source <tmp>/Docs, destination <tmp>, one-way mirror
// with deleteOrphans. The destination scan lists `Docs/thesis.docx` — the
// SOURCE file itself — finds no `Docs/Docs/thesis.docx` in the source tree and
// deletes it as an orphan; removeEmptyDirs then removes `Docs`. Green run,
// source gone. These tests drive the whole scan → diff → execute chain on real
// folders so the guard is proven against what actually happened.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, readdir, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  findSyncRootOverlap,
  findUncAliasOverlap,
  assertSyncRootsDisjoint,
  SyncRootsOverlapError,
} from './root-overlap.js';
import { FileScanner } from './file-scanner.js';
import { DiffCalculator } from './diff-calculator.js';
import { SyncExecutor } from './sync-executor.js';
import { JobType, ConflictStrategy } from '../models/types.js';

let tmp: string;

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'sv-overlap-'));
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe('findSyncRootOverlap (ENG-1)', () => {
  it('flags a destination that contains the source', async () => {
    await mkdir(join(tmp, 'Docs'));
    expect(findSyncRootOverlap(join(tmp, 'Docs'), tmp)).toBe('source-inside-dest');
  });

  it('flags a destination inside the source', async () => {
    await mkdir(join(tmp, 'Docs', 'Mirror'), { recursive: true });
    expect(findSyncRootOverlap(join(tmp, 'Docs'), join(tmp, 'Docs', 'Mirror'))).toBe(
      'dest-inside-source',
    );
  });

  it('flags a destination that does not exist yet but would land inside the source', async () => {
    await mkdir(join(tmp, 'Docs'));
    expect(findSyncRootOverlap(join(tmp, 'Docs'), join(tmp, 'Docs', 'new', 'mirror'))).toBe(
      'dest-inside-source',
    );
  });

  it('flags the same folder spelled differently', async () => {
    await mkdir(join(tmp, 'Docs'));
    expect(findSyncRootOverlap(join(tmp, 'Docs'), join(tmp, 'x', '..', 'Docs') + '/')).toBe('same');
  });

  it('accepts siblings, including a name that merely extends the other', async () => {
    await mkdir(join(tmp, 'Docs'));
    await mkdir(join(tmp, 'Docs-Backup'));
    expect(findSyncRootOverlap(join(tmp, 'Docs'), join(tmp, 'Docs-Backup'))).toBeUndefined();
    expect(findSyncRootOverlap(join(tmp, 'Docs-Backup'), join(tmp, 'Docs'))).toBeUndefined();
  });

  const itLink = process.platform !== 'win32' ? it : it.skip;
  itLink('sees through a symlink that points into the source', async () => {
    await mkdir(join(tmp, 'Docs', 'inner'), { recursive: true });
    await symlink(join(tmp, 'Docs', 'inner'), join(tmp, 'link'));
    expect(findSyncRootOverlap(join(tmp, 'Docs'), join(tmp, 'link'))).toBe('dest-inside-source');
  });

  it('assertSyncRootsDisjoint throws a coded error', async () => {
    await mkdir(join(tmp, 'Docs'));
    let caught: unknown;
    try {
      assertSyncRootsDisjoint(join(tmp, 'Docs'), tmp);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SyncRootsOverlapError);
    expect((caught as SyncRootsOverlapError).code).toBe('nested-sync-roots');
    expect(() => assertSyncRootsDisjoint(join(tmp, 'Docs'), join(tmp, 'Other'))).not.toThrow();
  });
});

// The chain the service runs, guarded the way the service guards it. If the
// guard were missing these assertions would fail with the reproduced loss.
async function guardedMirror(source: string, dest: string): Promise<'refused' | 'ran'> {
  try {
    assertSyncRootsDisjoint(source, dest);
  } catch (err) {
    if (err instanceof SyncRootsOverlapError) return 'refused';
    throw err;
  }
  const scanner = new FileScanner();
  const plan = new DiffCalculator().calculate(
    await scanner.scan(source),
    await scanner.scan(dest),
    JobType.SyncOne,
    ConflictStrategy.SourceWins,
    true,
  );
  await new SyncExecutor().execute(plan, source, dest, 'run-eng1');
  return 'ran';
}

describe('overlapping roots never reach the executor (ENG-1, real folders)', () => {
  it('source inside destination: the source file survives', async () => {
    const docs = join(tmp, 'Docs');
    await mkdir(docs);
    await writeFile(join(docs, 'thesis.docx'), 'four years of work');

    expect(await guardedMirror(docs, tmp)).toBe('refused');
    expect(existsSync(join(docs, 'thesis.docx'))).toBe(true);
  });

  it('destination inside source: no Mirror/Mirror/... recursion', async () => {
    const docs = join(tmp, 'Docs');
    await mkdir(join(docs, 'Mirror'), { recursive: true });
    await writeFile(join(docs, 'a.txt'), 'a');

    expect(await guardedMirror(docs, join(docs, 'Mirror'))).toBe('refused');
    expect(await readdir(join(docs, 'Mirror'))).toEqual([]);
  });
});

// WP10: registered network shares. The guard compares UNC roots lexically and
// case-insensitively (no network I/O): a mirror from \\nas\s\a into
// \\NAS\S\a\b would copy the previous mirror into itself. POSIX never admits
// a UNC path, so the case only exists on Windows.
describe('UNC roots (WP10)', () => {
  const itWin = process.platform === 'win32' ? it : it.skip;

  itWin('refuses a mirror from a share folder into a folder below it, whatever the case', () => {
    expect(findSyncRootOverlap('\\\\nas\\s\\a', '\\\\NAS\\S\\a\\b')).toBe('dest-inside-source');
    expect(() => assertSyncRootsDisjoint('\\\\NAS\\S\\a\\b', '\\\\nas\\s\\a')).toThrow(
      SyncRootsOverlapError,
    );
    expect(findSyncRootOverlap('\\\\nas\\s\\a', '\\\\nas\\s\\ab')).toBeUndefined();
  });
});

// Review A5: one share under two server names (`\\nas\s`, `\\192.168.1.5\s`)
// compared lexically as two different shares — a mirror from one into the
// other deleted its own source. Two UNC roots on different server names are
// compared by the addresses the names resolve to (resolver injected).
describe('findUncAliasOverlap (review A5)', () => {
  const resolver =
    (table: Record<string, readonly string[] | undefined>) =>
    async (uncRoot: string): Promise<readonly string[] | undefined> => {
      const server = uncRoot.slice(2).split('\\')[0]?.toLowerCase() ?? '';
      return table[server];
    };
  const NAS = { nas: ['192.168.1.5'], '192.168.1.5': ['192.168.1.5'], other: ['192.168.1.9'] };

  it('finds the source inside the destination across two names of one server', async () => {
    await expect(
      findUncAliasOverlap('\\\\nas\\s\\docs', '\\\\192.168.1.5\\S', resolver(NAS)),
    ).resolves.toBe('source-inside-dest');
    await expect(
      findUncAliasOverlap('\\\\nas\\s', '\\\\192.168.1.5\\s', resolver(NAS)),
    ).resolves.toBe('same');
    await expect(
      findUncAliasOverlap('\\\\NAS\\s', '\\\\192.168.1.5\\s\\backup', resolver(NAS)),
    ).resolves.toBe('dest-inside-source');
  });

  it('is undefined for disjoint folders, other shares and other servers', async () => {
    await expect(
      findUncAliasOverlap('\\\\nas\\s\\a', '\\\\192.168.1.5\\s\\b', resolver(NAS)),
    ).resolves.toBeUndefined();
    await expect(
      findUncAliasOverlap('\\\\nas\\s', '\\\\192.168.1.5\\t', resolver(NAS)),
    ).resolves.toBeUndefined();
    await expect(
      findUncAliasOverlap('\\\\nas\\s', '\\\\other\\s', resolver(NAS)),
    ).resolves.toBeUndefined();
  });

  it('does not resolve anything for local roots, one server name or different shares', async () => {
    const asked: string[] = [];
    const resolve = async (r: string): Promise<readonly string[]> => {
      asked.push(r);
      return ['1.1.1.1'];
    };
    await findUncAliasOverlap('C:\\a', '\\\\nas\\s', resolve);
    await findUncAliasOverlap('\\\\nas\\s\\a', '\\\\NAS\\s\\b', resolve);
    await findUncAliasOverlap('\\\\nas\\s', '\\\\other\\t', resolve);
    expect(asked).toEqual([]);
  });

  it('answers unresolved when a name does not resolve', async () => {
    await expect(findUncAliasOverlap('\\\\nas\\s', '\\\\gone\\s', resolver(NAS))).resolves.toBe(
      'unresolved',
    );
  });
});
