// ---------------------------------------------------------------------------
// SyncVault — one log line per scan, not one per skipped entry (review 2026-11-12 #102)
// ---------------------------------------------------------------------------
// A source with 20 000 junctions (a pnpm store, OneDrive reparse points) or
// thousands of access-denied files wrote one console line per entry on every
// scan of both trees. In service mode that flooded the rotated winsw logs and
// pushed out the lines an admin needs. The facts are already on the tree and
// in the run log; the logger now gets one summary per scan.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import type { Dirent, Stats } from 'node:fs';
import { join } from 'node:path';
import { FileScanner, type ScanError } from './file-scanner.js';
import type { StructuredLogger } from '../logging/structured-logger.js';

const ROOT = join('/', 'scan-root');

function recordingLogger(): StructuredLogger & {
  calls: Array<{ level: string; msg: string; meta?: Record<string, unknown> }>;
} {
  const calls: Array<{ level: string; msg: string; meta?: Record<string, unknown> }> = [];
  return {
    calls,
    info: (msg, meta) => calls.push({ level: 'info', msg, meta }),
    warn: (msg, meta) => calls.push({ level: 'warn', msg, meta }),
    error: (msg, meta) => calls.push({ level: 'error', msg, meta }),
  };
}

function dirent(name: string, kind: 'file' | 'other'): Dirent {
  // A test double for the Dirent methods the scanner reads.
  return {
    name,
    isDirectory: () => false,
    isFile: () => kind === 'file',
  } as unknown as Dirent;
}

function stats(kind: 'dir' | 'link'): Stats {
  // Only the fields the scanner reads.
  return {
    isDirectory: () => kind === 'dir',
    isFile: () => false,
    isSymbolicLink: () => kind === 'link',
  } as unknown as Stats;
}

describe('FileScanner logs a summary per scan (#102)', () => {
  it('1000 links: one log call naming the count, every link on the tree', async () => {
    const logger = recordingLogger();
    const entries = Array.from({ length: 1000 }, (_, i) => dirent(`link${i}`, 'other'));
    const scanner = new FileScanner(logger, {
      readdir: () => Promise.resolve(entries),
      stat: () => Promise.resolve(stats('dir')),
      lstat: () => Promise.resolve(stats('link')),
    });
    const tree = await scanner.scan(ROOT);
    expect(tree.skippedLinks).toHaveLength(1000);
    expect(logger.calls).toHaveLength(1);
    expect(logger.calls[0]?.meta).toMatchObject({ root: ROOT, links: 1000, errors: 0 });
  });

  it('500 unreadable files: one warning, onError still hears every one', async () => {
    const logger = recordingLogger();
    const entries = Array.from({ length: 500 }, (_, i) => dirent(`f${i}.txt`, 'file'));
    const scanner = new FileScanner(logger, {
      readdir: () => Promise.resolve(entries),
      stat: (p) =>
        p === ROOT
          ? Promise.resolve(stats('dir'))
          : Promise.reject(
              Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
            ),
      lstat: () => Promise.reject(new Error('not used')),
    });
    const errors: ScanError[] = [];
    const tree = await scanner.scan(ROOT, { onError: (e) => errors.push(e) });
    expect(errors).toHaveLength(500);
    expect(tree.scanErrors).toHaveLength(500);
    expect(logger.calls).toHaveLength(1);
    expect(logger.calls[0]?.level).toBe('warn');
    expect(logger.calls[0]?.meta).toMatchObject({ root: ROOT, links: 0, errors: 500 });
    expect(String(logger.calls[0]?.meta?.['first'])).toContain('f');
  });

  it('a clean scan logs nothing', async () => {
    const logger = recordingLogger();
    const scanner = new FileScanner(logger, {
      readdir: () => Promise.resolve([]),
      stat: () => Promise.resolve(stats('dir')),
      lstat: () => Promise.reject(new Error('not used')),
    });
    await scanner.scan(ROOT);
    expect(logger.calls).toEqual([]);
  });
});
