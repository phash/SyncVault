// ---------------------------------------------------------------------------
// SyncVault — what a job's file watcher ignores (review 2026-11-12 #33)
// ---------------------------------------------------------------------------
// The watcher only starts runs; the scanner decides what is synced. So the
// watcher may ignore exactly what the scanner skips — no more (a missed
// trigger leaves a change unsynced until the next one), and no less (every
// git write, Office lock file or excluded *.tmp started a full scan of both
// trees that copied nothing).
// ---------------------------------------------------------------------------

import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { createJobWatchIgnore, createWorkflowWatchIgnore } from './watch-ignore.js';

const file = { isFile: (): boolean => true, isDirectory: (): boolean => false };
const dir = { isFile: (): boolean => false, isDirectory: (): boolean => true };

describe('createJobWatchIgnore (#33)', () => {
  const root = path.join(path.sep, 'data', 'src');
  const at = (...parts: string[]): string => path.join(root, ...parts);

  it('never ignores the root itself, nor an ordinary file', () => {
    const ignore = createJobWatchIgnore(root, { exclude: ['*.tmp'] });
    expect(ignore(root)).toBe(false);
    expect(ignore(root, dir)).toBe(false);
    expect(ignore(at('docs', 'a.txt'), file)).toBe(false);
    expect(ignore(at('docs'), dir)).toBe(false);
  });

  it('ignores hidden files and folders like the scanner, unless they are included', () => {
    const ignore = createJobWatchIgnore(root, {});
    expect(ignore(at('.git'), dir)).toBe(true);
    expect(ignore(at('.git', 'index'))).toBe(true);
    expect(ignore(at('docs', '.~lock.x.odt#'), file)).toBe(true);
    const withHidden = createJobWatchIgnore(root, { includeHidden: true });
    expect(withHidden(at('.git', 'index'), file)).toBe(false);
  });

  it('ignores the engine’s own temp files and staging trees', () => {
    const ignore = createJobWatchIgnore(root, { includeHidden: true });
    expect(ignore(at('x.txt.svtmp-0f8e2c1a-1b2c-4d3e-8f90-123456789abc'), file)).toBe(true);
    expect(ignore(at('.sv-stage-abc', 'a.txt'))).toBe(true);
  });

  it('ignores a leftover folder-check probe file, never an ordinary dot file (#115)', () => {
    const ignore = createJobWatchIgnore(root, { includeHidden: true });
    expect(
      ignore(at('sub', '.syncvault-access-probe-0f8e2c1a-1b2c-4d3e-8f90-123456789abc'), file),
    ).toBe(true);
    expect(ignore(at('.gitignore'), file)).toBe(false);
  });

  it('ignores a file an exclude pattern removes, but only once it is known to be a file', () => {
    const ignore = createJobWatchIgnore(root, { exclude: ['*.tmp', '~$*'] });
    expect(ignore(at('a.tmp'), file)).toBe(true);
    expect(ignore(at('docs', '~$brief.docx'), file)).toBe(true);
    // Type unknown yet (chokidar asks again with stats): not ignored.
    expect(ignore(at('a.tmp'))).toBe(false);
    // A FOLDER named like a file pattern is walked by the scanner.
    expect(ignore(at('x.tmp'), dir)).toBe(false);
    expect(ignore(at('x.tmp', 'a.txt'), file)).toBe(false);
  });

  it('ignores a folder a `<dir>/**` exclude removes, and everything below it', () => {
    const ignore = createJobWatchIgnore(root, { exclude: ['node_modules/**'] });
    expect(ignore(at('node_modules'), dir)).toBe(true);
    expect(ignore(at('node_modules', 'lib', 'x.js'))).toBe(true);
    expect(ignore(at('src', 'x.js'), file)).toBe(false);
  });

  it('ignores a link or junction inside the source (#23)', () => {
    const link = { ...file, isFile: (): boolean => false, isSymbolicLink: (): boolean => true };
    const ignore = createJobWatchIgnore(root, {});
    expect(ignore(at('linked'), link)).toBe(true);
  });

  it('ignores a root that is itself a link — it is watched under its real path', () => {
    // `watchSourceRoots` adds the resolved folder; the link entry would only
    // report a needless `add` right after start.
    const link = { ...file, isFile: (): boolean => false, isSymbolicLink: (): boolean => true };
    const dir = { ...file, isFile: (): boolean => false, isDirectory: (): boolean => true };
    const ignore = createJobWatchIgnore(root, {});
    expect(ignore(root, link)).toBe(true);
    expect(ignore(root, dir)).toBe(false);
    expect(ignore(root)).toBe(false);
  });

  it('never ignores a path because an include pattern does not match it', () => {
    const ignore = createJobWatchIgnore(root, { include: ['*.jpg'] });
    expect(ignore(at('a.txt'), file)).toBe(false);
  });

  it('understands Windows paths', () => {
    const winRoot = 'C:\\Users\\x\\Dokumente';
    const ignore = createJobWatchIgnore(winRoot, { exclude: ['*.tmp'] }, path.win32);
    expect(ignore('C:\\Users\\x\\Dokumente\\.git\\index')).toBe(true);
    expect(ignore('C:\\Users\\x\\Dokumente\\a.tmp', file)).toBe(true);
    expect(ignore('C:\\Users\\x\\Dokumente\\a.txt', file)).toBe(false);
    expect(ignore(winRoot, dir)).toBe(false);
  });
});

// Review 2026-11-12 #31: a Sicherung writing into its own watched source
// under another spelling (junction, subst) started itself again after every
// run — its own archive was a "file change".
describe("createWorkflowWatchIgnore and the workflow's own write folders (#31)", () => {
  const root = path.join(path.sep, 'data', 'src');

  it('ignores what lies in an own write folder, nothing else', () => {
    const archiv = path.join(root, 'archiv');
    const ignore = createWorkflowWatchIgnore(() => [archiv]);
    expect(ignore(path.join(archiv, 'sich_2026.zip'), file)).toBe(true);
    expect(ignore(archiv, dir)).toBe(true);
    expect(ignore(path.join(root, 'doc.txt'), file)).toBe(false);
    expect(ignore(path.join(root, 'archiv-alt', 'x.txt'), file)).toBe(false);
  });

  it('without own write folders, behaves as before', () => {
    const ignore = createWorkflowWatchIgnore(() => []);
    expect(ignore(path.join(root, 'archiv', 'x.zip'), file)).toBe(false);
  });
});

describe('createWorkflowWatchIgnore (#33)', () => {
  it('ignores staging and temp files, never hidden files (a source step reads them)', () => {
    const root = path.join(path.sep, 'data', 'src');
    const ignore = createWorkflowWatchIgnore();
    expect(ignore(path.join(root, '.sv-stage-abc', 'a.txt'))).toBe(true);
    expect(ignore(path.join(root, 'x.txt.svtmp-0f8e2c1a-1b2c-4d3e-8f90-123456789abc'), file)).toBe(
      true,
    );
    expect(ignore(path.join(root, '.git', 'index'), file)).toBe(false);
    expect(ignore(path.join(root, 'a.txt'), file)).toBe(false);
  });

  it('ignores a leftover folder-check probe file (#115)', () => {
    const ignore = createWorkflowWatchIgnore();
    const probe = path.join(
      path.sep,
      'data',
      'src',
      '.syncvault-access-probe-0f8e2c1a-1b2c-4d3e-8f90-123456789abc',
    );
    expect(ignore(probe, file)).toBe(true);
  });
});
