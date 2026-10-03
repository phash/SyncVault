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
import {
  assertNoLinksInDataDir,
  assertTrustedDataDir,
  DataDirIsLinkError,
  isAddressInUse,
  ownerSidCommand,
  parseOwnerSid,
  portConflictMessage,
  secureDataDir,
  windowsHardeningCommands,
} from './service-main.js';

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

    expect(calls).toHaveLength(3);
    // Ownership FIRST: an owner holds WRITE_DAC implicitly, so a directory a
    // standard user created can have any DACL we set rewritten by that user.
    expect(calls[0]).toContain('/setowner');
    expect(calls[1]).toContain('/inheritance:r');
    expect(calls[2]).toContain('/reset');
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

  it('takes ownership of the whole tree', () => {
    const [owner] = windowsHardeningCommands('C:\\ProgramData\\SyncVault');
    expect(owner).toContain('/T');
  });

  // The 0.10.0 service died on its SECOND start with SQLITE_CANTOPEN. The
  // DACL command carried `/T`, so `/inheritance:r` + `/grant:r …(OI)(CI)…`
  // also ran against every FILE in the tree. Inheritance flags are invalid on
  // a file, the grant failed (swallowed by `/C`), and `/inheritance:r` had
  // already stripped what it inherited: syncvault.db ended with an EMPTY
  // DACL that even SYSTEM cannot open. The first start never noticed because
  // the database did not exist yet when icacls ran.
  it('sets the explicit DACL on the directory alone, never on files', () => {
    const [, dacl] = windowsHardeningCommands('C:\\ProgramData\\SyncVault');
    expect(dacl?.[1]).toBe('C:\\ProgramData\\SyncVault');
    expect(dacl).not.toContain('/T');
  });

  it('makes everything below the directory inherit from it — repairing a broken tree', () => {
    const [, , reset] = windowsHardeningCommands('C:\\ProgramData\\SyncVault');
    // `/reset` replaces a child's ACL with what it inherits from the
    // directory set just above. It is also what heals a database left with an
    // empty DACL by 0.10.0: the service holds Administrators (owner), so it
    // may rewrite a DACL that grants it nothing.
    expect(reset).toEqual([
      'icacls',
      'C:\\ProgramData\\SyncVault\\*',
      '/reset',
      '/T',
      '/C',
      '/L',
      '/Q',
    ]);
  });

  it('never follows a symlink or junction out of the data directory', () => {
    // A junction raced into the directory on first start must not lead the
    // SYSTEM-run `/T` walks to re-own or reset ACLs elsewhere on the volume.
    for (const cmd of windowsHardeningCommands('C:\\ProgramData\\SyncVault')) {
      expect(cmd).toContain('/L');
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

// ---------------------------------------------------------------------------
// S4 — the attack L2 diagnosed but did not stop
// ---------------------------------------------------------------------------
// `secureDataDir` rewrites ownership and the DACL unconditionally, and never
// asks who owned the directory BEFORE. So the scenario it was written for
// survived on a FIRST start: a standard user creates
// `C:\ProgramData\SyncVault` (BUILTIN\Users holds "create folders" there, and
// CREATOR OWNER gets full control), plants `syncvault.db`, and the SYSTEM
// service adopts an attacker-authored database — `workflows` rows carrying
// `delete` steps and cron triggers included. The directory became a trust
// boundary from the SECOND start onward.
// ---------------------------------------------------------------------------

describe('assertTrustedDataDir (S4)', () => {
  const DIR = 'C:\\ProgramData\\SyncVault';
  const DB = 'C:\\ProgramData\\SyncVault\\syncvault.db';

  function trustDeps(over: Partial<Parameters<typeof assertTrustedDataDir>[2]> = {}) {
    return {
      platform: 'win32' as NodeJS.Platform,
      env: {} as NodeJS.ProcessEnv,
      exists: () => true,
      statDir: () => ({ uid: 0, mode: 0o40700 }),
      euid: () => 0,
      ownerSid: () => 'S-1-5-32-544',
      ...over,
    };
  }

  it('refuses a database in a directory a standard user owns', () => {
    expect(() =>
      assertTrustedDataDir(DIR, DB, trustDeps({ ownerSid: () => 'S-1-5-21-1-2-3-1001' })),
    ).toThrow(/Refusing to start/);
    try {
      assertTrustedDataDir(DIR, DB, trustDeps({ ownerSid: () => 'S-1-5-21-1-2-3-1001' }));
    } catch (err) {
      expect((err as { code?: string }).code).toBe('DATA_DIR_UNTRUSTED');
      // The message is the remediation — there is no UI in front of this.
      expect((err as Error).message).toMatch(/SYNCVAULT_DATA_DIR|setowner/);
    }
  });

  it('accepts the two owners the service itself produces', () => {
    // SYSTEM: what `mkdirSync` under the service leaves behind.
    // Administrators: what `secureDataDir`'s `/setowner` sets.
    expect(() =>
      assertTrustedDataDir(DIR, DB, trustDeps({ ownerSid: () => 'S-1-5-18' })),
    ).not.toThrow();
    expect(() =>
      assertTrustedDataDir(DIR, DB, trustDeps({ ownerSid: () => 'S-1-5-32-544' })),
    ).not.toThrow();
  });

  it('treats an unreadable owner as unproven, not as a pass', () => {
    expect(() => assertTrustedDataDir(DIR, DB, trustDeps({ ownerSid: () => null }))).toThrow(
      /unreadable|Refusing to start/,
    );
  });

  it('does not fire on a first install, when there is no database to adopt', () => {
    // Scoped to ADOPTION. With nothing to adopt, hardening the directory is
    // the whole answer — and a fresh install must not be refused.
    const noDb = trustDeps({
      ownerSid: () => 'S-1-5-21-1-2-3-1001',
      exists: (p: string) => p === DIR,
    });
    expect(() => assertTrustedDataDir(DIR, DB, noDb)).not.toThrow();
    const nothing = trustDeps({ ownerSid: () => 'S-1-5-21-1-2-3-1001', exists: () => false });
    expect(() => assertTrustedDataDir(DIR, DB, nothing)).not.toThrow();
  });

  it('honours SYNCVAULT_TRUST_DATA_DIR=1', () => {
    expect(() =>
      assertTrustedDataDir(
        DIR,
        DB,
        trustDeps({
          ownerSid: () => 'S-1-5-21-1-2-3-1001',
          env: { SYNCVAULT_TRUST_DATA_DIR: '1' },
        }),
      ),
    ).not.toThrow();
  });

  describe('POSIX', () => {
    function posixDeps(over: Partial<Parameters<typeof assertTrustedDataDir>[2]> = {}) {
      return trustDeps({ platform: 'linux', euid: () => 1000, ...over });
    }

    it('refuses a directory owned by another local account', () => {
      expect(() =>
        assertTrustedDataDir(
          '/var/lib/syncvault',
          '/var/lib/syncvault/syncvault.db',
          posixDeps({ statDir: () => ({ uid: 1001, mode: 0o40700 }) }),
        ),
      ).toThrow(/Refusing to start/);
    });

    it('refuses a group- or other-writable directory', () => {
      // The direct analogue of the inherited `BUILTIN\Users:(AD)` ACE: whoever
      // may write into the directory may replace the database in it.
      for (const mode of [0o40777, 0o40770, 0o40702]) {
        expect(() =>
          assertTrustedDataDir(
            '/var/lib/syncvault',
            '/var/lib/syncvault/syncvault.db',
            posixDeps({ statDir: () => ({ uid: 1000, mode }) }),
          ),
        ).toThrow(/Refusing to start/);
      }
    });

    it('accepts a directory owned by this account or by root, kept private', () => {
      expect(() =>
        assertTrustedDataDir(
          '/var/lib/syncvault',
          '/var/lib/syncvault/syncvault.db',
          posixDeps({ statDir: () => ({ uid: 1000, mode: 0o40700 }) }),
        ),
      ).not.toThrow();
      expect(() =>
        assertTrustedDataDir(
          '/var/lib/syncvault',
          '/var/lib/syncvault/syncvault.db',
          posixDeps({ statDir: () => ({ uid: 0, mode: 0o40755 }) }),
        ),
      ).not.toThrow();
    });
  });
});

// ---------------------------------------------------------------------------
// The refusal message an operator actually reads
// ---------------------------------------------------------------------------
// Verified on real Windows 11 (.win-test step 9): handing the LocalSystem
// service a data directory owned by a normal account made it refuse with
// DATA_DIR_UNTRUSTED — exactly as designed. Reading that refusal back out of
// the winsw log showed two defects in the message itself.
describe('UntrustedDataDirError message (read back from a real winsw log)', () => {
  const DIR = 'C:\\ProgramData\\SyncVault';
  const DB = `${DIR}\\syncvault.db`;
  const FOREIGN = 'S-1-5-21-3090997657-1400357990-2712662489-1000';

  function messageFor(dir = DIR): string {
    try {
      assertTrustedDataDir(dir, DB, {
        platform: 'win32',
        env: {},
        exists: () => true,
        statDir: () => ({ uid: 0, mode: 0o40700 }),
        euid: () => 0,
        ownerSid: () => FOREIGN,
      });
    } catch (err) {
      return (err as Error).message;
    }
    throw new Error('expected a refusal');
  }

  it('names the real directory in the remedy, not a <dir> placeholder', () => {
    // The message opened with the real path and then told the operator to run
    // `icacls "<dir>" /setowner Administrators /T` — a command that fails as
    // printed. At a security refusal the remedy has to be copy-pasteable.
    const msg = messageFor();
    expect(msg).not.toContain('<dir>');
    expect(msg).toContain(`icacls "${DIR}" /setowner Administrators /T`);
  });

  it('is pure ASCII — winsw logs are read in the console codepage', () => {
    // The real log rendered `service — running with full privileges —` as
    // `service ?" running with full privileges ?"`. The file is UTF-8; `type`,
    // `Get-Content` on Windows PowerShell 5.1 and the SCM console are not.
    // A corrupted message is worst at exactly the moment this one is printed.
    const msg = messageFor();
    const nonAscii = [...msg].filter((c) => c.codePointAt(0)! > 0x7f);
    expect(nonAscii, `non-ASCII characters in the refusal: ${nonAscii.join(' ')}`).toEqual([]);
  });

  it('still carries the code and the three ways out', () => {
    const msg = messageFor();
    expect(msg).toContain('SYNCVAULT_DATA_DIR');
    expect(msg).toContain('SYNCVAULT_TRUST_DATA_DIR=1');
    expect(msg).toContain(FOREIGN);
  });
});

// ---------------------------------------------------------------------------
// Port conflict: the desktop app and the service both bind 7432
// ---------------------------------------------------------------------------
// Electron handles this and it is right to: `electron-main.ts` catches
// EADDRINUSE, probes /health, and uses the already-running service. The
// service had no such branch — `app.listen()` threw a bare EADDRINUSE, winsw
// retried three times and gave up, and the operator got a stack trace in a
// log file for the documented workflow "install the service from the machine
// you are sitting at, with the app open".
//
// The service must NOT mirror Electron's fallback. Adopting the desktop app's
// server would run the background engine against %APPDATA%\...\syncvault.db
// instead of %ProgramData%\SyncVault\syncvault.db — a different set of jobs,
// silently. A backup engine running the wrong job set while reporting success
// is the failure mode this project ranks worst. Fail loudly instead.
describe('port conflict (service vs. desktop app)', () => {
  it('recognises EADDRINUSE by code', () => {
    const err = Object.assign(new Error('listen EADDRINUSE: address already in use'), {
      code: 'EADDRINUSE',
    });
    expect(isAddressInUse(err)).toBe(true);
  });

  it('recognises it by message when the code is missing', () => {
    // Fastify wraps listen errors; the shape is not guaranteed to keep `code`.
    expect(isAddressInUse(new Error('listen EADDRINUSE: address already in use'))).toBe(true);
  });

  it('does not claim unrelated failures are port conflicts', () => {
    expect(isAddressInUse(Object.assign(new Error('nope'), { code: 'EACCES' }))).toBe(false);
    expect(isAddressInUse(new Error('something else'))).toBe(false);
    expect(isAddressInUse(null)).toBe(false);
    expect(isAddressInUse('EADDRINUSE')).toBe(false);
  });

  it('explains who is holding the port and what the operator should do', () => {
    const msg = portConflictMessage(7432, 'C:\\ProgramData\\SyncVault');
    expect(msg).toContain('7432');
    // Both the diagnosis ...
    expect(msg).toMatch(/desktop app|SyncVault/i);
    // ... and the fact that we did NOT quietly use the other instance.
    expect(msg).toMatch(/not start|refus/i);
    expect(msg).toContain('C:\\ProgramData\\SyncVault');
  });

  it('keeps the port-conflict message ASCII too', () => {
    const msg = portConflictMessage(7432, 'C:\\ProgramData\\SyncVault');
    expect([...msg].filter((c) => c.codePointAt(0)! > 0x7f)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// readWindowsOwnerSid — the input to the S4 trust decision
// ---------------------------------------------------------------------------
// This had no test at all, and it is the function the whole S4 refusal rests
// on: it builds a PowerShell command out of a path the operator controls
// (SYNCVAULT_DATA_DIR), runs it as LocalSystem, and its answer decides whether
// the service adopts a database. Two things must hold, and neither was pinned.
describe('ownerSidCommand (runs as LocalSystem with an operator-supplied path)', () => {
  it('escapes single quotes so a crafted path cannot close the string', () => {
    // PowerShell single-quoted strings escape `'` by doubling it. Without
    // this, a directory named  C:\x'; Remove-Item -Recurse C:\ ; '
    // would run as SYSTEM.
    const args = ownerSidCommand("C:\\x'; Remove-Item -Recurse C:\\ ; '");
    const command = args[args.length - 1] as string;
    expect(command).toContain("'C:\\x''; Remove-Item -Recurse C:\\ ; '''");
    // The injected statement must not sit outside the quoted literal: every
    // quote in the command is either the opening one, the closing one, or a
    // doubled pair.
    expect(command.match(/'/g)?.length).toBe(2 + 4);
  });

  it('passes -NoProfile and -NonInteractive so a profile cannot change the output', () => {
    const args = ownerSidCommand('C:\\ProgramData\\SyncVault');
    expect(args).toContain('-NoProfile');
    expect(args).toContain('-NonInteractive');
  });

  it('asks for the SID form, not the account name', () => {
    // Account names are localised (BUILTIN\Administrators vs Administratoren)
    // and ambiguous across machines; TRUSTED_OWNER_SIDS holds SIDs.
    const command = ownerSidCommand('C:\\ProgramData\\SyncVault').at(-1) as string;
    expect(command).toContain('System.Security.Principal.SecurityIdentifier');
    expect(command).toContain('-LiteralPath');
  });
});

describe('parseOwnerSid (an unreadable owner must never read as trusted)', () => {
  it('accepts a real SID', () => {
    expect(parseOwnerSid('S-1-5-32-544\r\n')).toBe('S-1-5-32-544');
    expect(parseOwnerSid('  S-1-5-21-3090997657-1400357990-2712662489-1000  ')).toBe(
      'S-1-5-21-3090997657-1400357990-2712662489-1000',
    );
  });

  it('rejects anything that is not one', () => {
    // Each of these would otherwise flow into TRUSTED_OWNER_SIDS.has(...) and
    // come back false anyway — but null is the honest answer, and null is what
    // assertTrustedDataDir turns into a refusal rather than a silent pass.
    for (const bad of ['', '   ', 'BUILTIN\\Administrators', 'Get-Acl : Access denied', 'S-1-']) {
      expect(parseOwnerSid(bad), `should reject ${JSON.stringify(bad)}`).toBeNull();
    }
  });

  it('rejects a SID with a PowerShell warning banner glued to it', () => {
    // -NoProfile makes this unlikely, not impossible. Two lines is not a SID.
    expect(parseOwnerSid('WARNING: something\nS-1-5-32-544')).toBeNull();
  });
});

// The icacls walks carry `/L` so they never follow a link OUT of the data
// directory. A link that IS the data directory, or sits inside it, still
// hurts: `/L` would protect the junction object instead of its target, and a
// junction named `logs` would have the SYSTEM logger write wherever it points.
describe('assertNoLinksInDataDir', () => {
  let tmp: string;
  beforeEach(() => {
    // realpath: a symlinked $TMPDIR would otherwise look like a linked parent.
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sv-link-')));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('accepts a real directory tree', () => {
    const dir = path.join(tmp, 'data');
    fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'syncvault.db'), '');
    expect(() => assertNoLinksInDataDir(dir)).not.toThrow();
  });

  it('refuses a data directory that is a link (junctions report the same)', () => {
    const target = path.join(tmp, 'elsewhere');
    fs.mkdirSync(target);
    const dir = path.join(tmp, 'data');
    fs.symlinkSync(target, dir, 'junction');
    expect(() => assertNoLinksInDataDir(dir)).toThrow(DataDirIsLinkError);
  });

  it('refuses a data directory reached through a linked parent', () => {
    const realParent = path.join(tmp, 'real');
    fs.mkdirSync(path.join(realParent, 'data'), { recursive: true });
    const linkedParent = path.join(tmp, 'linked');
    fs.symlinkSync(realParent, linkedParent, 'junction');
    expect(() => assertNoLinksInDataDir(path.join(linkedParent, 'data'))).toThrow(
      DataDirIsLinkError,
    );
  });

  it('refuses a link planted anywhere inside the tree, naming it', () => {
    const dir = path.join(tmp, 'data');
    fs.mkdirSync(path.join(dir, 'undo-trash', 'job-1'), { recursive: true });
    const target = path.join(tmp, 'C-Windows');
    fs.mkdirSync(target);
    const planted = path.join(dir, 'undo-trash', 'job-1', 'logs');
    fs.symlinkSync(target, planted, 'junction');
    expect(() => assertNoLinksInDataDir(dir)).toThrow(planted);
  });
});

describe('secureDataDir on an empty directory', () => {
  it('skips the /reset walk, whose glob would match nothing', () => {
    const calls: string[][] = [];
    secureDataDir('C:\\ProgramData\\SyncVault', {
      ...deps({ platform: 'win32' }),
      run: (file, args) => calls.push([file, ...args]),
      hasChildren: () => false,
    });
    expect(calls).toHaveLength(2);
    expect(calls.some((c) => c.includes('/reset'))).toBe(false);
  });
});
