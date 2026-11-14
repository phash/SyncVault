// ---------------------------------------------------------------------------
// SyncVault — libuv thread pool size in the Electron main process (#19)
// ---------------------------------------------------------------------------
// In embedded mode the engine runs in the main process: four long copies held
// the four default pool threads, and another job's drive probe and every
// folder check waited behind them. libuv reads UV_THREADPOOL_SIZE once, at
// the pool's first use — so the module that raises it is the FIRST import of
// electron-main (verified on Electron 42: set there, eight pool tasks run in
// one wave instead of two).
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ENGINE_THREADPOOL_SIZE, ensureThreadpoolSize } from './threadpool-size.js';

describe('Electron main thread pool (#19)', () => {
  it('raises an unset pool and keeps a larger one', () => {
    const unset: NodeJS.ProcessEnv = {};
    ensureThreadpoolSize(unset);
    expect(unset['UV_THREADPOOL_SIZE']).toBe(String(ENGINE_THREADPOOL_SIZE));
    expect(ENGINE_THREADPOOL_SIZE).toBeGreaterThanOrEqual(16);
    const big: NodeJS.ProcessEnv = { UV_THREADPOOL_SIZE: '64' };
    ensureThreadpoolSize(big);
    expect(big['UV_THREADPOOL_SIZE']).toBe('64');
  });

  it('is the first import of electron-main', () => {
    const first = readFileSync(path.join(__dirname, 'electron-main.ts'), 'utf8')
      .split('\n')
      .find((line) => line.startsWith('import '));
    expect(first).toBe("import './threadpool-size.js';");
  });
});
