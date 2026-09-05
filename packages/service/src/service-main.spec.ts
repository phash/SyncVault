// ---------------------------------------------------------------------------
// SyncVault — service data-directory hardening tests (L2)
// ---------------------------------------------------------------------------
// The service runs as LocalSystem and its SQLite database — the backup ledger
// that is the SOLE authority for what retention may delete — lives under
// `%ProgramData%\SyncVault`. `mkdirSync` applies no ACL, so that directory
// inherits `C:\ProgramData`'s, which grants BUILTIN\Users "create folders"
// and CREATOR OWNER full control. A standard user can therefore create the
// directory first, own it, and plant or rewrite the database a SYSTEM process
// then acts on.
//
// The Windows half cannot run on this host, so it is pinned by asserting the
// exact commands rather than their effect. The POSIX half is checked against
// the real filesystem.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { secureDataDir, windowsHardeningCommands } from './service-main.js';

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-datadir-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function deps(over: Partial<Parameters<typeof secureDataDir>[1]> = {}) {
  return {
    platform: 'linux' as NodeJS.Platform,
    chmod: fs.chmodSync,
    run: () => {
      throw new Error('run should not be called on this platform');
    },
    warn: () => {},
    ...over,
  };
}

describe('secureDataDir on POSIX', () => {
  const itPosix = process.platform !== 'win32' ? it : it.skip;

  itPosix('restricts the data directory to the owning account', () => {
    const dir = path.join(tmp, 'data');
    fs.mkdirSync(dir, { recursive: true, mode: 0o777 });
    // Prove the starting point is genuinely group/other-readable, so the
    // assertion below is about the fix and not about the umask.
    fs.chmodSync(dir, 0o755);
    expect(fs.statSync(dir).mode & 0o077).not.toBe(0);

    secureDataDir(dir, deps());

    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('warns instead of throwing when the mode cannot be changed', () => {
    const warnings: string[] = [];
    secureDataDir(path.join(tmp, 'does-not-exist'), {
      ...deps(),
      chmod: () => {
        throw new Error('EPERM');
      },
      warn: (message) => warnings.push(message),
    });
    expect(warnings).toHaveLength(1);
  });
});

describe('secureDataDir on Windows', () => {
  it('takes ownership before rewriting the DACL', () => {
    const calls: string[][] = [];
    secureDataDir('C:\\ProgramData\\SyncVault', {
      ...deps({ platform: 'win32' }),
      run: (file, args) => calls.push([file, ...args]),
    });

    expect(calls).toHaveLength(2);
    // Ownership FIRST: an owner holds WRITE_DAC implicitly, so a directory a
    // standard user created can have any DACL we set rewritten by that user.
    expect(calls[0]).toContain('/setowner');
    expect(calls[1]).toContain('/inheritance:r');
  });

  it('drops the inherited ProgramData ACEs and grants three well-known SIDs', () => {
    const [, dacl] = windowsHardeningCommands('C:\\ProgramData\\SyncVault');
    // `/inheritance:r` is the load-bearing switch: what is inherited from
    // C:\ProgramData (Users:(CI)(AD) and CREATOR OWNER:(OI)(CI)(IO)(F)) is
    // precisely the problem.
    expect(dacl).toContain('/inheritance:r');
    expect(dacl).toContain('/grant:r');
    // SIDs, not names: `icacls` resolves names through the local language
    // pack, so `Users` does not exist on a German or French Windows and the
    // ACE would silently fail to apply.
    expect(dacl).toContain('*S-1-5-18:(OI)(CI)F'); // LocalSystem
    expect(dacl).toContain('*S-1-5-32-544:(OI)(CI)F'); // Administrators
    expect(dacl).toContain('*S-1-5-32-545:(OI)(CI)RX'); // Users — read only
    // No write grant for standard users anywhere in the command.
    expect(
      dacl?.some(
        (arg) => arg.startsWith('*S-1-5-32-545:') && /[FMW]/.test(arg.split(':')[1] ?? ''),
      ),
    ).toBe(false);
  });

  it('applies the change to the whole tree', () => {
    for (const cmd of windowsHardeningCommands('C:\\ProgramData\\SyncVault')) {
      // The log and undo-trash directories are created before this runs.
      expect(cmd).toContain('/T');
    }
  });

  it('warns and stops at the first failing command instead of throwing', () => {
    const warnings: string[] = [];
    let calls = 0;
    secureDataDir('C:\\ProgramData\\SyncVault', {
      ...deps({ platform: 'win32' }),
      run: () => {
        calls += 1;
        throw new Error('Access is denied.');
      },
      warn: (message) => warnings.push(message),
    });
    // A developer running `node service-main.js` unelevated must still get a
    // working service — but must be told the directory is not protected.
    expect(calls).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('writable by standard users');
  });
});
