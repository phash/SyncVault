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
  assertNothingPlantedDuringStartup,
  startupPlantSnapshot,
  assertTrustedDataDir,
  DataDirHardeningError,
  DataDirIsLinkError,
  DataDirNotPreparedError,
  classifyProcessIdentity,
  verifyPreparedDataDir,
  protectedDirectoryAclScript,
  isAddressInUse,
  ownerSidCommand,
  parseOwnerSid,
  portConflictMessage,
  secureDataDir,
  windowsHardeningCommands,
} from './service-main.js';
import { serviceSid } from './windows-acl.js';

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
  const DIR = 'C:\\ProgramData\\SyncVault';
  const ICACLS = 'C:\\Windows\\System32\\icacls.exe';

  it('spawns every tool by its absolute System32 path (SEC-21)', () => {
    // A bare name is resolved through the CURRENT DIRECTORY first.
    const { directory, tree } = windowsHardeningCommands(DIR, { SystemRoot: 'D:\\Win' });
    for (const [file] of [...directory, ...tree]) {
      expect(file).toMatch(/^D:\\Win\\System32\\/);
    }
  });
  function runAll(over: Partial<Parameters<typeof secureDataDir>[1]> = {}): string[][] {
    const calls: string[][] = [];
    secureDataDir(DIR, {
      ...deps({ platform: 'win32' }),
      run: (file, args) => calls.push([file, ...args]),
      ...over,
    });
    return calls;
  }

  it('sets owner and DACL of the directory in ONE atomic Set-Acl', () => {
    // The icacls way (`/reset`, then `/inheritance:r /grant:r`) re-enables
    // inheritance in between: for that moment the directory carries
    // ProgramData's Users:(CI)(AD) again — on every start.
    const { directory } = windowsHardeningCommands(DIR);
    expect(directory).toHaveLength(1);
    const [file, ...args] = directory[0] ?? [];
    expect(file).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    const script = args.at(-1) ?? '';
    expect(script).toBe(protectedDirectoryAclScript(DIR));
    expect(script.endsWith(`Set-Acl -LiteralPath '${DIR}' -AclObject $acl`)).toBe(true);
  });

  it('starts from an EMPTY, protected ACL — no planted or inherited ACE survives', () => {
    const script = protectedDirectoryAclScript(DIR);
    // A fresh object: writing it replaces every ACE, explicit or inherited.
    expect(script).toContain('New-Object System.Security.AccessControl.DirectorySecurity');
    expect(script).not.toMatch(/Get-Acl/);
    // Protected, and inherited ACEs NOT copied in.
    expect(script).toContain('SetAccessRuleProtection($true, $false)');
    expect(script).toContain(
      "SetOwner([System.Security.Principal.SecurityIdentifier]'S-1-5-32-544')",
    );
    expect(script).toContain("$ErrorActionPreference = 'Stop'");
  });

  it('grants exactly SYSTEM and Administrators — standard users get nothing', () => {
    const script = protectedDirectoryAclScript(DIR);
    // SIDs, not names: `Administratoren` on a German install.
    const sids = /foreach \(\$sid in ([^)]*)\)/.exec(script)?.[1] ?? '';
    expect(sids).toBe("'S-1-5-18', 'S-1-5-32-544'");
    // The database holds the auth token and SMTP credentials: read access is
    // control of a SYSTEM service.
    expect(script).not.toContain('S-1-5-32-545');
    expect(script).toContain("'ContainerInherit,ObjectInherit'");
  });

  it('quotes the path so it cannot break out of the literal', () => {
    // Runs as LocalSystem with an operator-controlled path.
    const evil = "C:\\x'; Remove-Item C:\\ ; '";
    const script = protectedDirectoryAclScript(evil);
    expect(script).toContain(`-LiteralPath '${evil.replace(/'/g, "''")}' -AclObject`);
  });

  it('re-owns and resets everything below, which also heals a 0.10.0 tree', () => {
    const { tree } = windowsHardeningCommands(DIR);
    expect(tree).toEqual([
      [
        ICACLS,
        'C:\\ProgramData\\SyncVault\\*',
        '/setowner',
        '*S-1-5-32-544',
        '/T',
        '/C',
        '/L',
        '/Q',
      ],
      [ICACLS, 'C:\\ProgramData\\SyncVault\\*', '/reset', '/T', '/C', '/L', '/Q'],
    ]);
  });

  it('never lets a tree walk follow a symlink or junction out of the directory', () => {
    const { tree } = windowsHardeningCommands(DIR);
    for (const cmd of tree) expect(cmd).toContain('/L');
  });

  it('walks the tree until it succeeded once, then only touches the directory', () => {
    let marked = 0;
    const first = runAll({ treeHardened: () => false, markTreeHardened: () => (marked += 1) });
    expect(first.some((c) => c.includes('/T'))).toBe(true);
    expect(marked).toBe(1);
    const later = runAll({ treeHardened: () => true, markTreeHardened: () => (marked += 1) });
    expect(later.some((c) => c.includes('/T'))).toBe(false);
    expect(later.some((c) => c[0]?.endsWith('powershell.exe') === true)).toBe(true);
    expect(marked).toBe(1);
  });

  // Fix run 5: the marker is read AFTER the directory lock-down — before it,
  // a user could still plant or hard-link one.
  it('asks whether the tree is hardened only after the directory lock-down ran', () => {
    const order: string[] = [];
    runAll({
      run: (file) => order.push(file.endsWith('powershell.exe') ? 'lockdown' : 'walk'),
      treeHardened: () => {
        order.push('marker');
        return false;
      },
    });
    expect(order).toEqual(['lockdown', 'marker', 'walk', 'walk']);
  });

  it('skips the tree walk in an empty directory, where its glob matches nothing', () => {
    let marked = 0;
    const calls = runAll({ hasChildren: () => false, markTreeHardened: () => (marked += 1) });
    expect(calls.some((c) => c.includes('/T'))).toBe(false);
    // Not marked: the logs created next still need their one walk.
    expect(marked).toBe(0);
  });

  it('refuses to start when hardening fails — fail closed', () => {
    let marked = 0;
    expect(() =>
      runAll({
        run: () => {
          throw new Error('Access is denied.');
        },
        markTreeHardened: () => (marked += 1),
      }),
    ).toThrow(DataDirHardeningError);
    expect(marked).toBe(0);
  });

  it('warns and carries on only under the developer escape hatch', () => {
    const warnings: string[] = [];
    let calls = 0;
    secureDataDir(DIR, {
      ...deps({ platform: 'win32' }),
      run: () => {
        calls += 1;
        throw new Error('Access is denied.');
      },
      failOpen: true,
      warn: (message) => warnings.push(message),
    });
    expect(calls).toBe(1);
    expect(warnings).toHaveLength(1);
  });
});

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

  it('does not fire on a first install, when the directory does not exist yet', () => {
    const nothing = trustDeps({ ownerSid: () => 'S-1-5-21-1-2-3-1001', exists: () => false });
    expect(() => assertTrustedDataDir(DIR, DB, nothing)).not.toThrow();
  });

  it('on Windows refuses a user-owned directory even without a database', () => {
    // A directory a standard user created can be swapped for a junction, or
    // keep a WRITE_DAC handle, until the hardening takes it away — "no
    // database yet" does not make it safe to harden through.
    const noDb = trustDeps({
      ownerSid: () => 'S-1-5-21-1-2-3-1001',
      exists: (p: string) => p === DIR,
    });
    expect(() => assertTrustedDataDir(DIR, DB, noDb)).toThrow(/Refusing to start/);
  });

  it('on POSIX stays scoped to adopting an existing database', () => {
    const noDb = trustDeps({
      platform: 'linux',
      statDir: () => ({ uid: 4242, mode: 0o40777 }),
      exists: (p: string) => p === DIR,
    });
    expect(() => assertTrustedDataDir(DIR, DB, noDb)).not.toThrow();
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
    // F11: by SID — `Administrators` is `Administratoren` on a German Windows,
    // and icacls resolves names through the language pack.
    // Review 2026-11-12 #189: a recursive walk an administrator pastes into an
    // elevated prompt must not follow junctions a standard user planted.
    expect(msg).toContain(`icacls "${DIR}" /setowner *S-1-5-32-544 /T /C /L`);
    if (msg.includes('/T')) expect(msg).toContain('/L');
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

  it('refuses a link planted inside a service-written folder, naming it', () => {
    const dir = path.join(tmp, 'data');
    fs.mkdirSync(path.join(dir, 'logs', 'winsw'), { recursive: true });
    const target = path.join(tmp, 'C-Windows');
    fs.mkdirSync(target);
    const planted = path.join(dir, 'logs', 'winsw', 'x');
    fs.symlinkSync(target, planted, 'junction');
    expect(() => assertNoLinksInDataDir(dir)).toThrow(planted);
  });

  // Review 2026-11-12 #95: the undo trash and the staging folder hold copies
  // of the user's files — hundreds of thousands of them — and were walked
  // synchronously on every start, before the port opened. A link that a race
  // left deep in the trash stopped the service for good. Their own entries
  // are still checked; their contents are not walked (the restore, the sweep
  // and the executor refuse links themselves).
  it.each(['undo-trash', 'staging'])('does not walk into %s', (tree) => {
    const dir = path.join(tmp, 'data');
    fs.mkdirSync(path.join(dir, tree, 'run1', 'sub'), { recursive: true });
    const target = path.join(tmp, 'elsewhere');
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(dir, tree, 'run1', 'sub', 'link'), 'junction');
    const walked: string[] = [];
    const readdir = (p: string): fs.Dirent[] => {
      walked.push(p);
      return fs.readdirSync(p, { withFileTypes: true });
    };
    expect(() => assertNoLinksInDataDir(dir, readdir)).not.toThrow();
    expect(walked).toContain(path.resolve(dir));
    expect(walked.some((p) => p.startsWith(path.join(dir, tree)))).toBe(false);
  });

  it.each(['undo-trash', 'staging'])('still refuses %s itself being a link', (tree) => {
    const dir = path.join(tmp, 'data');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(tmp, 'elsewhere');
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(dir, tree), 'junction');
    expect(() => assertNoLinksInDataDir(dir)).toThrow(DataDirIsLinkError);
  });
});

// SVC-3 (review 2026-10-03): node-windows stops the service with an IPC
// message, not a signal. Without a 'message' handler `net stop` skipped the
// whole graceful drain.
describe('installShutdownHandlers (SVC-3)', () => {
  it("drains on node-windows' IPC 'shutdown' message and on every signal", async () => {
    const { EventEmitter } = await import('node:events');
    const { installShutdownHandlers } = await import('./service-main.js');
    const proc = new EventEmitter();
    const reasons: string[] = [];
    installShutdownHandlers(proc, (r) => reasons.push(r));

    proc.emit('message', 'shutdown');
    proc.emit('message', { unrelated: true });
    proc.emit('SIGTERM');
    proc.emit('SIGINT');
    proc.emit('SIGBREAK');

    expect(reasons).toEqual(['ipc', 'SIGTERM', 'SIGINT', 'SIGBREAK']);
  });
});

// Found in the Windows 11 VM: winsw killed node-windows' wrapper.js, then
// aborted ("Access is denied" on a PID-reused csrss it took for a child)
// before it reached this process — which kept running, held the port and
// made every later start fail. A forked child learns of its parent's death
// through the IPC channel closing.
describe('installShutdownHandlers — orphan guard', () => {
  it("shuts down as 'parent-lost' when the wrapper's IPC channel closes", async () => {
    const { EventEmitter } = await import('node:events');
    const { installShutdownHandlers } = await import('./service-main.js');
    const proc = Object.assign(new EventEmitter(), { connected: true });
    const reasons: string[] = [];
    installShutdownHandlers(proc, (r) => reasons.push(r));
    proc.emit('disconnect');
    expect(reasons).toEqual(['parent-lost']);
  });

  it('ignores disconnect when it was never forked (console, systemd)', async () => {
    const { EventEmitter } = await import('node:events');
    const { installShutdownHandlers } = await import('./service-main.js');
    const proc = Object.assign(new EventEmitter(), { connected: false });
    const reasons: string[] = [];
    installShutdownHandlers(proc, (r) => reasons.push(r));
    proc.emit('disconnect');
    expect(reasons).toEqual([]);
  });
});

// Review 2026-11-12 #160: an update, a reconfigure or `service stop` is not a
// machine shutdown — the "beim Herunterfahren" jobs ran (and were cut off at
// 13 s) on every one of them.
describe('shouldRunShutdownJobs (#160)', () => {
  it('skips them for a planned stop and for an orphan, runs them otherwise', async () => {
    const { shouldRunShutdownJobs } = await import('./service-main.js');
    const { writePlannedStopMarker } = await import('./planned-stop.js');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(path.join(tmpdir(), 'sv-shutdown-jobs-'));
    try {
      expect(shouldRunShutdownJobs('ipc', dir)).toBe(true);
      expect(shouldRunShutdownJobs('parent-lost', dir)).toBe(false);
      writePlannedStopMarker(dir);
      expect(shouldRunShutdownJobs('ipc', dir)).toBe(false);
      // Consumed: the next (real) shutdown runs them again.
      expect(shouldRunShutdownJobs('ipc', dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Review 2026-11-12 #62 (owner decision R3 #62): as LocalSystem the service
// hardens its own data dir (Set-Acl, icacls /T). An explicit
// SYNCVAULT_DATA_DIR below a folder users may rename is refused first.
describe('assertDataDirAncestorsSafe (#62)', () => {
  const dir = { isSymbolicLink: () => false, isDirectory: () => true };
  const exposed = {
    policyAllows: () => true,
    lstat: () => dir,
    realpath: (p: string) => p,
    securityOf: (p: string) => ({
      owner: 'S-1-5-32-544',
      protected: false,
      aces: p === 'D:\\Daten' ? [{ sid: 'S-1-5-11', type: 'Allow', rights: 0x301bf }] : [],
    }),
  };

  it('throws an ASCII refusal for an explicit data dir under an exposed parent', async () => {
    const { assertDataDirAncestorsSafe } = await import('./service-main.js');
    let caught: unknown;
    try {
      assertDataDirAncestorsSafe(
        'D:\\Daten\\SyncVault',
        { SYNCVAULT_DATA_DIR: 'D:\\Daten\\SyncVault' },
        exposed,
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toMatch(/D:\\Daten\\SyncVault/);
    // eslint-disable-next-line no-control-regex
    expect(message).toMatch(/^[\x00-\x7f]*$/);
  });

  // 0.12.0 VM smoke: an unreadable ACL is not a user-writable parent.
  it('refuses an unreadable ancestor with its own code and text', async () => {
    const { assertDataDirAncestorsSafe } = await import('./service-main.js');
    let caught: unknown;
    try {
      assertDataDirAncestorsSafe(
        'D:\\Daten\\SyncVault',
        { SYNCVAULT_DATA_DIR: 'D:\\Daten\\SyncVault' },
        {
          ...exposed,
          securityOf: (p: string) => (p === 'D:\\Daten' ? null : exposed.securityOf('C:\\')),
          securityFailure: () => 'timeout',
        },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({ code: 'DATA_DIR_SECURITY_UNREADABLE' });
    const message = (caught as Error).message;
    expect(message).toContain('could not read the permissions of "D:\\Daten" (timeout)');
    expect(message).toMatch(/try again/i);
    expect(message).not.toMatch(/standard user/);
    // eslint-disable-next-line no-control-regex
    expect(message).toMatch(/^[\x00-\x7f]*$/);
  });

  it('leaves the default data dir and the explicit trust escape alone', async () => {
    const { assertDataDirAncestorsSafe } = await import('./service-main.js');
    expect(() => assertDataDirAncestorsSafe('D:\\Daten\\SyncVault', {}, exposed)).not.toThrow();
    expect(() =>
      assertDataDirAncestorsSafe(
        'D:\\Daten\\SyncVault',
        { SYNCVAULT_DATA_DIR: 'D:\\Daten\\SyncVault', SYNCVAULT_TRUST_DATA_DIR: '1' },
        exposed,
      ),
    ).not.toThrow();
  });
});

// Review 2026-11-12 #56: the handlers came last in main(). A forked child
// whose wrapper died DURING startup found the channel already closed, so no
// 'disconnect' was ever registered — it bound 7432 and lived on as an orphan.
describe('installShutdownHandlers — wrapper gone before the handlers (#56)', () => {
  it("shuts down as 'parent-lost' when forked but already disconnected", async () => {
    const { EventEmitter } = await import('node:events');
    const { installShutdownHandlers } = await import('./service-main.js');
    const proc = Object.assign(new EventEmitter(), { connected: false, send: () => true });
    const reasons: string[] = [];
    installShutdownHandlers(proc, (r) => reasons.push(r));
    await Promise.resolve();
    expect(reasons).toEqual(['parent-lost']);
  });
});

// Review 2026-11-12 #56: a stop that arrives while the service is still
// starting is remembered, ends the start, and is never dropped.
describe('createStopLatch (#56)', () => {
  it('remembers the first stop requested before the service is armed', async () => {
    const { createStopLatch } = await import('./service-main.js');
    const latch = createStopLatch();
    latch.request('ipc');
    latch.request('SIGTERM');
    expect(latch.requested()).toBe('ipc');
    const seen: string[] = [];
    latch.arm((r) => seen.push(r));
    // Armed with a stop pending: shut down at once, never sit on it.
    expect(seen).toEqual(['ipc']);
  });

  it('passes stops straight through once armed', async () => {
    const { createStopLatch } = await import('./service-main.js');
    const latch = createStopLatch();
    const seen: string[] = [];
    latch.arm((r) => seen.push(r));
    latch.request('parent-lost');
    expect(seen).toEqual(['parent-lost']);
  });
});

// A predecessor that is still shutting down (or an orphan the guard above is
// about to end) holds the port for a few seconds; failing at once burned
// node-windows' few restarts and left the service stopped.
describe('listenWithRetry', () => {
  const inUse = Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' });

  it('retries while the port is taken and succeeds once it is free', async () => {
    const { listenWithRetry } = await import('./service-main.js');
    let calls = 0;
    await listenWithRetry(
      async () => {
        if (++calls < 3) throw inUse;
      },
      { timeoutMs: 10_000, intervalMs: 1, sleep: async () => undefined },
    );
    expect(calls).toBe(3);
  });

  it('gives up with the address-in-use error after the timeout', async () => {
    const { listenWithRetry } = await import('./service-main.js');
    let calls = 0;
    await expect(
      listenWithRetry(
        async () => {
          calls++;
          throw inUse;
        },
        { timeoutMs: 5, intervalMs: 1, sleep: async () => undefined },
      ),
    ).rejects.toBe(inUse);
    expect(calls).toBeGreaterThan(1);
  });

  // Review 2026-11-12 #56: a stop during the wait ends the retrying.
  it('stops retrying once shouldAbort says so', async () => {
    const { listenWithRetry, StartupAbortedError } = await import('./service-main.js');
    let calls = 0;
    await expect(
      listenWithRetry(
        async () => {
          calls++;
          throw inUse;
        },
        {
          timeoutMs: 10_000,
          intervalMs: 1,
          sleep: async () => undefined,
          shouldAbort: () => calls >= 1,
        },
      ),
    ).rejects.toBeInstanceOf(StartupAbortedError);
    expect(calls).toBe(1);
  });

  it('does not retry other errors', async () => {
    const { listenWithRetry } = await import('./service-main.js');
    const other = new Error('EACCES');
    let calls = 0;
    await expect(
      listenWithRetry(
        async () => {
          calls++;
          throw other;
        },
        { timeoutMs: 10_000, intervalMs: 1, sleep: async () => undefined },
      ),
    ).rejects.toBe(other);
    expect(calls).toBe(1);
  });
});

// SEC-6 (owner decision 2026-10-03): the service runs as NT SERVICE\syncvault.exe.
// That account cannot set an owner or a protected DACL, so it only VERIFIES
// the directory `syncvault service install` prepared, and refuses otherwise.
describe('verifyPreparedDataDir (virtual service account)', () => {
  const DIR = 'C:\\ProgramData\\SyncVault';
  const sid = serviceSid();
  const prepared = {
    owner: 'S-1-5-32-544',
    protected: true,
    aces: [
      { sid: 'S-1-5-18', type: 'Allow' },
      { sid: 'S-1-5-32-544', type: 'Allow' },
      { sid, type: 'Allow' },
    ],
  };

  it('accepts the directory the elevated install prepared', () => {
    expect(() =>
      verifyPreparedDataDir(DIR, { exists: () => true, readAclReport: () => prepared }),
    ).not.toThrow();
  });

  it('refuses to create it — ProgramData would lend it Users:(CI)(AD)', () => {
    expect(() =>
      verifyPreparedDataDir(DIR, { exists: () => false, readAclReport: () => prepared }),
    ).toThrow(DataDirNotPreparedError);
  });

  it('refuses an ACL that grants standard users anything', () => {
    const open = { ...prepared, aces: [...prepared.aces, { sid: 'S-1-5-32-545', type: 'Allow' }] };
    expect(() =>
      verifyPreparedDataDir(DIR, { exists: () => true, readAclReport: () => open }),
    ).toThrow(/syncvault service install/);
  });

  it('refuses when the permissions cannot be read', () => {
    expect(() =>
      verifyPreparedDataDir(DIR, { exists: () => true, readAclReport: () => null }),
    ).toThrow(DataDirNotPreparedError);
  });

  // F9 (review 2026-10-04): the service SID gets Modify now. Installs hardened
  // before that grant it FullControl (WRITE_DAC / WRITE_OWNER); the virtual
  // account cannot repair that itself, and refusing would brick every one of
  // them — so it starts, and says how to repair (elevated reconfigure).
  it('accepts a service SID with FullControl but warns how to reduce it (F9)', () => {
    const legacy = {
      ...prepared,
      aces: [
        { sid: 'S-1-5-18', type: 'Allow', rights: 0x1f01ff },
        { sid: 'S-1-5-32-544', type: 'Allow', rights: 0x1f01ff },
        { sid, type: 'Allow', rights: 0x1f01ff },
      ],
    };
    const warnings = verifyPreparedDataDir(DIR, {
      exists: () => true,
      readAclReport: () => legacy,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/syncvault service reconfigure/);
  });

  it('has nothing to warn about with the Modify grant', () => {
    const current = {
      ...prepared,
      aces: [
        { sid: 'S-1-5-18', type: 'Allow', rights: 0x1f01ff },
        { sid: 'S-1-5-32-544', type: 'Allow', rights: 0x1f01ff },
        { sid, type: 'Allow', rights: 0x1301bf },
      ],
    };
    expect(
      verifyPreparedDataDir(DIR, { exists: () => true, readAclReport: () => current }),
    ).toEqual([]);
  });
});

// Review 2026-11-12 #94: an administrator set the service to log on as a
// domain account (NAS access). Its token is not S-1-5-18, so the service took
// the virtual-account path, refused the data dir and told the admin to run
// reconfigure — which would replace that account. Owner decision: such an
// account can run the service once the data dir lets it in.
describe('a service running as another account (#94)', () => {
  const DIR = 'C:\\ProgramData\\SyncVault';
  const DOMAIN = 'S-1-5-21-111-222-333-1105';
  const sid = serviceSid();

  it('classifies the process identity three ways', () => {
    expect(classifyProcessIdentity('S-1-5-18')).toBe('localsystem');
    expect(classifyProcessIdentity(sid)).toBe('virtual');
    expect(classifyProcessIdentity(DOMAIN)).toBe('other');
    // An unreadable identity keeps the strict virtual-account check.
    expect(classifyProcessIdentity(null)).toBe('virtual');
  });

  it("accepts a prepared data dir that also lets the account's own SID in", () => {
    const report = {
      owner: 'S-1-5-32-544',
      protected: true,
      aces: [
        { sid: 'S-1-5-18', type: 'Allow' },
        { sid: 'S-1-5-32-544', type: 'Allow' },
        { sid: DOMAIN, type: 'Allow', rights: 0x1301bf, inheritance: 3 },
      ],
    };
    expect(() =>
      verifyPreparedDataDir(DIR, { exists: () => true, readAclReport: () => report }, DOMAIN),
    ).not.toThrow();
    // The same entry is a stranger's for the virtual account.
    expect(() =>
      verifyPreparedDataDir(DIR, { exists: () => true, readAclReport: () => report }),
    ).toThrow(DataDirNotPreparedError);
  });

  it('names the account and the grant that lets it in, not the virtual account', () => {
    let message = '';
    try {
      verifyPreparedDataDir(DIR, { exists: () => true, readAclReport: () => null }, DOMAIN);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain(DOMAIN);
    expect(message).toContain(`*${DOMAIN}:(OI)(CI)M`);
    expect(message).toContain('/L');
    expect(message).not.toMatch(/\/T\b/);
    expect(message).not.toContain('which may use but never');
    // Read back from the winsw log: ASCII only.
    expect(/^[\x20-\x7e]*$/.test(message)).toBe(true);
  });
});

// Follow-up of #94: the check only ALLOWED the account's SID; a data dir
// prepared for the virtual account passed for a domain account without any
// entry, and the service then died at the DB open. And one remedy (the
// grant) was printed for every reason, though it fixes only one of them.
describe('a service running as another account: each reason has its own remedy', () => {
  const DIR = 'C:\\ProgramData\\SyncVault';
  const DOMAIN = 'S-1-5-21-111-222-333-1105';
  const USERS = 'S-1-5-32-545';
  const sid = serviceSid();
  const base = {
    owner: 'S-1-5-32-544',
    protected: true,
    aces: [
      { sid: 'S-1-5-18', type: 'Allow', rights: 0x1f01ff, inheritance: 3 },
      { sid: 'S-1-5-32-544', type: 'Allow', rights: 0x1f01ff, inheritance: 3 },
    ],
  };
  const grant = `*${DOMAIN}:(OI)(CI)M`;

  function messageOf(report: unknown, exists = true): string {
    try {
      verifyPreparedDataDir(
        DIR,
        { exists: () => exists, readAclReport: () => report as never },
        DOMAIN,
      );
    } catch (err) {
      expect(err).toBeInstanceOf(DataDirNotPreparedError);
      const msg = err instanceof Error ? err.message : String(err);
      expect(/^[\x20-\x7e]*$/.test(msg)).toBe(true);
      return msg;
    }
    return '';
  }

  it("refuses the virtual account's data dir that has no entry for the account, with the grant", () => {
    const msg = messageOf({
      ...base,
      aces: [...base.aces, { sid, type: 'Allow', rights: 0x1301bf, inheritance: 3 }],
    });
    expect(msg).toMatch(/no entry for/);
    expect(msg).toContain(grant);
  });

  it('refuses a read-only entry for the account (the database needs Modify)', () => {
    const msg = messageOf({
      ...base,
      aces: [...base.aces, { sid: DOMAIN, type: 'Allow', rights: 0x1200a9, inheritance: 3 }],
    });
    expect(msg).toContain(grant);
  });

  it('accepts a Modify entry inherited by files and subfolders', () => {
    expect(
      messageOf({
        ...base,
        aces: [...base.aces, { sid: DOMAIN, type: 'Allow', rights: 0x1301bf, inheritance: 3 }],
      }),
    ).toBe('');
  });

  it('a missing dir is not fixed by a grant: it names the elevated reconfigure', () => {
    const msg = messageOf(base, false);
    expect(msg).toMatch(/does not exist/);
    expect(msg).toContain('syncvault service reconfigure --force');
    expect(msg).toContain('services.msc');
    // The grant comes only after the folder exists again.
    expect(msg.indexOf('reconfigure --force')).toBeLessThan(msg.indexOf(grant));
  });

  it('a foreign entry is named, with the command that removes it, not a grant', () => {
    const msg = messageOf({
      ...base,
      aces: [
        ...base.aces,
        { sid: DOMAIN, type: 'Allow', rights: 0x1301bf, inheritance: 3 },
        { sid: USERS, type: 'Allow', rights: 0x1200a9, inheritance: 3 },
      ],
    });
    expect(msg).toContain(USERS);
    expect(msg).toContain(`/remove:g "*${USERS}" /L`);
    expect(msg).not.toContain(grant);
  });

  it('an unprotected dir is told to stop inheriting, not to add a grant', () => {
    const msg = messageOf({
      ...base,
      protected: false,
      aces: [...base.aces, { sid: DOMAIN, type: 'Allow', rights: 0x1301bf, inheritance: 3 }],
    });
    expect(msg).toContain('/inheritance:d /L');
    expect(msg).not.toContain(grant);
  });
});

// F11 (review 2026-10-04): the hardening refusal told the operator to "run
// the service as LocalSystem (the default after syncvault service install)" —
// a fresh install runs as the virtual account.
describe('DataDirHardeningError message', () => {
  it('does not claim LocalSystem is the default after install', () => {
    const msg = new DataDirHardeningError('C:\\ProgramData\\SyncVault', 'icacls', 'denied').message;
    expect(msg).not.toMatch(/default after/i);
    expect(msg).toMatch(/syncvault service reconfigure/);
  });
});

// Review of fix run 4 (S4): a standard user who won the mkdir race could plant
// a restore journal plus a `.pre-restore-*` file instead of syncvault.db; the
// "database appeared during startup" check passed and the restore recovery
// renamed the planted file into place for the SYSTEM service to adopt.
describe('assertNothingPlantedDuringStartup', () => {
  const dbPath = path.join('C:', 'ProgramData', 'SyncVault', 'syncvault.db');

  it('refuses a restore journal that appeared during startup', () => {
    const before = startupPlantSnapshot(dbPath, () => false);
    const now = (p: string): boolean => p === `${dbPath}.restore-pending`;
    expect(() =>
      assertNothingPlantedDuringStartup(path.dirname(dbPath), dbPath, before, now),
    ).toThrow(/restore journal appeared during startup/);
  });

  it('refuses a database that appeared during startup', () => {
    const before = startupPlantSnapshot(dbPath, () => false);
    expect(() =>
      assertNothingPlantedDuringStartup(path.dirname(dbPath), dbPath, before, (p) => p === dbPath),
    ).toThrow(/database appeared during startup/);
  });

  it('accepts a journal that was already there at the trust check', () => {
    const journal = (p: string): boolean => p === `${dbPath}.restore-pending`;
    const before = startupPlantSnapshot(dbPath, journal);
    expect(() =>
      assertNothingPlantedDuringStartup(path.dirname(dbPath), dbPath, before, journal),
    ).not.toThrow();
  });
});
