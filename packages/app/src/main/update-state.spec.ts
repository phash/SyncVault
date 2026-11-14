// ---------------------------------------------------------------------------
// SyncVault — update flags without electron-updater (review 2026-11-12 #123)
// ---------------------------------------------------------------------------
// Every launch, a second instance included, evaluated electron-updater and
// the whole @syncvault/core barrel before the single-instance lock. The
// flags the quit path needs live in update-state.ts; the updater itself is
// loaded only where it is used.
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isUpdateInstallInProgress,
  markUpdateDownloaded,
  markUpdateInstallStarted,
  resetUpdateStateForTests,
  setAutoInstallOnAppQuit,
} from './update-state.js';

describe('update state', () => {
  it('a downloaded update installs on quit only while autoInstallOnAppQuit is on', () => {
    resetUpdateStateForTests();
    expect(isUpdateInstallInProgress()).toBe(false);
    markUpdateDownloaded();
    expect(isUpdateInstallInProgress()).toBe(false);
    setAutoInstallOnAppQuit(true);
    expect(isUpdateInstallInProgress()).toBe(true);
  });

  it('an explicit install counts at once', () => {
    resetUpdateStateForTests();
    markUpdateInstallStarted();
    expect(isUpdateInstallInProgress()).toBe(true);
  });
});

describe('start-up imports', () => {
  /** Value (not type-only) imports of a source file. */
  function valueImports(file: string): string[] {
    const src = readFileSync(path.join(__dirname, file), 'utf8');
    return [...src.matchAll(/^import (?!type )[^;]*?from '([^']+)';/gm)].map((m) => m[1]!);
  }

  it.each(['electron-main.ts', 'ipc-handlers.ts', 'update-state.ts', 'auto-updater.ts'])(
    '%s loads neither electron-updater nor the core barrel at module load',
    (file) => {
      const imports = valueImports(file);
      expect(imports).not.toContain('@syncvault/core');
      if (file !== 'auto-updater.ts') {
        expect(imports).not.toContain('electron-updater');
        expect(imports).not.toContain('./auto-updater.js');
      }
    },
  );
});
