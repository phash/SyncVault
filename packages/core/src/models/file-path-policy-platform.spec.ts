// ---------------------------------------------------------------------------
// SyncVault — FilePathPolicy platform matrix (SEC-7, SEC-8, TST-2, TST-3,
// CORE-16, CORE-27)
// ---------------------------------------------------------------------------
// The default `resolveSafePath` export reads the real process platform, env
// and filesystem, so its Windows branches never ran on the Linux dev host —
// which is how a Windows-on-D: install, a LocalSystem service profile and a
// `\/server/share` UNC spelling all slipped past review. `createPathPolicy`
// takes the host as data, so every Windows rule below is exercised with
// `path.win32` semantics and a fake realpath on any OS.
// ---------------------------------------------------------------------------

import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  createPathPolicy,
  createRunPathPolicy,
  linkLeadsOntoShare,
  nodePathPolicyHost,
  resolveSafeWritePath,
  PathTraversalError,
  PathNotAllowedError,
  type PathPolicyHost,
} from './file-path-policy.js';
import { mkdirAndReverify } from '../workflow/operations/safe-fs.js';

/**
 * Fake Windows filesystem. `existing` lists canonical (on-disk case) paths;
 * every ancestor of an entry exists implicitly. `links` maps an alias (a
 * junction, a symlink or an 8.3 short name) to its canonical target.
 */
function winHost(opts: {
  env?: Record<string, string | undefined>;
  existing?: string[];
  links?: Record<string, string>;
}): PathPolicyHost {
  const canonical = new Map<string, string>();
  for (const entry of opts.existing ?? []) {
    let cur = entry;
    for (;;) {
      canonical.set(cur.toLowerCase(), cur);
      const parent = path.win32.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  const links = Object.entries(opts.links ?? {}).map(
    ([from, to]) => [from.toLowerCase(), to] as const,
  );
  const follow = (p: string): string => {
    const lower = p.toLowerCase();
    for (const [from, to] of links) {
      if (lower === from) return to;
      if (lower.startsWith(from + '\\')) return to + p.slice(from.length);
    }
    return p;
  };
  return {
    platform: 'win32',
    env: {
      SystemDrive: 'C:',
      SystemRoot: 'C:\\Windows',
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      ProgramData: 'C:\\ProgramData',
      PUBLIC: 'C:\\Users\\Public',
      USERPROFILE: 'C:\\Users\\alice',
      APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
      ...opts.env,
    },
    homedir: () => opts.env?.['USERPROFILE'] ?? 'C:\\Users\\alice',
    realpath: (p) => {
      // Like Win32, a trailing separator on a non-root folder names the
      // folder itself (`N:\` mapped to `\\srv\share\sub` → `\\srv\share\sub\`).
      let target = follow(p);
      if (target.endsWith('\\') && path.win32.parse(target).root !== target) {
        target = target.slice(0, -1);
      }
      const hit = canonical.get(target.toLowerCase());
      if (hit === undefined) {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
      }
      return hit;
    },
    isSymbolicLink: (p) => links.some(([from]) => from === p.toLowerCase()),
  };
}

function posixHost(opts: {
  env?: Record<string, string | undefined>;
  existing?: string[];
  links?: Record<string, string>;
}): PathPolicyHost {
  const existing = new Set<string>();
  for (const entry of opts.existing ?? []) {
    let cur = entry;
    for (;;) {
      existing.add(cur);
      const parent = path.posix.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  const links = opts.links ?? {};
  return {
    platform: 'linux',
    env: { ...opts.env },
    homedir: () => '/home/alice',
    realpath: (p) => {
      for (const [from, to] of Object.entries(links)) {
        if (p === from) return to;
        if (p.startsWith(from + '/')) return to + p.slice(from.length);
      }
      if (!existing.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return p;
    },
    isSymbolicLink: (p) => Object.prototype.hasOwnProperty.call(links, p),
  };
}

const ALICE_DOCS = 'C:\\Users\\alice\\Documents';

describe('createPathPolicy — Windows UNC / device spellings (SEC-7)', () => {
  const policy = createPathPolicy(winHost({ existing: [ALICE_DOCS] }));

  it.each([
    ['backslash-slash UNC', '\\/srv/share/file.txt'],
    ['slash-backslash device pipe', '/\\.\\pipe\\x'],
    ['mixed UNC', '/\\server\\share'],
    ['NT object namespace', '\\??\\C:\\Users\\alice\\Documents\\x'],
    ['Win32 file namespace', '\\\\?\\C:\\Users\\alice\\Documents\\x'],
    ['Win32 device namespace', '\\\\.\\PHYSICALDRIVE0'],
    ['GLOBALROOT', '//?/GLOBALROOT/Device/HarddiskVolume1/x'],
    ['forward-slash UNC', '//server/share/x'],
    ['Win32 file namespace UNC', '\\\\?\\UNC\\server\\share\\x'],
    ['administrative share', '\\\\server\\C$\\Windows'],
    ['IPC$', '\\\\server\\IPC$'],
  ])('rejects %s before anything touches the filesystem', (_label, input) => {
    expect(() => policy.resolveSafePath(input)).toThrow(PathTraversalError);
  });
});

describe('createPathPolicy — Windows aliases (TST-3)', () => {
  const policy = createPathPolicy(
    winHost({
      existing: [ALICE_DOCS, 'C:\\Windows\\System32', 'C:\\Program Files\\App'],
      links: {
        // NTFS junction inside an allowed root pointing at the OS
        'C:\\Users\\alice\\Documents\\junction': 'C:\\Windows',
        // 8.3 short name resolved by GetFinalPathNameByHandle
        'C:\\PROGRA~1': 'C:\\Program Files',
      },
    }),
  );

  it.each([
    ['trailing dot', 'C:\\Windows.\\System32\\evil.dll'],
    ['trailing space', 'C:\\Windows \\System32\\evil.dll'],
    ['trailing dot on the leaf', 'C:\\Users\\alice\\Documents\\file.txt.'],
  ])('rejects a %s segment that Win32 would silently strip', (_label, input) => {
    expect(() => policy.resolveSafePath(input, { allowedRoots: ['C:\\'] })).toThrow(
      PathTraversalError,
    );
  });

  it.each([
    ['::$DATA', 'C:\\Users\\alice\\Documents\\file.txt::$DATA'],
    ['named stream', 'C:\\Users\\alice\\Documents\\file.txt:hidden'],
  ])('rejects an alternate data stream (%s)', (_label, input) => {
    expect(() => policy.resolveSafePath(input, { allowedRoots: [ALICE_DOCS] })).toThrow(
      PathTraversalError,
    );
  });

  it('denies a junction inside an allowed root that points at C:\\Windows', () => {
    expect(() =>
      policy.resolveSafePath('C:\\Users\\alice\\Documents\\junction\\System32', {
        allowedRoots: [ALICE_DOCS],
      }),
    ).toThrow(PathNotAllowedError);
  });

  it('denies an 8.3 short name for Program Files', () => {
    expect(() => policy.resolveSafePath('C:\\PROGRA~1\\App\\x.exe')).toThrow(PathNotAllowedError);
  });

  it('folds drive-letter and segment case on Windows', () => {
    expect(() => policy.resolveSafePath('c:\\WINDOWS\\system32\\x')).toThrow(PathNotAllowedError);
    expect(
      policy.resolveSafePath('c:\\users\\ALICE\\documents\\x.txt', { allowedRoots: [ALICE_DOCS] }),
    ).toBe('C:\\Users\\alice\\Documents\\x.txt');
  });

  it('accepts an ordinary file inside the allowed root', () => {
    expect(
      policy.resolveSafePath('C:\\Users\\alice\\Documents\\sub\\a.txt', {
        allowedRoots: [ALICE_DOCS],
      }),
    ).toBe('C:\\Users\\alice\\Documents\\sub\\a.txt');
  });
});

describe('createPathPolicy — Windows system locations from env (SEC-8)', () => {
  it('denies Windows, Program Files and ProgramData on the drive the OS lives on', () => {
    const policy = createPathPolicy(
      winHost({
        env: {
          SystemDrive: 'D:',
          SystemRoot: 'D:\\Windows',
          ProgramFiles: 'D:\\Program Files',
          'ProgramFiles(x86)': 'D:\\Program Files (x86)',
          ProgramData: 'D:\\ProgramData',
          PUBLIC: 'D:\\Users\\Public',
          USERPROFILE: 'D:\\Users\\alice',
          APPDATA: 'D:\\Users\\alice\\AppData\\Roaming',
        },
      }),
    );
    for (const p of [
      'D:\\Windows\\System32\\drivers\\etc\\hosts',
      'd:\\program files\\SyncVault\\SyncVault.exe',
      'D:\\Program Files (x86)\\x',
      'D:\\ProgramData\\SyncVault\\syncvault.db',
      'D:\\Users\\bob\\.ssh\\id_ed25519',
    ]) {
      expect(() => policy.resolveSafePath(p), p).toThrow(PathNotAllowedError);
    }
  });

  it('falls back to C:\\ defaults when the env is empty', () => {
    const policy = createPathPolicy(
      winHost({
        env: {
          SystemDrive: undefined,
          SystemRoot: undefined,
          ProgramFiles: undefined,
          'ProgramFiles(x86)': undefined,
          ProgramData: undefined,
          PUBLIC: undefined,
        },
      }),
    );
    expect(() => policy.resolveSafePath('C:\\Windows\\x')).toThrow(PathNotAllowedError);
    expect(() => policy.resolveSafePath('C:\\ProgramData\\SyncVault\\x')).toThrow(
      PathNotAllowedError,
    );
    expect(() => policy.resolveSafePath('C:\\Users\\bob\\.ssh\\x')).toThrow(PathNotAllowedError);
  });

  // The service runs as LocalSystem / a virtual account: its USERPROFILE is
  // `C:\Windows\system32\config\systemprofile`, so a denylist derived from the
  // process's own profile protected nobody's real profile.
  describe('per-profile secrets for EVERY profile, even under LocalSystem', () => {
    const policy = createPathPolicy(
      winHost({
        env: {
          USERPROFILE: 'C:\\Windows\\system32\\config\\systemprofile',
          APPDATA: 'C:\\Windows\\system32\\config\\systemprofile\\AppData\\Roaming',
          LOCALAPPDATA: 'C:\\Windows\\system32\\config\\systemprofile\\AppData\\Local',
        },
      }),
    );

    it.each([
      'C:\\Users\\bob\\.ssh\\authorized_keys',
      'C:\\Users\\bob\\.gnupg\\x',
      'C:\\Users\\bob\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\evil.bat',
      'C:\\Users\\bob\\AppData\\Roaming\\Microsoft\\Crypto\\RSA\\x',
      'C:\\Users\\bob\\AppData\\Roaming\\Microsoft\\Protect\\x',
      'C:\\Users\\bob\\AppData\\Roaming\\SyncVault\\syncvault.db',
      'C:\\Users\\bob\\AppData\\Roaming\\@syncvault\\app\\x',
      'C:\\Users\\bob\\AppData\\Local\\syncvault-updater\\installer.exe',
      'c:\\users\\BOB\\appdata\\roaming\\syncvault',
    ])('denies %s even when C:\\Users is allowlisted', (p) => {
      expect(() => policy.resolveSafePath(p, { allowedRoots: ['C:\\Users'] })).toThrow(
        PathNotAllowedError,
      );
    });

    it('still allows an ordinary folder in another profile when allowlisted', () => {
      expect(
        policy.resolveSafePath('C:\\Users\\bob\\Documents\\a.txt', {
          allowedRoots: ['C:\\Users'],
        }),
      ).toBe('C:\\Users\\bob\\Documents\\a.txt');
    });
  });

  it('derives the profiles root from %PUBLIC%', () => {
    const policy = createPathPolicy(winHost({ env: { PUBLIC: 'E:\\Profiles\\Public' } }));
    expect(() => policy.resolveSafePath('E:\\Profiles\\bob\\.ssh\\x')).toThrow(PathNotAllowedError);
  });
});

describe('createPathPolicy — POSIX case sensitivity and data dirs (CORE-27)', () => {
  it('does NOT fold case on Linux — /home/a/docs is a different folder from /home/a/Docs', () => {
    const policy = createPathPolicy(
      posixHost({ existing: ['/home/alice/Docs', '/home/alice/docs'] }),
    );
    expect(
      policy.resolveSafePath('/home/alice/Docs/a', { allowedRoots: ['/home/alice/Docs'] }),
    ).toBe('/home/alice/Docs/a');
    expect(() =>
      policy.resolveSafePath('/home/alice/docs/a', { allowedRoots: ['/home/alice/Docs'] }),
    ).toThrow(PathNotAllowedError);
  });

  it.each([
    [
      'XDG state dir',
      { XDG_STATE_HOME: '/home/alice/.st' },
      '/home/alice/.st/syncvault/syncvault.db',
    ],
    ['default state dir', {}, '/home/alice/.local/state/syncvault/syncvault.db'],
    ['data dir override', { SYNCVAULT_DATA_DIR: '/srv/sv' }, '/srv/sv/syncvault.db'],
  ])('denies the service %s', (_label, env, p) => {
    const policy = createPathPolicy(posixHost({ env }));
    expect(() => policy.resolveSafePath(p, { allowedRoots: ['/'] })).toThrow(PathNotAllowedError);
  });
});

// A user backed up to `M:\vaultBackup` with `M:` mapped (`net use`) to
// `\\192.168.178.44\backup`. `realpathSync.native` answers a mapped drive in
// its UNC form, so the policy's own canonical result was UNC — and the second
// validation every destination gets (`mkdirAndReverify`) refused it as a UNC
// input: "UNC/device paths are not allowed: \\192.168.178.44\backup\
// vaultBackup". Every backup to a network drive failed, granted or not.
describe('createPathPolicy — mapped network drives', () => {
  const NAS = '\\\\192.168.178.44\\backup';
  const policy = createPathPolicy(
    winHost({
      existing: [
        `${NAS}\\vaultBackup\\old.7z`,
        `${NAS}\\other`,
        '\\\\srv\\share\\sub\\x',
        '\\\\evil\\share\\loot',
        ALICE_DOCS,
      ],
      links: {
        'M:': NAS,
        // `net use N: \\srv\share\sub` — a drive mapped to a share subfolder
        'N:': '\\\\srv\\share\\sub',
        // a junction on a local drive that leads onto a network share
        'C:\\Users\\alice\\Documents\\nas': '\\\\evil\\share',
      },
    }),
  );
  const ROOTS = { allowedRoots: ['M:\\vaultBackup'] };

  it('keeps the drive-letter form as the canonical path', () => {
    expect(policy.resolveSafePath('M:\\vaultBackup', ROOTS)).toBe('M:\\vaultBackup');
  });

  it('accepts its own result again (the re-validation that used to fail)', () => {
    const canonical = policy.resolveSafePath('M:\\vaultBackup', ROOTS);
    expect(policy.resolveSafePath(canonical, ROOTS)).toBe(canonical);
  });

  it('passes mkdirAndReverify, the exact step that failed in the field', async () => {
    await expect(
      mkdirAndReverify('M:\\vaultBackup', {
        resolve: (p) => policy.resolveSafePath(p, ROOTS),
        mkdir: async () => {},
      }),
    ).resolves.toBe('M:\\vaultBackup');
  });

  it('re-appends a not-yet-existing tail to the drive form', () => {
    expect(policy.resolveSafePath('M:\\vaultBackup\\2026\\new', ROOTS)).toBe(
      'M:\\vaultBackup\\2026\\new',
    );
  });

  it('takes the drive letter upper-case and the folder case from the share', () => {
    expect(policy.resolveSafePath('m:\\VAULTBACKUP', ROOTS)).toBe('M:\\vaultBackup');
  });

  it('works for a drive mapped to a share subfolder', () => {
    expect(policy.resolveSafePath('N:\\x', { allowedRoots: ['N:\\'] })).toBe('N:\\x');
  });

  it('resolves a write path inside the destination root to the drive form', () => {
    expect(
      policy.resolveSafeWritePath('M:\\vaultBackup\\a.7z', { ...ROOTS, root: 'M:\\vaultBackup' }),
    ).toBe('M:\\vaultBackup\\a.7z');
  });

  it('answers containment on the mapped drive', () => {
    expect(policy.isPathWithinRoot('M:\\vaultBackup\\old.7z', 'M:\\vaultBackup')).toBe(true);
    expect(policy.isPathWithinRoot('M:\\other', 'M:\\vaultBackup')).toBe(false);
  });

  // Containment is a question about WHERE the files are, and two drive
  // letters can name one share. Compared in the drive form, a mirror from
  // N:\docs into M:\data (both on \\srv\share) passed the overlap guard
  // (ENG-1) and deleted its own source as destination orphans.
  it('sees two drive letters on one share as nested (overlap guard)', () => {
    const shared = createPathPolicy(
      winHost({
        existing: ['\\\\srv\\share\\data\\docs\\a.txt', '\\\\srv\\share\\other'],
        links: { 'M:': '\\\\srv\\share', 'N:': '\\\\srv\\share\\data' },
      }),
    );
    expect(shared.isPathWithinRoot('N:\\docs', 'M:\\data')).toBe(true);
    expect(shared.isPathWithinRoot('M:\\data\\docs', 'N:\\')).toBe(true);
    expect(shared.isPathWithinRoot('N:\\docs', 'M:\\other')).toBe(false);
  });

  it('still enforces the allowlist on the mapped drive', () => {
    expect(() => policy.resolveSafePath('M:\\other', ROOTS)).toThrow(PathNotAllowedError);
  });

  it('refuses a local folder whose link leads onto a network share', () => {
    expect(() =>
      policy.resolveSafePath('C:\\Users\\alice\\Documents\\nas\\loot', {
        allowedRoots: [ALICE_DOCS],
      }),
    ).toThrow(PathTraversalError);
  });

  // WP10: a UNC path is structurally fine now, but only a registered share
  // (its root in the allowlist) admits it — granting M:\ grants nothing on
  // the UNC spelling of the same share.
  it('refuses the UNC spelling of a share the allowlist does not name', () => {
    expect(() => policy.resolveSafePath(`${NAS}\\vaultBackup`, ROOTS)).toThrow(PathNotAllowedError);
  });
});

// WP10: a registered network share. Structurally a plain `\\server\share`
// path is fine; at run time it is admitted only below an allowlisted UNC root
// (registering a share puts its root there). Nothing about a share the
// allowlist does not name ever reaches the filesystem — a realpath of
// `\\attacker\x` makes the machine account authenticate there (SEC-7).
describe('createPathPolicy — registered network shares (WP10)', () => {
  const SHARE = '\\\\nas\\backup';
  function spiedHost(): { host: PathPolicyHost; asked: string[] } {
    const base = winHost({
      existing: [`${SHARE}\\praxis\\a.txt`, '\\\\nas\\other\\x', ALICE_DOCS],
      links: {
        'M:': SHARE,
        'C:\\Users\\alice\\Documents\\nas': SHARE,
      },
    });
    const asked: string[] = [];
    return {
      asked,
      host: {
        ...base,
        realpath: (p): string => {
          asked.push(p);
          return base.realpath(p);
        },
        isSymbolicLink: (p): boolean => {
          asked.push(p);
          return base.isSymbolicLink(p);
        },
        // These tests run with the share connected (credentials first, 10c).
        uncShareConnected: () => connected,
      },
    };
  }
  let connected = true;
  afterEach(() => {
    connected = true;
  });
  const ROOTS = { allowedRoots: [SHARE] };

  // WP10 10c: a share is touched only after a credentialed `New-SmbMapping`
  // for it succeeded in this process. A realpath before that authenticates
  // the COMPUTER account at the server (NTLM coercion on a DC).
  describe('share not connected in this process', () => {
    it('refuses to resolve a path below an allowlisted share, without any filesystem call', () => {
      connected = false;
      const { host, asked } = spiedHost();
      const policy = createPathPolicy(host);
      expect(() => policy.resolveSafePath(`${SHARE}\\praxis\\a.txt`, ROOTS)).toThrow(
        /not connected/,
      );
      expect(() => policy.resolveSafeWritePath(`${SHARE}\\praxis\\new.txt`, ROOTS)).toThrow(
        PathNotAllowedError,
      );
      expect(() => policy.resolveSafeReadPath(`${SHARE}\\praxis\\a.txt`, ROOTS)).toThrow(
        PathNotAllowedError,
      );
      expect(asked.filter((p) => p.startsWith('\\\\'))).toEqual([]);
    });

    it('answers lexically with uncLexical (a caller that never touches the result)', () => {
      connected = false;
      const { host, asked } = spiedHost();
      expect(
        createPathPolicy(host).resolveSafePath('\\\\NAS\\backup\\praxis', {
          ...ROOTS,
          uncLexical: true,
        }),
      ).toBe('\\\\NAS\\backup\\praxis');
      expect(asked.filter((p) => p.startsWith('\\\\'))).toEqual([]);
    });

    it('still refuses an unlisted share with uncLexical', () => {
      connected = false;
      const { host } = spiedHost();
      expect(() =>
        createPathPolicy(host).resolveSafePath('\\\\nas\\other\\x', {
          ...ROOTS,
          uncLexical: true,
        }),
      ).toThrow(PathNotAllowedError);
    });

    it('treats a host without the gate as not connected (fails closed)', () => {
      const { host, asked } = spiedHost();
      const { uncShareConnected: _ignored, ...bare } = host;
      expect(() => createPathPolicy(bare).resolveSafePath(`${SHARE}\\praxis`, ROOTS)).toThrow(
        /not connected/,
      );
      expect(asked.filter((p) => p.startsWith('\\\\'))).toEqual([]);
    });
  });
  const touchedOther = (asked: string[]): boolean =>
    asked.some((p) => p.toLowerCase().startsWith('\\\\nas\\other'));

  // Security finding on 10a: without an allowlist the policy used to hand a
  // UNC path back unchecked, and callers that do I/O on that result (the
  // staging folder probe) contacted any server a client named. UNC is now
  // refused by default; only an explicit opt-in (the structural Zod refines,
  // the allowlist PUT) or an allowlist (where the registered-root gate runs
  // first) admits it.
  it('refuses a plain UNC path by default (no allowlist, no opt-in), without touching the network', () => {
    const { host, asked } = spiedHost();
    const policy = createPathPolicy(host);
    expect(() => policy.resolveSafePath('\\\\nas\\other\\x')).toThrow(PathTraversalError);
    expect(() => policy.resolveSafeWritePath('\\\\nas\\other\\x\\new.txt')).toThrow(
      PathTraversalError,
    );
    expect(() => policy.resolveSafeReadPath('\\\\nas\\other\\x\\a.txt')).toThrow(
      PathTraversalError,
    );
    expect(asked).toEqual([]);
  });

  it('accepts a plain UNC path structurally with allowUnc, without touching the network', () => {
    const { host, asked } = spiedHost();
    expect(createPathPolicy(host).resolveSafePath('\\\\nas\\other\\x', { allowUnc: true })).toBe(
      '\\\\nas\\other\\x',
    );
    expect(asked).toEqual([]);
  });

  it('allowUnc never admits a device path or an admin share', () => {
    const policy = createPathPolicy(spiedHost().host);
    expect(() => policy.resolveSafePath('\\\\?\\C:\\x', { allowUnc: true })).toThrow(
      PathTraversalError,
    );
    expect(() => policy.resolveSafePath('\\\\nas\\C$\\x', { allowUnc: true })).toThrow(
      PathTraversalError,
    );
  });

  it('admits a path below an allowlisted share, in its canonical form', () => {
    const policy = createPathPolicy(spiedHost().host);
    expect(policy.resolveSafePath('\\\\NAS\\Backup\\praxis\\a.txt', ROOTS)).toBe(
      `${SHARE}\\praxis\\a.txt`,
    );
    expect(policy.resolveSafePath(SHARE, ROOTS)).toBe(SHARE);
  });

  it('accepts its own output again (mkdirAndReverify)', async () => {
    const policy = createPathPolicy(spiedHost().host);
    const canonical = policy.resolveSafePath(`${SHARE}\\praxis\\2026`, ROOTS);
    expect(policy.resolveSafePath(canonical, ROOTS)).toBe(canonical);
    await expect(
      mkdirAndReverify(`${SHARE}\\praxis\\2026`, {
        resolve: (p) => policy.resolveSafePath(p, ROOTS),
        mkdir: async () => {},
      }),
    ).resolves.toBe(`${SHARE}\\praxis\\2026`);
  });

  it('refuses a share the allowlist does not name, before any filesystem call for it', () => {
    const { host, asked } = spiedHost();
    expect(() => createPathPolicy(host).resolveSafePath('\\\\nas\\other\\x', ROOTS)).toThrow(
      PathNotAllowedError,
    );
    expect(() =>
      createPathPolicy(host).resolveSafeWritePath('\\\\nas\\other\\x\\new.txt', ROOTS),
    ).toThrow(PathNotAllowedError);
    expect(touchedOther(asked)).toBe(false);
  });

  it('refuses every UNC path under an allowlist of local folders only', () => {
    const { host, asked } = spiedHost();
    expect(() =>
      createPathPolicy(host).resolveSafePath(`${SHARE}\\praxis`, { allowedRoots: [ALICE_DOCS] }),
    ).toThrow(PathNotAllowedError);
    expect(asked.some((p) => p.startsWith('\\\\'))).toBe(false);
  });

  it('still refuses a local folder whose link leads onto the share', () => {
    const policy = createPathPolicy(spiedHost().host);
    expect(() =>
      policy.resolveSafePath('C:\\Users\\alice\\Documents\\nas\\praxis', {
        allowedRoots: [ALICE_DOCS, SHARE],
      }),
    ).toThrow(PathTraversalError);
  });

  it('keeps the mapped-drive form for a path on M:', () => {
    const policy = createPathPolicy(spiedHost().host);
    expect(policy.resolveSafePath('M:\\praxis', { allowedRoots: ['M:\\'] })).toBe('M:\\praxis');
  });

  it('resolves a write path below the share inside the destination root', () => {
    const policy = createPathPolicy(spiedHost().host);
    expect(
      policy.resolveSafeWritePath(`${SHARE}\\praxis\\new.txt`, {
        ...ROOTS,
        root: '\\\\NAS\\backup\\praxis',
      }),
    ).toBe(`${SHARE}\\praxis\\new.txt`);
  });

  // The overlap guard (assertSyncRootsDisjoint) asks isPathWithinRoot: a
  // mirror from \\nas\s\a into \\NAS\S\a\b would delete its own source.
  it('sees nested UNC roots case-insensitively, without touching the network', () => {
    const { host, asked } = spiedHost();
    const policy = createPathPolicy(host);
    expect(policy.isPathWithinRoot('\\\\NAS\\S\\a\\b', '\\\\nas\\s\\a')).toBe(true);
    expect(policy.isPathWithinRoot('\\\\nas\\s\\a', '\\\\NAS\\S\\a\\b')).toBe(false);
    expect(policy.isPathWithinRoot('\\\\nas\\s\\ab', '\\\\nas\\s\\a')).toBe(false);
    expect(asked.some((p) => p.startsWith('\\\\'))).toBe(false);
  });

  it('sees a mapped drive and the UNC spelling of its share as one place', () => {
    const policy = createPathPolicy(spiedHost().host);
    expect(policy.isPathWithinRoot(`${SHARE}\\praxis`, 'M:\\')).toBe(true);
    expect(policy.isPathWithinRoot('M:\\praxis\\a.txt', `${SHARE}\\praxis`)).toBe(true);
  });

  it('refuses UNC paths on POSIX hosts, allowlisted or not (mount the share instead)', () => {
    const policy = createPathPolicy(posixHost({ existing: ['/home/alice'] }));
    expect(() => policy.resolveSafePath(`${SHARE}\\praxis`)).toThrow(PathTraversalError);
    expect(() => policy.resolveSafePath(`${SHARE}\\praxis`, ROOTS)).toThrow(PathTraversalError);
  });
});

describe('resolveSafeWritePath (CORE-16)', () => {
  it('refuses a destination leaf that is a symlink, even when its target is allowed', () => {
    const policy = createPathPolicy(
      posixHost({
        existing: ['/home/alice/Documents/dest', '/home/alice/Documents/other.txt'],
        links: { '/home/alice/Documents/dest/link.txt': '/home/alice/Documents/other.txt' },
      }),
    );
    expect(() =>
      policy.resolveSafeWritePath('/home/alice/Documents/dest/link.txt', {
        allowedRoots: ['/home/alice/Documents'],
      }),
    ).toThrow(PathNotAllowedError);
  });

  it('refuses a path whose canonical parent leaves the given root', () => {
    const policy = createPathPolicy(
      posixHost({
        existing: ['/home/alice/Documents/dest', '/home/alice/Documents/elsewhere'],
        links: { '/home/alice/Documents/dest/sub': '/home/alice/Documents/elsewhere' },
      }),
    );
    expect(() =>
      policy.resolveSafeWritePath('/home/alice/Documents/dest/sub/a.txt', {
        allowedRoots: ['/home/alice/Documents'],
        root: '/home/alice/Documents/dest',
      }),
    ).toThrow(PathNotAllowedError);
  });

  it('returns canonical parent + leaf for an ordinary, not-yet-existing file', () => {
    const policy = createPathPolicy(posixHost({ existing: ['/home/alice/Documents/dest'] }));
    expect(
      policy.resolveSafeWritePath('/home/alice/Documents/dest/new/a.txt', {
        allowedRoots: ['/home/alice/Documents'],
        root: '/home/alice/Documents/dest',
      }),
    ).toBe('/home/alice/Documents/dest/new/a.txt');
  });

  it('still applies the denylist to the leaf name', () => {
    const policy = createPathPolicy(posixHost({ existing: ['/home/alice'] }));
    expect(() =>
      policy.resolveSafeWritePath('/home/alice/.ssh', { allowedRoots: ['/home/alice'] }),
    ).toThrow(PathNotAllowedError);
  });

  describe('against the real filesystem', () => {
    let tmp: string | undefined;
    afterEach(() => {
      if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
      tmp = undefined;
    });

    it('refuses to write through a real symlink planted in the destination', () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-write-'));
      tmp = base;
      const dest = path.join(base, 'dest');
      const outside = path.join(base, 'outside.txt');
      fs.mkdirSync(dest);
      fs.writeFileSync(outside, 'precious');
      try {
        fs.symlinkSync(outside, path.join(dest, 'a.txt'));
      } catch {
        return; // no symlink privilege (Windows without developer mode)
      }
      expect(() =>
        resolveSafeWritePath(path.join(dest, 'a.txt'), { allowedRoots: [base], root: dest }),
      ).toThrow(PathNotAllowedError);
      expect(fs.readFileSync(outside, 'utf8')).toBe('precious');
    });
  });
});

// Review 2026-11-12 #28: the executor validated every write target four times
// per file, and each validation re-canonicalised every allowed root and the
// write root (plus the leaf) — about ten blocking realpaths per call, over
// SMB for a NAS destination. A run policy remembers the roots for one run;
// the parent is still resolved fresh every time.
describe('createRunPathPolicy — one run, roots resolved once (#28)', () => {
  const NAS = '\\\\nas\\backup';
  const LOCAL_ROOTS = ['Documents', 'Desktop', 'Pictures', 'Music', 'Videos', 'Downloads'].map(
    (d) => `C:\\Users\\alice\\${d}`,
  );
  const ROOTS = [...LOCAL_ROOTS, 'M:\\'];

  function counting(links: Record<string, string>): {
    host: PathPolicyHost;
    calls: string[];
    setLinks: (l: Record<string, string>) => void;
  } {
    const make = (l: Record<string, string>): PathPolicyHost =>
      winHost({
        existing: [
          `${NAS}\\dst\\sub`,
          '\\\\other\\share\\dst\\sub',
          'C:\\Windows\\x',
          ...LOCAL_ROOTS,
        ],
        links: l,
      });
    let inner = make(links);
    const calls: string[] = [];
    return {
      calls,
      setLinks: (l): void => {
        inner = make(l);
      },
      host: {
        ...inner,
        realpath: (p): string => {
          calls.push(p);
          return inner.realpath(p);
        },
        isSymbolicLink: (p): boolean => inner.isSymbolicLink(p),
      },
    };
  }

  const target = (i: number): string => `M:\\dst\\sub\\f${i}.txt`;

  it('gives the same answers as the plain policy with far fewer realpaths', () => {
    const plain = counting({ 'M:': NAS });
    const run = counting({ 'M:': NAS });
    const plainPolicy = createPathPolicy(plain.host);
    const runPolicy = createRunPathPolicy(run.host);
    for (let i = 0; i < 100; i++) {
      const opts = { allowedRoots: ROOTS, root: 'M:\\dst' };
      expect(runPolicy.resolveSafeWritePath(target(i), opts)).toBe(
        plainPolicy.resolveSafeWritePath(target(i), opts),
      );
    }
    // Parent resolution per call stays; the roots are resolved once.
    expect(run.calls.length).toBeLessThanOrEqual(2 * 100 + 2 * ROOTS.length + 4);
    expect(run.calls.filter((c) => c === 'M:\\').length).toBeLessThanOrEqual(3);
    for (const r of LOCAL_ROOTS) expect(run.calls.filter((c) => c === r).length).toBe(1);
  });

  it('never resolves the leaf itself', () => {
    const run = counting({ 'M:': NAS });
    createRunPathPolicy(run.host).resolveSafeWritePath(target(7), { root: 'M:\\dst' });
    expect(run.calls).not.toContain(target(7));
  });

  it('fails closed when a folder is re-pointed mid-run', () => {
    const run = counting({ 'M:': NAS });
    const policy = createRunPathPolicy(run.host);
    policy.resolveSafeWritePath(target(1), { allowedRoots: ROOTS, root: 'M:\\dst' });
    // (more specific link first: the fake host follows the first match)
    run.setLinks({ 'M:\\dst\\sub': 'C:\\Windows\\x', 'M:': NAS });
    expect(() =>
      policy.resolveSafeWritePath(target(2), { allowedRoots: ROOTS, root: 'M:\\dst' }),
    ).toThrow(PathNotAllowedError);
  });

  it('fails closed when the drive is re-mapped mid-run', () => {
    const run = counting({ 'M:': NAS });
    const policy = createRunPathPolicy(run.host);
    policy.resolveSafeWritePath(target(1), { allowedRoots: ROOTS, root: 'M:\\dst' });
    run.setLinks({ 'M:': '\\\\other\\share' });
    expect(() =>
      policy.resolveSafeWritePath(target(2), { allowedRoots: ROOTS, root: 'M:\\dst' }),
    ).toThrow();
  });

  // A drive lookup that fails once (a NAS still waking up) must not turn
  // every later file of the run into "resolves to a network share".
  it('asks a drive again after a failed lookup instead of remembering the failure', () => {
    const run = counting({ 'M:': NAS });
    let failDrive = true;
    const host: PathPolicyHost = {
      ...run.host,
      realpath: (p): string => {
        if (failDrive && /^M:\\?$/i.test(p)) {
          failDrive = false;
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        }
        return run.host.realpath(p);
      },
    };
    const policy = createRunPathPolicy(host);
    const opts = { allowedRoots: ROOTS, root: 'M:\\dst' };
    try {
      policy.resolveSafeWritePath(target(1), opts);
    } catch {
      // The hiccup itself may fail this one file.
    }
    expect(policy.resolveSafeWritePath(target(2), opts)).toBe(target(2));
  });

  it('still refuses a link at the leaf and a parent link onto a share', () => {
    const run = counting({ 'M:\\dst\\sub\\f1.txt': 'C:\\Windows\\x', 'M:': NAS });
    const policy = createRunPathPolicy(run.host);
    expect(() => policy.resolveSafeWritePath(target(1), { root: 'M:\\dst' })).toThrow(
      /symbolic link/,
    );
    const share = counting({ 'C:\\Users\\alice\\Documents\\nas': '\\\\other\\share' });
    expect(() =>
      createRunPathPolicy(share.host).resolveSafeWritePath(
        'C:\\Users\\alice\\Documents\\nas\\dst\\f.txt',
        { allowedRoots: ROOTS },
      ),
    ).toThrow(/network share/);
  });
});

// WP10 10d: `realpathSync.native` opens the path and FOLLOWS every link on
// it. A local symlink whose target is `\\server\share` (Windows evaluates
// local-to-remote links by default) made the policy open an SMB session as
// the PROCESS identity — in service mode the computer account (NTLM
// coercion, the reason share credentials are mandatory) — before
// `refuseUncResult` refused the answer. The policy now walks the path one
// component at a time (lstat + readlink, never following) and refuses a hop
// onto a network target without any lookup through it.
describe('createPathPolicy — a local link onto a share is refused before any lookup (WP10 10d)', () => {
  const ROOTS = { allowedRoots: [ALICE_DOCS, 'D:\\Data'] };

  /** The followed form of `p` (every link prefix applied, chains included). */
  function followAll(links: ReadonlyMap<string, string>, p: string): string {
    let cur = p;
    for (let i = 0; i < 20; i++) {
      const lower = cur.toLowerCase();
      let next: string | undefined;
      for (const [from, to] of links) {
        if (lower === from) next = to;
        else if (lower.startsWith(from + '\\')) next = to + cur.slice(from.length);
        if (next !== undefined) break;
      }
      if (next === undefined) return cur;
      cur = path.win32.isAbsolute(next.replace(/^\\\\\?\\UNC\\/i, '\\\\'))
        ? next
        : path.win32.resolve(path.win32.dirname(cur), next);
    }
    return cur;
  }

  function linkHost(links: Record<string, string>): { host: PathPolicyHost; contacted: string[] } {
    const map = new Map(Object.entries(links).map(([k, v]) => [k.toLowerCase(), v] as const));
    const base = winHost({ existing: [`${ALICE_DOCS}\\plain\\a.txt`, 'D:\\Data\\x\\f.txt'] });
    const contacted: string[] = [];
    const host: PathPolicyHost = {
      ...base,
      // What Windows would open: every link on the path followed. A network
      // target there is an SMB session as the process identity.
      realpath: (p) => {
        const followed = followAll(map, p);
        if (/^(\\\\|\/\/)/.test(followed.replace(/^\\\\\?\\UNC\\/i, '\\\\'))) {
          contacted.push(p);
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        }
        return base.realpath(followed);
      },
      isSymbolicLink: (p) => map.has(p.toLowerCase()),
      linkTarget: (p) => {
        const target = map.get(p.toLowerCase());
        if (target !== undefined) return { kind: 'link', target };
        try {
          base.realpath(p);
          return { kind: 'plain' };
        } catch {
          return { kind: 'missing' };
        }
      },
    };
    return { host, contacted };
  }

  it('refuses a symlink onto \\\\server\\share without opening it', () => {
    const { host, contacted } = linkHost({ [`${ALICE_DOCS}\\nas`]: '\\\\evil\\x' });
    expect(() =>
      createPathPolicy(host).resolveSafePath(`${ALICE_DOCS}\\nas\\praxis`, ROOTS),
    ).toThrow(PathTraversalError);
    expect(contacted).toEqual([]);
  });

  it('refuses the \\\\?\\UNC\\ spelling of the target too', () => {
    const { host, contacted } = linkHost({ [`${ALICE_DOCS}\\nas`]: '\\\\?\\UNC\\evil\\x' });
    expect(() => createPathPolicy(host).resolveSafePath(`${ALICE_DOCS}\\nas`, ROOTS)).toThrow(
      PathTraversalError,
    );
    expect(contacted).toEqual([]);
  });

  it('follows a chain of local links (absolute and relative) to the network hop', () => {
    const { host, contacted } = linkHost({
      [`${ALICE_DOCS}\\a`]: `${ALICE_DOCS}\\b`,
      [`${ALICE_DOCS}\\r`]: 'a',
      [`${ALICE_DOCS}\\b`]: '\\\\evil\\x',
    });
    const policy = createPathPolicy(host);
    expect(() => policy.resolveSafePath(`${ALICE_DOCS}\\a\\sub`, ROOTS)).toThrow(
      PathTraversalError,
    );
    expect(() => policy.resolveSafePath(`${ALICE_DOCS}\\r\\sub`, ROOTS)).toThrow(
      PathTraversalError,
    );
    expect(contacted).toEqual([]);
  });

  it('never opens it for a write path, a run policy or a containment check', () => {
    const { host, contacted } = linkHost({ [`${ALICE_DOCS}\\nas`]: '\\\\evil\\x' });
    expect(() =>
      createPathPolicy(host).resolveSafeWritePath(`${ALICE_DOCS}\\nas\\new.txt`, {
        ...ROOTS,
        root: ALICE_DOCS,
      }),
    ).toThrow(PathTraversalError);
    expect(() => createRunPathPolicy(host).resolveSafePath(`${ALICE_DOCS}\\nas\\x`, ROOTS)).toThrow(
      PathTraversalError,
    );
    expect(createPathPolicy(host).isPathWithinRoot(`${ALICE_DOCS}\\nas\\x`, ALICE_DOCS)).toBe(
      false,
    );
    expect(contacted).toEqual([]);
  });

  // Review P1: callers that touch a job folder BEFORE the policy (the
  // start-up temp sweep's async existence check follows links) ask the same
  // walk first, so a local link onto a share is never opened.
  it('linkLeadsOntoShare answers from the walk alone, without any realpath', () => {
    const { host, contacted } = linkHost({
      [`${ALICE_DOCS}\\nas`]: '\\\\evil\\x',
      [`${ALICE_DOCS}\\r`]: 'nas',
      [`${ALICE_DOCS}\\nt`]: '\\??\\GLOBALROOT\\Device\\Mup\\evil\\x',
      [`${ALICE_DOCS}\\j`]: 'D:\\Data',
    });
    const realpath = host.realpath;
    const realpaths: string[] = [];
    const counting: PathPolicyHost = {
      ...host,
      realpath: (p) => {
        realpaths.push(p);
        return realpath(p);
      },
    };
    expect(linkLeadsOntoShare(`${ALICE_DOCS}\\nas\\praxis`, counting)).toBe(true);
    expect(linkLeadsOntoShare(`${ALICE_DOCS}\\r\\sub`, counting)).toBe(true);
    expect(linkLeadsOntoShare(`${ALICE_DOCS}\\nt`, counting)).toBe(true);
    expect(linkLeadsOntoShare(`${ALICE_DOCS}\\j\\x`, counting)).toBe(false);
    expect(linkLeadsOntoShare(`${ALICE_DOCS}\\plain`, counting)).toBe(false);
    expect(linkLeadsOntoShare(`${ALICE_DOCS}\\missing\\deeper`, counting)).toBe(false);
    expect(contacted).toEqual([]);
    expect(realpaths.filter((p) => !/^[A-Za-z]:\\$/.test(p))).toEqual([]);
  });

  it('linkLeadsOntoShare is false on POSIX (no walk there)', () => {
    const { host } = linkHost({});
    expect(linkLeadsOntoShare('/home/a/x', { ...host, platform: 'linux' })).toBe(false);
  });

  it('still resolves a junction to a local folder', () => {
    const { host, contacted } = linkHost({ [`${ALICE_DOCS}\\j`]: 'D:\\Data' });
    expect(createPathPolicy(host).resolveSafePath(`${ALICE_DOCS}\\j\\x`, ROOTS)).toBe(
      'D:\\Data\\x',
    );
    expect(contacted).toEqual([]);
  });

  // Review A1 (2026-12): NT-namespace spellings of a share were walked as
  // if they were local folders below the current drive, the walk found the
  // first component missing and handed the path to realpath — which follows
  // the link through \Device\Mup onto the server. Fail closed: a target that
  // is neither relative nor a plain `X:\` path is a network hop.
  describe('NT-namespace and unreadable targets fail closed (review A1)', () => {
    /** Every realpath through the link counts as contact: nothing may reach it. */
    function strictHost(links: Record<string, string | null>): {
      host: PathPolicyHost;
      realpaths: string[];
    } {
      const map = new Map(Object.entries(links).map(([k, v]) => [k.toLowerCase(), v] as const));
      const followable: Record<string, string> = {};
      for (const [k, v] of Object.entries(links)) {
        if (v !== null)
          followable[k] = path.win32.isAbsolute(v)
            ? v.replace(/^\\\?\?\\/, '')
            : path.win32.resolve(path.win32.dirname(k), v);
      }
      const base = winHost({
        existing: [`${ALICE_DOCS}\\plain\\a.txt`, 'D:\\Data\\x\\f.txt'],
        links: followable,
      });
      const realpaths: string[] = [];
      const host: PathPolicyHost = {
        ...base,
        realpath: (p) => {
          realpaths.push(p);
          return base.realpath(p);
        },
        isSymbolicLink: (p) => map.has(p.toLowerCase()),
        linkTarget: (p) => {
          const lower = p.toLowerCase();
          if (map.has(lower)) return { kind: 'link', target: map.get(lower) ?? null };
          try {
            base.realpath(p);
            return { kind: 'plain' };
          } catch {
            return { kind: 'missing' };
          }
        },
      };
      return { host, realpaths };
    }
    const LINK = `${ALICE_DOCS}\\nas`;
    const throughLink = (calls: string[]): string[] =>
      calls.filter((c) => c.toLowerCase().startsWith(LINK.toLowerCase()));

    for (const target of [
      '\\??\\GLOBALROOT\\Device\\Mup\\evil\\x',
      '\\\\?\\GLOBALROOT\\Device\\Mup\\evil\\x',
      '\\Device\\Mup\\evil\\x',
      '\\GLOBAL??\\UNC\\evil\\x',
      '\\??\\UNC\\evil\\x',
      '\\DosDevices\\UNC\\evil\\x',
      'C:relative\\x',
      '\\rooted-without-drive',
    ]) {
      it(`refuses a link onto ${target} without a realpath through it`, () => {
        const { host, realpaths } = strictHost({ [LINK]: target });
        const policy = createPathPolicy(host);
        expect(() => policy.resolveSafePath(`${LINK}\\praxis`, ROOTS)).toThrow(PathTraversalError);
        expect(() =>
          policy.resolveSafeWritePath(`${LINK}\\new.txt`, { ...ROOTS, root: ALICE_DOCS }),
        ).toThrow(PathTraversalError);
        expect(policy.isPathWithinRoot(`${LINK}\\x`, ALICE_DOCS)).toBe(false);
        expect(throughLink(realpaths)).toEqual([]);
      });
    }

    it('refuses a link whose target cannot be read', () => {
      const { host, realpaths } = strictHost({ [LINK]: null });
      expect(() => createPathPolicy(host).resolveSafePath(`${LINK}\\x`, ROOTS)).toThrow(
        PathTraversalError,
      );
      expect(throughLink(realpaths)).toEqual([]);
    });

    it('still follows relative targets and the \\??\\X:\\ form of a drive path', () => {
      const { host } = strictHost({
        [`${ALICE_DOCS}\\rel`]: 'plain',
        [`${ALICE_DOCS}\\nt`]: '\\??\\D:\\Data',
      });
      const policy = createPathPolicy(host);
      expect(policy.resolveSafePath(`${ALICE_DOCS}\\rel\\a.txt`, ROOTS)).toBe(
        `${ALICE_DOCS}\\plain\\a.txt`,
      );
      expect(policy.resolveSafePath(`${ALICE_DOCS}\\nt\\x`, ROOTS)).toBe('D:\\Data\\x');
    });
  });

  // Review A6: a run policy remembered folders it had once seen plain and
  // skipped their lstat for the rest of the run — a folder swapped for a
  // link onto a share mid-run was then handed straight to realpath.
  it('re-checks every component on every call of a run policy (review A6)', () => {
    const links: Record<string, string> = {};
    const base = winHost({ existing: [`${ALICE_DOCS}\\dir\\a.txt`] });
    const realpaths: string[] = [];
    const host: PathPolicyHost = {
      ...base,
      realpath: (p) => {
        realpaths.push(p);
        return base.realpath(p);
      },
      linkTarget: (p) => {
        const target = links[p.toLowerCase()];
        if (target !== undefined) return { kind: 'link', target };
        try {
          base.realpath(p);
          return { kind: 'plain' };
        } catch {
          return { kind: 'missing' };
        }
      },
    };
    const policy = createRunPathPolicy(host);
    const file = `${ALICE_DOCS}\\dir\\a.txt`;
    expect(policy.resolveSafePath(file, ROOTS)).toBe(file);
    links[`${ALICE_DOCS}\\dir`.toLowerCase()] = '\\\\evil\\x';
    realpaths.length = 0;
    expect(() => policy.resolveSafePath(file, ROOTS)).toThrow(PathTraversalError);
    expect(realpaths.filter((c) => c.toLowerCase().includes('\\dir'))).toEqual([]);
  });
});

// The real host on Windows: readlink gives the UNC target of a directory
// symlink back in the `\\server\share` form the walk above relies on.
describe('nodePathPolicyHost().linkTarget on Windows (WP10 10d)', () => {
  const itWin = process.platform === 'win32' ? it : it.skip;
  itWin('reports a directory symlink onto a share without following it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-linkhop-'));
    const link = path.join(dir, 'nas');
    try {
      try {
        fs.symlinkSync('\\\\sv-unc-test-nowhere\\share', link, 'dir');
      } catch {
        return; // no symlink privilege (no Developer Mode): nothing to check
      }
      const started = Date.now();
      expect(nodePathPolicyHost().linkTarget?.(link)).toEqual({
        kind: 'link',
        target: '\\\\sv-unc-test-nowhere\\share',
      });
      expect(() => resolveSafeWritePath(path.join(link, 'x.txt'), { allowedRoots: [dir] })).toThrow(
        PathTraversalError,
      );
      // No SMB lookup of a server that does not exist (that takes seconds).
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
