import { describe, it, expect } from 'vitest';
import { posix, win32 } from 'node:path';
import { classifyDestinationRoot } from './destination-root.js';

function errno(code: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(code);
  err.code = code;
  return err;
}

const dir = { isDirectory: (): boolean => true };
const file = { isDirectory: (): boolean => false };

/** A fake file system: listed paths answer, everything else is ENOENT. */
function fakeStat(
  nodes: Record<string, typeof dir | string>,
): (p: string) => Promise<{ isDirectory(): boolean }> {
  return async (p) => {
    const node = nodes[p];
    if (node === undefined) throw errno('ENOENT');
    if (typeof node === 'string') throw errno(node);
    return node;
  };
}

describe('classifyDestinationRoot (review 2026-11-12 #19)', () => {
  it('present: the folder exists', async () => {
    const stat = fakeStat({ '/backup/praxis': dir });
    expect(await classifyDestinationRoot('/backup/praxis', stat)).toEqual({ state: 'present' });
  });

  it('missing: the folder is not there yet, a folder above it is', async () => {
    const stat = fakeStat({ '/backup': dir });
    expect(await classifyDestinationRoot('/backup/praxis/2026', stat)).toEqual({
      state: 'missing',
    });
  });

  it('unreachable: nothing exists up to the root (the drive letter is not there)', async () => {
    // Platform-neutral through the fake stat; `dirname` stops at the root of
    // whatever path style the host uses.
    const root = process.platform === 'win32' ? win32.parse(process.cwd()).root : posix.sep;
    const dest = process.platform === 'win32' ? `${root}backup\\praxis` : '/backup/praxis';
    const result = await classifyDestinationRoot(dest, fakeStat({}));
    expect(result.state).toBe('unreachable');
  });

  it.each(['EACCES', 'EIO', 'ETIMEDOUT', 'ENETUNREACH'])(
    'unreachable: the folder answers with %s',
    async (code) => {
      const stat = fakeStat({ '/backup': dir, '/backup/praxis': code });
      expect(await classifyDestinationRoot('/backup/praxis', stat)).toEqual({
        state: 'unreachable',
        reason: code,
      });
    },
  );

  it('unreachable: the destination is a file', async () => {
    const stat = fakeStat({ '/backup': dir, '/backup/praxis': file });
    const result = await classifyDestinationRoot('/backup/praxis', stat);
    expect(result.state).toBe('unreachable');
  });

  it('unreachable: something above the destination is a file', async () => {
    // What a real stat answers for `<file>/sub`.
    const stat = fakeStat({ '/backup': dir, '/backup/a-file/sub': 'ENOTDIR' });
    expect(await classifyDestinationRoot('/backup/a-file/sub', stat)).toEqual({
      state: 'unreachable',
      reason: 'ENOTDIR',
    });
  });

  it('unreachable: a file found while walking up from a missing folder', async () => {
    const stat = fakeStat({ '/backup': dir, '/backup/a-file': file });
    const result = await classifyDestinationRoot('/backup/a-file/sub/deeper', stat);
    expect(result.state).toBe('unreachable');
  });

  it('answers for real folders too', async () => {
    expect(await classifyDestinationRoot(process.cwd())).toEqual({ state: 'present' });
  });
});
