// ---------------------------------------------------------------------------
// SyncVault — a logger that follows the current target (review 2026-11-12 #19)
// ---------------------------------------------------------------------------

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { lazyLogger, lineLogger, restoreLogger } from './lazy-logger.js';

const fake = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe('lazyLogger', () => {
  it('reaches the logger that is current when a message is written', () => {
    const a = fake();
    const b = fake();
    let current = a;
    const log = lazyLogger(() => current);
    current = b;
    log.error('Update failed', { category: 'signature' });
    log.warn('w');
    log.info('i');
    expect(b.error).toHaveBeenCalledWith('Update failed', { category: 'signature' });
    expect(b.warn).toHaveBeenCalledWith('w', undefined);
    expect(b.info).toHaveBeenCalledWith('i', undefined);
    expect(a.error).not.toHaveBeenCalled();
  });
});

describe('lineLogger', () => {
  it('writes warnings and errors as one line each, info not', () => {
    const write = vi.fn();
    const log = lineLogger(write);
    log.info('noise');
    log.warn('Scheduled update check failed', { error: 'ETIMEDOUT' });
    log.error('Update failed', { category: 'network' });
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenNthCalledWith(
      1,
      'WARN Scheduled update check failed',
      JSON.stringify({ error: 'ETIMEDOUT' }),
    );
    expect(write).toHaveBeenNthCalledWith(
      2,
      'ERROR Update failed',
      JSON.stringify({ category: 'network' }),
    );
  });
});

describe('the auto-updater wiring in electron-main', () => {
  const main = readFileSync(path.join(__dirname, 'electron-main.ts'), 'utf8');

  it('hands the updater a forwarding logger, never a captured getFileLogger()', () => {
    const call = /setupAutoUpdater\(([\s\S]*?)\);\n/.exec(main)?.[1] ?? '';
    expect(call).toMatch(/updaterLogger/);
    expect(call).not.toMatch(/getFileLogger\(\)/);
  });
});

// Review 2026-11-12 #76: the config restore logged to console only — in the
// packaged app nothing kept the path of a moved-aside database.
describe('restoreLogger', () => {
  it('writes errors to service-error.log also without a file logger', () => {
    const write = vi.fn();
    const logger = restoreLogger(() => null, write);
    logger.error('Restore rollback failed', {
      movedAsidePath: 'C:\\x\\syncvault.db.pre-restore-1',
    });
    expect(write).toHaveBeenCalledWith(
      'ERROR Restore rollback failed',
      expect.stringContaining('pre-restore-1'),
    );
  });

  it('writes to the file logger as well, and survives one that throws', () => {
    const write = vi.fn();
    const file = fake();
    file.error.mockImplementation(() => {
      throw new Error('write after end');
    });
    const logger = restoreLogger(() => file, write);
    expect(() => logger.error('x', { movedAsidePath: 'p' })).not.toThrow();
    logger.info('Config restored', { preRestoreBackup: 'b' });
    expect(file.error).toHaveBeenCalled();
    expect(file.info).toHaveBeenCalledWith('Config restored', { preRestoreBackup: 'b' });
    expect(write).toHaveBeenCalledWith('ERROR x', expect.stringContaining('"movedAsidePath"'));
  });
});

describe('no console logger in production paths (#76)', () => {
  const ROOTS = [__dirname, path.resolve(__dirname, '..', '..', '..', 'service', 'src', 'routes')];
  it('main process and service routes never log through createConsoleLogger', () => {
    const offenders: string[] = [];
    for (const dir of ROOTS) {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.ts') || f.endsWith('.spec.ts')) continue;
        const src = readFileSync(path.join(dir, f), 'utf8');
        if (/\b(const|let)\s+\w+\s*=\s*createConsoleLogger\(/.test(src)) offenders.push(f);
      }
    }
    expect(offenders).toEqual([]);
  });
});
