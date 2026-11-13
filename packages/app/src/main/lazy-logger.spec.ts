// ---------------------------------------------------------------------------
// SyncVault — a logger that follows the current target (review 2026-11-12 #19)
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { lazyLogger, lineLogger } from './lazy-logger.js';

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
