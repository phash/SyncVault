// ---------------------------------------------------------------------------
// SyncVault — libuv thread pool size (review 2026-11-12 #19)
// ---------------------------------------------------------------------------
// Four whole-file copies of multi-GB files hold libuv's four default pool
// threads for minutes. Another job's drive probe (`stat('E:\\')`) then waits
// in the queue past its 30 s timer and a healthy drive is reported as
// unreachable. The entry points raise the pool before anything uses it.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENGINE_THREADPOOL_SIZE, ensureThreadpoolSize } from './threadpool-size.js';

const SRC = path.dirname(fileURLToPath(import.meta.url));

/** The first `import` statement of a source file. */
function firstImport(file: string): string | undefined {
  return readFileSync(file, 'utf8')
    .split('\n')
    .find((line) => line.startsWith('import '));
}

describe('ensureThreadpoolSize (#19)', () => {
  it('leaves room beside the engine’s own long copies', () => {
    expect(ENGINE_THREADPOOL_SIZE).toBeGreaterThanOrEqual(16);
  });

  it('raises an unset or smaller pool', () => {
    const unset: NodeJS.ProcessEnv = {};
    ensureThreadpoolSize(unset);
    expect(unset['UV_THREADPOOL_SIZE']).toBe(String(ENGINE_THREADPOOL_SIZE));
    const small: NodeJS.ProcessEnv = { UV_THREADPOOL_SIZE: '4' };
    ensureThreadpoolSize(small);
    expect(small['UV_THREADPOOL_SIZE']).toBe(String(ENGINE_THREADPOOL_SIZE));
    const junk: NodeJS.ProcessEnv = { UV_THREADPOOL_SIZE: 'many' };
    ensureThreadpoolSize(junk);
    expect(junk['UV_THREADPOOL_SIZE']).toBe(String(ENGINE_THREADPOOL_SIZE));
  });

  it('keeps a larger pool an administrator chose', () => {
    const big: NodeJS.ProcessEnv = { UV_THREADPOOL_SIZE: '64' };
    ensureThreadpoolSize(big);
    expect(big['UV_THREADPOOL_SIZE']).toBe('64');
  });

  // libuv reads the variable once, at the pool's first use: the module must
  // be the FIRST import of every entry point, before any import that could
  // start async fs, dns or crypto work.
  it.each(['service-main.ts', 'start.ts'])('is the first import of %s', (entry) => {
    expect(firstImport(path.join(SRC, entry))).toBe("import './threadpool-size.js';");
  });
});
