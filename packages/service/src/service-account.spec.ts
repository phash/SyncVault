// ---------------------------------------------------------------------------
// SyncVault — virtual service account plan (SEC-6)
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import {
  classifyFolders,
  classifyServiceAccount,
  collectConfiguredFolders,
  ensureWinswLogDir,
  planAccountSwitch,
  planDemandStart,
  planReconfigure,
  pointWinswLogs,
  vetFolderForGrant,
  uncShareKey,
  vetDataDirAncestors,
  findDataDirAncestorRefusal,
  winswLogDir,
  withWinswLogpath,
  assessSubfolders,
  treeMarkerTrusted,
} from './service-account.js';
import { folderRights } from './folder-rights.js';
import {
  parseSubfolderReport,
  protectedSubfolderScript,
  SecurityUnreadableError,
  serviceSid,
  type AclReport,
} from './windows-acl.js';

const TOOLS = {
  sc: 'C:\\Windows\\System32\\sc.exe',
  icacls: 'C:\\Windows\\System32\\icacls.exe',
  powershell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
};

describe('planReconfigure', () => {
  const sid = serviceSid();
  const plan = planReconfigure({
    ...TOOLS,
    dataDir: 'C:\\ProgramData\\SyncVault',
    folders: ['C:\\Users\\m\\Documents', 'D:\\Backups', 'c:\\users\\M\\documents'],
    dataDirHasChildren: true,
  });

  // The switch is planned SEPARATELY and runs last, so a refusal (folders
  // not ready) leaves the service exactly as it was.
  // Review 2026-11-12 #64: a tree the service already hardened (trusted
  // marker) is not walked again on every "Jetzt härten" — minutes on a large
  // undo trash, and past the 10-minute timeout on a slow disk.
  it('skips the two /T walks over a tree that is already hardened', () => {
    const skipped = planReconfigure({
      ...TOOLS,
      dataDir: 'C:\\ProgramData\\SyncVault',
      folders: [],
      dataDirHasChildren: true,
      treeHardened: true,
    });
    expect(skipped.map((c) => c.label)).toEqual(['lock down C:\\ProgramData\\SyncVault']);
    expect(skipped.some((c) => c.args.includes('/T'))).toBe(false);
    expect(plan.filter((c) => c.args.includes('/T'))).toHaveLength(2);
  });

  it('never switches the account as part of preparing', () => {
    expect(plan.some((c) => c.args.includes('obj='))).toBe(false);
  });

  it('switches to the virtual account, and back to LocalSystem as the rollback', () => {
    expect(planAccountSwitch(TOOLS.sc, true)).toMatchObject({
      file: TOOLS.sc,
      args: ['config', 'syncvault.exe', 'obj=', 'NT SERVICE\\syncvault.exe', 'password=', ''],
    });
    expect(planAccountSwitch(TOOLS.sc, false).args).toEqual([
      'config',
      'syncvault.exe',
      'obj=',
      'LocalSystem',
    ]);
  });

  it('locks the data dir to SYSTEM, Administrators and the service SID — no Users', () => {
    const lock = plan[0]!;
    expect(lock.file).toBe(TOOLS.powershell);
    const script = lock.args.at(-1) ?? '';
    expect(script).toContain(`foreach ($sid in 'S-1-5-18', 'S-1-5-32-544') {`);
    // F9: the service SID gets Modify — never WRITE_DAC / WRITE_OWNER. Re-running
    // reconfigure is also what repairs an install that still grants it FullControl.
    expect(script).toMatch(new RegExp(`foreach \\(\\$sid in '${sid}'\\) \\{[^}]*'Modify'`));
    expect(script).not.toContain('S-1-5-32-545');
  });

  it('re-owns and resets the existing tree without following links', () => {
    const walks = plan.filter((c) => c.args.includes('/T'));
    expect(walks).toHaveLength(2);
    for (const w of walks) expect(w.args).toContain('/L');
  });

  // Security review: Modify on winsw's folder would let the account replace
  // the wrapper an administrator executes on the next `service install`.
  it('never grants the account anything under Program Files', () => {
    expect(plan.some((c) => c.args.some((a) => a.includes('Program Files')))).toBe(false);
  });

  it('grants every configured folder once, case-insensitively', () => {
    const grants = plan.filter((c) => c.args[1] === '/grant' && !c.args[0]?.includes('daemon'));
    expect(grants.map((g) => g.args[0])).toEqual(['C:\\Users\\m\\Documents', 'D:\\Backups']);
    for (const g of grants) expect(g.args[2]).toBe(`*${sid}:(OI)(CI)M`);
  });

  it('skips the tree walk for an empty data dir, whose glob matches nothing', () => {
    const empty = planReconfigure({
      ...TOOLS,
      dataDir: 'C:\\ProgramData\\SyncVault',
      folders: [],
      dataDirHasChildren: false,
    });
    expect(empty.some((c) => c.args.includes('/T'))).toBe(false);
  });
});

describe('collectConfiguredFolders', () => {
  it('finds job, workflow and allowlist folders, and nothing else', () => {
    const folders = collectConfiguredFolders({
      jobs: [
        JSON.stringify({ path: 'C:\\Users\\m\\Documents', type: 'local' }),
        JSON.stringify({ path: 'D:\\Backup', host: 'ftp.example' }),
      ],
      workflows: [
        JSON.stringify([
          { type: 'source', config: { path: 'C:\\Data' } },
          { type: 'backup', config: { destDir: 'E:\\Sicherung', name: 'C:\\not-a-path-key' } },
          { type: 'copy', config: { destPath: '\\\\nas\\share' } },
        ]),
        'not json',
      ],
      allowedRoots: JSON.stringify(['C:\\Users\\m\\Pictures', 'relative\\x']),
    });
    expect(folders).toEqual([
      'C:\\Users\\m\\Documents',
      'D:\\Backup',
      'C:\\Data',
      'E:\\Sicherung',
      '\\\\nas\\share',
      'C:\\Users\\m\\Pictures',
    ]);
  });
});

// Round 3, T2: a switched-off entry (e.g. an unconfirmed one from a foreign
// database) gets no grant and blocks no readiness.
describe('collectConfiguredFolders — switched-off entries (T2)', () => {
  it('skips a job or workflow stored with enabled: false', () => {
    const folders = collectConfiguredFolders({
      jobs: [
        JSON.stringify({
          enabled: false,
          source: { path: 'C:\\Off' },
          destination: { path: 'D:\\Off' },
        }),
        JSON.stringify({
          enabled: true,
          source: { path: 'C:\\On' },
          destination: { path: 'D:\\On' },
        }),
      ],
      workflows: [
        JSON.stringify({
          enabled: false,
          steps: [{ type: 'source', config: { path: 'E:\\Off' } }],
        }),
        JSON.stringify({ steps: [{ type: 'source', config: { path: 'E:\\On' } }] }),
      ],
      allowedRoots: null,
    });
    expect(folders).toEqual(['C:\\On', 'D:\\On', 'E:\\On']);
  });
});

// Security review of the virtual-account commit: every grant runs as an
// administrator; a junction anywhere in the path would grant the account the
// junction's TARGET.
// Review 2026-11-12 #62 (owner decision R3 #62): the data dir's preparation
// runs Set-Acl and icacls /T as an administrator / SYSTEM. An ancestor a
// standard user can rename lets them swap in a junction to C:\Program Files
// between the checks and the writes.
describe('vetDataDirAncestors (#62)', () => {
  const dir = { isSymbolicLink: () => false, isDirectory: () => true };
  const MODIFY = 0x301bf;
  function chain(security: (p: string) => AclReport | null) {
    return {
      policyAllows: () => true,
      lstat: () => dir,
      realpath: (p: string) => p,
      securityOf: security,
    };
  }

  it('refuses a parent where Authenticated Users may modify (a data volume)', () => {
    const deps = chain((p) => ({
      owner: 'S-1-5-32-544',
      protected: false,
      aces:
        p === 'D:\\Daten' || p === 'D:\\'
          ? [{ sid: 'S-1-5-11', type: 'Allow', rights: MODIFY }]
          : [],
    }));
    expect(vetDataDirAncestors('D:\\Daten\\SyncVault', deps)).toBe('user-owned');
  });

  it('refuses a parent a standard user owns', () => {
    const deps = chain((p) => ({
      owner: p === 'D:\\Daten' ? 'S-1-5-21-1-2-3-1001' : 'S-1-5-32-544',
      protected: false,
      aces: [],
    }));
    expect(vetDataDirAncestors('D:\\Daten\\SyncVault', deps)).toBe('user-owned');
  });

  it('accepts the default ProgramData chain (Users may only create, CREATOR OWNER inherit-only)', () => {
    const deps = chain((p) => ({
      owner:
        p === 'C:\\'
          ? 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
          : 'S-1-5-18',
      protected: false,
      aces: [
        { sid: 'S-1-5-32-545', type: 'Allow', rights: 0x1200a9 },
        { sid: 'S-1-5-32-545', type: 'Allow', rights: 0x6 },
        { sid: 'S-1-3-0', type: 'Allow', rights: 0x1f01ff, inheritOnly: true },
        { sid: 'S-1-5-11', type: 'Allow', rights: MODIFY, inheritOnly: true },
      ],
    }));
    expect(vetDataDirAncestors('C:\\ProgramData\\SyncVault', deps)).toBeNull();
  });

  it('does not judge the data dir itself (it is about to be hardened)', () => {
    const deps = chain((p) => ({
      owner: 'S-1-5-32-544',
      protected: false,
      aces: p.endsWith('SyncVault') ? [{ sid: 'S-1-5-32-545', type: 'Allow', rights: MODIFY }] : [],
    }));
    expect(vetDataDirAncestors('C:\\ProgramData\\SyncVault', deps)).toBeNull();
  });

  // 0.12.0 VM smoke: a Get-Acl that timed out under load read as "a standard
  // user may rename it". Still refused (fail closed), under its own name.
  it('refuses an ancestor whose permissions cannot be read as security-unreadable', () => {
    const deps = {
      ...chain((p) =>
        p === 'D:\\Daten' ? null : { owner: 'S-1-5-32-544', protected: false, aces: [] },
      ),
      securityFailure: (p: string) => (p === 'D:\\Daten' ? 'timeout' : null),
    };
    expect(vetDataDirAncestors('D:\\Daten\\SyncVault', deps)).toBe('security-unreadable');
    expect(findDataDirAncestorRefusal('D:\\Daten\\SyncVault', deps)).toEqual({
      refusal: 'security-unreadable',
      folder: 'D:\\Daten',
      cause: 'timeout',
    });
  });

  it('names the folder of every other refusal too', () => {
    const deps = chain((p) => ({
      owner: p === 'D:\\Daten' ? 'S-1-5-21-1-2-3-1001' : 'S-1-5-32-544',
      protected: false,
      aces: [],
    }));
    expect(findDataDirAncestorRefusal('D:\\Daten\\SyncVault', deps)).toEqual({
      refusal: 'user-owned',
      folder: 'D:\\Daten',
    });
  });

  it('refuses an ancestor that is a link', () => {
    expect(
      vetDataDirAncestors('D:\\Daten\\SyncVault', {
        ...chain(() => ({ owner: 'S-1-5-32-544', protected: false, aces: [] })),
        lstat: (p: string) =>
          p === 'D:\\Daten' ? { isSymbolicLink: () => true, isDirectory: () => false } : dir,
      }),
    ).toBe('link');
  });

  // Fix run 5: a missing ancestor is created by the elevated caller. If a
  // standard user may create entries in the nearest EXISTING one, they create
  // that ancestor first — as a junction — between the vet and the write.
  describe('missing ancestors (fix run 5)', () => {
    const ADMIN_CHAIN = { owner: 'S-1-5-32-544', protected: false, aces: [] };
    const missingBelow = (aces: AclReport['aces']) => ({
      ...chain((p) =>
        p === 'D:\\' ? { ...ADMIN_CHAIN, aces } : p === 'D:\\Neu' ? null : ADMIN_CHAIN,
      ),
      lstat: (p: string) => (p === 'D:\\Neu' ? null : dir),
    });

    it('refuses a missing ancestor below a folder where users may create subfolders', () => {
      // A data volume root: Authenticated Users may create folders (0x4).
      expect(
        vetDataDirAncestors(
          'D:\\Neu\\SyncVault',
          missingBelow([{ sid: 'S-1-5-11', type: 'Allow', rights: 0x4, inheritance: 0 }]),
        ),
      ).toBe('missing');
    });

    it('refuses a missing ancestor below a folder where users may add files', () => {
      expect(
        vetDataDirAncestors(
          'D:\\Neu\\SyncVault',
          missingBelow([{ sid: 'S-1-5-32-545', type: 'Allow', rights: 0x2 }]),
        ),
      ).toBe('missing');
    });

    it('refuses when an inherit-only ACE would let users create inside the new ancestor', () => {
      expect(
        vetDataDirAncestors(
          'D:\\Neu\\SyncVault',
          missingBelow([
            { sid: 'S-1-5-11', type: 'Allow', rights: 0x6, inheritOnly: true, inheritance: 1 },
          ]),
        ),
      ).toBe('missing');
    });

    it('lets a missing ancestor pass below a protected folder', () => {
      expect(
        vetDataDirAncestors(
          'D:\\Neu\\SyncVault',
          missingBelow([
            { sid: 'S-1-5-32-545', type: 'Allow', rights: 0x1200a9, inheritance: 3 },
            // CREATOR OWNER becomes the (privileged) creator on the new folder.
            { sid: 'S-1-3-0', type: 'Allow', rights: 0x1f01ff, inheritOnly: true, inheritance: 3 },
            { sid: 'S-1-5-11', type: 'Deny', rights: 0x6 },
          ]),
        ),
      ).toBeNull();
    });

    it('refuses a missing ancestor when nothing above it can be read', () => {
      expect(
        vetDataDirAncestors('D:\\Neu\\SyncVault', {
          ...chain((p) => (p === 'D:\\' ? null : ADMIN_CHAIN)),
          lstat: (p: string) => (p === 'D:\\Neu' ? null : dir),
        }),
      ).not.toBeNull();
    });

    it('refuses any missing ancestor at the re-vet before a privileged write', () => {
      expect(
        vetDataDirAncestors('D:\\Neu\\SyncVault', missingBelow([]), { requireExisting: true }),
      ).toBe('missing');
    });
  });

  it('refuses an ancestor whose canonical path is not its path (junction planted higher up)', () => {
    // The chain was created; then `D:\Neu` was swapped for a junction whose
    // lstat the attacker controls — realpath tells.
    expect(
      vetDataDirAncestors(
        'D:\\Neu\\SyncVault',
        {
          ...chain(() => ({ owner: 'S-1-5-32-544', protected: false, aces: [] })),
          realpath: (p: string) =>
            p.toLowerCase().startsWith('d:\\neu') ? `C:\\Program Files${p.slice(2)}` : p,
        },
        { requireExisting: true },
      ),
    ).toBe('link-in-path');
  });
});

describe('vetFolderForGrant', () => {
  const dir = { isSymbolicLink: () => false, isDirectory: () => true };
  const ADMINS = 'S-1-5-32-544';
  type Aces = Array<{ sid: string; type: string; rights?: number; inheritOnly?: boolean }>;
  /** Every path owned by `ownerOf(p)`, carrying `acesOf(p)`. */
  function withOwner(
    ownerOf: (p: string) => string | null,
    acesOf: (p: string) => Aces = () => [],
  ) {
    return {
      policyAllows: () => true,
      lstat: () => dir,
      realpath: (p: string) => p,
      securityOf: (p: string) => {
        const owner = ownerOf(p);
        return owner === null ? null : { owner, protected: false, aces: acesOf(p) };
      },
    };
  }
  const deps = withOwner(() => ADMINS);

  it('accepts a real folder', () => {
    expect(vetFolderForGrant('D:\\Backups', deps)).toBeNull();
  });

  it('refuses a folder that is a junction', () => {
    expect(
      vetFolderForGrant('D:\\Backups', {
        ...deps,
        lstat: () => ({ isSymbolicLink: () => true, isDirectory: () => false }),
      }),
    ).toBe('link');
  });

  it('refuses a folder reached through a junction higher up', () => {
    expect(
      vetFolderForGrant('C:\\Users\\m\\Jobs\\x', {
        ...deps,
        realpath: () => 'C:\\Windows\\System32\\x',
      }),
    ).toBe('link-in-path');
  });

  // A standard user who owns the folder or ANY ancestor can swap that
  // ancestor for a junction between the vetting and icacls, so an elevated
  // grant there could land anywhere. Such folders are granted by the user's
  // own app, with the user's own rights — no privilege boundary crossed.
  it('refuses an elevated grant when a standard user owns the folder or an ancestor', () => {
    const userOwned = (p: string): string =>
      p.toLowerCase().startsWith('c:\\users\\m') ? 'S-1-5-21-1-2-3-1001' : ADMINS;
    expect(vetFolderForGrant('C:\\Users\\m\\Docs\\Fotos', withOwner(userOwned))).toBe('user-owned');
    expect(vetFolderForGrant('D:\\Data\\Shared', withOwner(userOwned))).toBeNull();
  });

  it('accepts TrustedInstaller- and SYSTEM-owned ancestors, refuses an unreadable owner', () => {
    const ti = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464';
    expect(
      vetFolderForGrant(
        'D:\\Data',
        withOwner((p) => (p === 'D:\\' ? ti : 'S-1-5-18')),
      ),
    ).toBeNull();
    // VM smoke before 0.12.0: an ACL that could not be read (timeout) is
    // refused as such — never as a folder a standard user controls.
    expect(
      vetFolderForGrant(
        'D:\\Data',
        withOwner(() => null),
      ),
    ).toBe('security-unreadable');
    expect(
      vetFolderForGrant(
        'D:\\Data',
        withOwner((p) => (p === 'D:\\' ? null : ADMINS)),
      ),
    ).toBe('security-unreadable');
  });

  // Security review: an Administrators-owned folder with an inherited
  // `Authenticated Users: Modify` (common on a data drive) can still be
  // renamed and replaced by any user.
  it('refuses when a non-admin may delete, re-own or re-permission an ancestor', () => {
    const MODIFY = 0x301bf;
    const authUsersModify = (p: string): Aces =>
      p === 'D:\\' ? [{ sid: 'S-1-5-11', type: 'Allow', rights: MODIFY }] : [];
    expect(
      vetFolderForGrant(
        'D:\\Data',
        withOwner(() => ADMINS, authUsersModify),
      ),
    ).toBe('user-owned');
  });

  it('ignores inherit-only and read-only ACEs, and the service account on the target itself', () => {
    const READ = 0x1200a9;
    const aces = (p: string): Aces => [
      { sid: 'S-1-5-32-545', type: 'Allow', rights: READ },
      { sid: 'S-1-5-11', type: 'Allow', rights: 0x301bf, inheritOnly: true },
      ...(p === 'D:\\Data' ? [{ sid: serviceSid(), type: 'Allow', rights: 0x301bf }] : []),
    ];
    expect(
      vetFolderForGrant(
        'D:\\Data',
        withOwner(() => ADMINS, aces),
      ),
    ).toBeNull();
  });

  it('refuses OS-protected folders, relative paths and files', () => {
    expect(vetFolderForGrant('C:\\Windows', { ...deps, policyAllows: () => false })).toBe(
      'protected',
    );
    expect(vetFolderForGrant('relative', deps)).toBe('not-absolute');
    // WP10 10d: an NTFS grant on a NAS from this machine is never made —
    // the share is reached with its registered user, not the service account.
    expect(vetFolderForGrant('\\\\nas\\backup\\x', deps)).toBe('network-share');
    expect(
      vetFolderForGrant('D:\\file.txt', {
        ...deps,
        lstat: () => ({ isSymbolicLink: () => false, isDirectory: () => false }),
      }),
    ).toBe('not-a-folder');
    expect(vetFolderForGrant('D:\\gone', { ...deps, lstat: () => null })).toBe('missing');
  });
});

describe('winsw log location', () => {
  it('lives in the data dir, never in the wrapper folder', () => {
    expect(winswLogDir('C:\\ProgramData\\SyncVault')).toBe(
      'C:\\ProgramData\\SyncVault\\logs\\winsw',
    );
  });

  it('rewrites an existing <logpath> and adds a missing one', () => {
    const dir = 'C:\\ProgramData\\SyncVault\\logs\\winsw';
    expect(withWinswLogpath('<service><id>x</id><logpath>C:\\old</logpath></service>', dir)).toBe(
      `<service><id>x</id><logpath>${dir}</logpath></service>`,
    );
    expect(withWinswLogpath('<service>\n  <id>x</id>\n</service>\n', dir)).toContain(
      `<logpath>${dir}</logpath>\n</service>`,
    );
  });
});

// Found in the Windows 11 VM: winsw does NOT create its <logpath>. With the
// folder missing it refused to start ("DirectoryNotFoundException ...
// syncvault.wrapper.log") — under the new account AND after the rollback to
// LocalSystem, because the rollback left the rewritten XML in place.
describe('pointWinswLogs', () => {
  const daemonDir = 'C:\\Program Files\\SyncVault\\resources\\daemon';
  const xmlPath = `${daemonDir}\\syncvault.xml`;
  const logDir = 'C:\\ProgramData\\SyncVault\\logs\\winsw';
  const original = '<service>\n  <id>syncvault.exe</id>\n</service>\n';

  function fakeFs(over: Partial<Parameters<typeof pointWinswLogs>[0]['fs']> = {}) {
    const files = new Map<string, string>([[xmlPath, original]]);
    const dirs = new Set<string>([daemonDir]);
    const fs = {
      exists: (p: string) => files.has(p) || dirs.has(p),
      isLink: () => false,
      mkdir: (p: string) => {
        dirs.add(p);
      },
      read: (p: string) => files.get(p) ?? '',
      write: (p: string, content: string) => {
        files.set(p, content);
      },
      securityOf: (): AclReport | null => ({ owner: 'S-1-5-32-544', protected: true, aces: [] }),
      ...over,
    };
    return { fs, files, dirs };
  }

  it('creates the log folder before the XML points at it', () => {
    const order: string[] = [];
    const { fs, dirs, files } = fakeFs();
    const mkdir = fs.mkdir;
    const write = fs.write;
    pointWinswLogs({
      daemonDir,
      logDir,
      fs: {
        ...fs,
        mkdir: (p) => {
          order.push(`mkdir ${p}`);
          mkdir(p);
        },
        write: (p, c) => {
          order.push(`write ${p}`);
          write(p, c);
        },
      },
    });
    expect(dirs.has(logDir)).toBe(true);
    expect(order).toEqual([
      'mkdir C:\\ProgramData\\SyncVault\\logs',
      `mkdir ${logDir}`,
      `write ${xmlPath}`,
    ]);
    expect(files.get(xmlPath)).toContain(`<logpath>${logDir}</logpath>`);
  });

  it('restore() puts the original XML back', () => {
    const { fs, files } = fakeFs();
    const result = pointWinswLogs({ daemonDir, logDir, fs });
    result?.restore();
    expect(files.get(xmlPath)).toBe(original);
  });

  it('refuses a log folder that is a link or not owned by SYSTEM/Administrators', () => {
    const linked = fakeFs({ isLink: (p) => p === logDir });
    expect(() => pointWinswLogs({ daemonDir, logDir, fs: linked.fs })).toThrow(/link/);
    expect(linked.files.get(xmlPath)).toBe(original);

    const foreign = fakeFs({
      securityOf: (p) => ({
        owner: p === logDir ? 'S-1-5-21-1-2-3-1001' : 'S-1-5-18',
        protected: true,
        aces: [],
      }),
    });
    expect(() => pointWinswLogs({ daemonDir, logDir, fs: foreign.fs })).toThrow(/owned/);
    expect(foreign.files.get(xmlPath)).toBe(original);
  });

  // VM smoke before 0.12.0: under load the setup's `service install` said
  // "resources\\daemon is not owned by SYSTEM or Administrators" — the read
  // had timed out. Still refused, but named as unreadable, with the cause.
  it.each([
    ['C:\\Program Files\\SyncVault\\resources\\daemon'],
    ['C:\\Program Files\\SyncVault\\resources\\daemon\\syncvault.xml'],
    ['C:\\ProgramData\\SyncVault\\logs\\winsw'],
  ])('an unreadable ACL on %s is refused as unreadable, not as a wrong owner', (target) => {
    const { fs, files } = fakeFs({
      securityOf: (p) =>
        p === target ? null : { owner: 'S-1-5-32-544', protected: true, aces: [] },
      securityFailure: (p) => (p === target ? 'timeout' : null),
    });
    let err: unknown;
    try {
      pointWinswLogs({ daemonDir, logDir, fs });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SecurityUnreadableError);
    expect((err as Error).message).toContain(target);
    expect((err as Error).message).toContain('timeout');
    expect((err as Error).message).not.toMatch(/not owned/);
    expect(files.get(xmlPath)).toBe(original);
  });

  // Security review: a recursive mkdir follows a junction planted at `logs`
  // (the service account may write the data dir) and the leaf check never
  // sees it. Each level is created on its own, and checked before descending.
  it('refuses a junction at an intermediate level and creates nothing below it', () => {
    const logsDir = 'C:\\ProgramData\\SyncVault\\logs';
    const { fs, dirs, files } = fakeFs({ isLink: (p) => p === logsDir });
    const created: string[] = [];
    expect(() =>
      pointWinswLogs({
        daemonDir,
        logDir,
        fs: {
          ...fs,
          exists: (p) => p === logsDir || fs.exists(p),
          mkdir: (p) => {
            created.push(p);
            dirs.add(p);
          },
        },
      }),
    ).toThrow(/link/);
    expect(created).toEqual([]);
    expect(files.get(xmlPath)).toBe(original);
  });

  it('creates each missing level separately, from the data dir down', () => {
    const { fs } = fakeFs();
    const created: string[] = [];
    pointWinswLogs({
      daemonDir,
      logDir,
      fs: {
        ...fs,
        mkdir: (p) => {
          created.push(p);
          fs.mkdir(p);
        },
      },
    });
    expect(created).toEqual(['C:\\ProgramData\\SyncVault\\logs', logDir]);
  });

  it('refuses a wrapper folder the service account may access', () => {
    const { fs, files } = fakeFs({
      securityOf: (p) => ({
        owner: 'S-1-5-32-544',
        protected: true,
        aces: p === daemonDir ? [{ sid: serviceSid(), type: 'Allow', rights: 0x1f01ff }] : [],
      }),
    });
    expect(() => pointWinswLogs({ daemonDir, logDir, fs })).toThrow(/cannot be trusted/);
    expect(files.get(xmlPath)).toBe(original);
  });

  it('does nothing without a winsw XML', () => {
    const { fs } = fakeFs({ exists: () => false });
    expect(pointWinswLogs({ daemonDir, logDir, fs })).toBeNull();
  });
});

// Owner decision 2026-10-03: switch only once nothing would break.
describe('uncShareKey (WP10 10d)', () => {
  it('names the share of a plain UNC path, case-folded', () => {
    expect(uncShareKey('\\\\NAS\\Backup\\praxis\\x')).toBe('\\\\nas\\backup');
    expect(uncShareKey('\\\\nas\\backup')).toBe('\\\\nas\\backup');
  });

  it('places nothing it cannot read plainly', () => {
    for (const p of [
      'C:\\Data',
      '//nas/backup/x',
      '\\\\?\\UNC\\nas\\backup',
      '\\\\.\\pipe\\x',
      '\\\\nas\\backup\\..\\other',
      '\\\\nas',
    ]) {
      expect(uncShareKey(p)).toBeNull();
    }
  });
});

describe('classifyFolders', () => {
  const sid = serviceSid();
  const dir = { isSymbolicLink: () => false, isDirectory: () => true };
  const base = {
    policyAllows: () => true,
    lstat: () => dir,
    realpath: (p: string) => p,
  };

  // VM smoke before 0.12.0: a folder whose ACL could not be read is not
  // "owned by a standard user" — it blocks as unchecked (try again).
  it('puts a folder whose permissions could not be read under unchecked, not needsUserGrant', () => {
    const result = classifyFolders(['D:\\Slow'], { ...base, securityOf: () => null }, sid);
    expect(result.unchecked).toEqual(['D:\\Slow']);
    expect(result.needsUserGrant).toEqual([]);
  });

  it('separates granted, admin-grantable, user-owned and network folders', () => {
    const result = classifyFolders(
      ['C:\\Granted', 'D:\\AdminData', 'C:\\Users\\m\\Docs', '\\\\nas\\share'],
      {
        ...base,
        securityOf: (p: string) => {
          if (p === 'C:\\Granted') {
            return {
              owner: 'S-1-5-32-544',
              protected: false,
              aces: [{ sid, type: 'Allow', rights: 0x1301bf, inheritance: 3 }],
            };
          }
          const owner = p.toLowerCase().startsWith('c:\\users')
            ? 'S-1-5-21-1-2-3-1001'
            : 'S-1-5-32-544';
          return { owner, protected: false, aces: [] };
        },
      },
      sid,
    );
    expect(result).toEqual({
      granted: ['C:\\Granted'],
      grantable: ['D:\\AdminData'],
      needsUserGrant: ['C:\\Users\\m\\Docs'],
      network: ['\\\\nas\\share'],
      networkShares: [],
      sharePasswordAgain: [],
      missing: [],
      // #93: filled in by reconfigure's subfolder walk, not by this pass.
      protectedChildren: [],
      unchecked: [],
      notFullyChecked: [],
    });
  });

  // WP10 10d: the field case — a hardened service writing to the NAS. A
  // folder below a share registered WITH user and password needs no NTFS
  // grant (the run connects as that user) and does not block the switch;
  // nothing is looked up for it (the elevated CLI cannot read the service's
  // DPAPI password, and a lookup would log on as this computer).
  it('counts folders on a registered share with credentials as ready, never asking them', () => {
    const asked: string[] = [];
    const result = classifyFolders(
      ['\\\\NAS\\backup\\praxis', '\\\\nas\\nopw\\x', '\\\\other\\s\\y'],
      {
        policyAllows: () => true,
        lstat: (p: string) => {
          asked.push(p);
          return dir;
        },
        realpath: (p: string) => {
          asked.push(p);
          return p;
        },
        securityOf: (p: string) => {
          asked.push(p);
          return null;
        },
      },
      sid,
      new Map(),
      [
        { uncRoot: '\\\\nas\\backup', hasCredentials: true, secretScope: sid },
        { uncRoot: '\\\\nas\\nopw', hasCredentials: false, secretScope: null },
      ],
    );
    expect(result.networkShares).toEqual(['\\\\NAS\\backup\\praxis']);
    expect(result.sharePasswordAgain).toEqual([]);
    expect(result.network).toEqual(['\\\\nas\\nopw\\x', '\\\\other\\s\\y']);
    expect([...result.granted, ...result.grantable, ...result.needsUserGrant]).toEqual([]);
    expect(asked).toEqual([]);
  });

  // Review A4 / D3+: hardening LocalSystem → virtual account makes a DPAPI
  // blob of LocalSystem unreadable. Such shares are named ("enter the
  // password again") but do NOT block the switch: a password is easy to
  // re-enter, and blocking would keep the service on LocalSystem.
  it('names shares whose password another account protected, without blocking', () => {
    const result = classifyFolders(
      ['\\\\nas\\a\\x', '\\\\nas\\b\\y', '\\\\nas\\c\\z'],
      {
        policyAllows: () => true,
        lstat: () => null,
        realpath: (p: string) => p,
        securityOf: () => null,
      },
      sid,
      new Map(),
      [
        { uncRoot: '\\\\nas\\a', hasCredentials: true, secretScope: sid },
        { uncRoot: '\\\\nas\\b', hasCredentials: true, secretScope: 'S-1-5-18' },
        { uncRoot: '\\\\nas\\c', hasCredentials: true, secretScope: null },
      ],
    );
    expect(result.networkShares).toEqual(['\\\\nas\\a\\x']);
    expect(result.sharePasswordAgain).toEqual(['\\\\nas\\b\\y', '\\\\nas\\c\\z']);
    expect(result.network).toEqual([]);
  });

  // F10 (review 2026-10-04): a read-only ACE is not a grant.
  it('does not count a read-only or non-inheritable ACE as granted', () => {
    const securityOf = (p: string): AclReport => ({
      owner: 'S-1-5-32-544',
      protected: false,
      aces:
        p === 'D:\\ReadOnly'
          ? [{ sid, type: 'Allow', rights: 0x1200a9, inheritance: 3 }]
          : p === 'D:\\ThisFolderOnly'
            ? [{ sid, type: 'Allow', rights: 0x1301bf, inheritance: 0 }]
            : [],
    });
    const result = classifyFolders(
      ['D:\\ReadOnly', 'D:\\ThisFolderOnly'],
      { ...base, securityOf },
      sid,
    );
    expect(result.granted).toEqual([]);
    expect(result.grantable).toEqual(['D:\\ReadOnly', 'D:\\ThisFolderOnly']);
  });

  // Field feedback 2026-12 #8: a folder every job only reads needs RX — an
  // RX grant there is enough, and a missing one is granted as RX.
  it('counts an RX grant on a read-only folder as granted, never on a written one', () => {
    const securityOf = (): AclReport => ({
      owner: 'S-1-5-32-544',
      protected: false,
      aces: [{ sid, type: 'Allow', rights: 0x1200a9, inheritance: 3 }],
    });
    const rights = folderRights({
      jobs: [{ type: 'backup', source: { path: 'E:\\Src' }, destination: { path: 'M:\\Dst' } }],
      workflows: [],
    });
    const result = classifyFolders(['E:\\Src', 'M:\\Dst'], { ...base, securityOf }, sid, rights);
    expect(result.granted).toEqual(['E:\\Src']);
    expect(result.grantable).toEqual(['M:\\Dst']);
  });
});

describe('planReconfigure — rights per folder (field feedback 2026-12 #8)', () => {
  it('grants RX to a folder only read and Modify to the rest', () => {
    const rights = folderRights({
      jobs: [{ type: 'backup', source: { path: 'E:\\Src' }, destination: { path: 'M:\\Dst' } }],
      workflows: [],
    });
    const grants = planReconfigure({
      dataDir: 'C:\\ProgramData\\SyncVault',
      folders: ['E:\\Src', 'M:\\Dst', 'F:\\Unused'],
      dataDirHasChildren: false,
      rights,
      ...TOOLS,
    })
      .filter((c) => c.label.startsWith('access to'))
      .map((c) => [c.args[0], c.args[1], c.args[2]]);
    const sid = serviceSid();
    expect(grants).toEqual([
      ['E:\\Src', '/grant', `*${sid}:(OI)(CI)RX`],
      ['M:\\Dst', '/grant', `*${sid}:(OI)(CI)M`],
      ['F:\\Unused', '/grant', `*${sid}:(OI)(CI)M`],
    ]);
  });
});

// F2 (review 2026-10-04): every registration names <data>\logs\winsw as
// winsw's <logpath>, but only the account switch created it — a service
// installed on the not-ready path (LocalSystem) could not start at all
// (DirectoryNotFoundException, VM-proven). The folder is created on its own,
// with the same one-level-at-a-time checks.
describe('ensureWinswLogDir', () => {
  const logDir = 'C:\\ProgramData\\SyncVault\\logs\\winsw';
  const logsDir = 'C:\\ProgramData\\SyncVault\\logs';
  function fakeFs(over: Partial<Parameters<typeof ensureWinswLogDir>[0]['fs']> = {}) {
    const dirs = new Set<string>();
    const created: string[] = [];
    const fs = {
      exists: (p: string) => dirs.has(p),
      isLink: () => false,
      mkdir: (p: string) => {
        created.push(p);
        dirs.add(p);
      },
      securityOf: (): AclReport | null => ({ owner: 'S-1-5-18', protected: true, aces: [] }),
      ...over,
    };
    return { fs, created };
  }

  it('creates logs, then logs\\winsw, one level at a time', () => {
    const { fs, created } = fakeFs();
    ensureWinswLogDir({ logDir, fs });
    expect(created).toEqual([logsDir, logDir]);
  });

  it('is a no-op for levels that already exist and are ours', () => {
    const { fs, created } = fakeFs({ exists: () => true });
    ensureWinswLogDir({ logDir, fs });
    expect(created).toEqual([]);
  });

  it('refuses a junction or a foreign owner at any level', () => {
    const linked = fakeFs({ isLink: (p) => p === logsDir, exists: (p) => p === logsDir });
    expect(() => ensureWinswLogDir({ logDir, fs: linked.fs })).toThrow(/link/);
    expect(linked.created).toEqual([]);
    const foreign = fakeFs({
      securityOf: () => ({ owner: 'S-1-5-21-1-2-3-1001', protected: true, aces: [] }),
    });
    expect(() => ensureWinswLogDir({ logDir, fs: foreign.fs })).toThrow(/owned/);
  });

  it('refuses an unreadable ACL as unreadable (with the cause), not as a foreign owner', () => {
    const { fs } = fakeFs({ securityOf: () => null, securityFailure: () => 'timeout' });
    expect(() => ensureWinswLogDir({ logDir, fs })).toThrow(SecurityUnreadableError);
    expect(() => ensureWinswLogDir({ logDir, fs })).toThrow(/could not be read.*timeout/);
    // Without a known cause it still says what happened.
    const bare = fakeFs({ securityOf: () => null });
    expect(() => ensureWinswLogDir({ logDir, fs: bare.fs })).toThrow(/could not be read/);
  });
});

// F5/F6 (review 2026-10-04): the rollback always went to LocalSystem — also
// for a service that ran as the virtual account before. It now goes back to
// what the service ran as, read from Win32_Service.StartName.
describe('classifyServiceAccount', () => {
  it('maps Win32_Service.StartName to the account kind', () => {
    expect(classifyServiceAccount('LocalSystem\r\n')).toBe('localsystem');
    expect(classifyServiceAccount('NT AUTHORITY\\SYSTEM')).toBe('localsystem');
    expect(classifyServiceAccount('NT SERVICE\\syncvault.exe')).toBe('virtual');
    expect(classifyServiceAccount('nt service\\SYNCVAULT.EXE')).toBe('virtual');
    expect(classifyServiceAccount('')).toBe('not-installed');
    expect(classifyServiceAccount('.\\backupuser')).toBe('other');
  });
});

describe('planDemandStart', () => {
  it('sets the service to manual start, through the SCM key', () => {
    expect(planDemandStart(TOOLS.sc).args).toEqual(['config', 'syncvault.exe', 'start=', 'demand']);
  });
});

// Review 2026-11-12 #93: the readiness check looked at the job folder only.
// A subfolder with inheritance turned off (Lohn: SYSTEM, Administrators and
// an HR group) stays unreachable for NT SERVICE\syncvault.exe after the
// switch, and every run then ends as a Warning without that subtree.
describe('unreachable protected subfolders (#93)', () => {
  const b64 = (p: string): string => Buffer.from(p, 'utf8').toString('base64');
  const READ_EXECUTE = 0x1200a9;
  const MODIFY = 0x301bf;

  it('reports a protected subfolder that grants none of the account’s SIDs', () => {
    const out = [
      `PROTECTED ${b64('C:\\data\\Lohn')}`,
      'ACE S-1-5-18 Allow 2032127 0 3',
      'ACE S-1-5-32-544 Allow 2032127 0 3',
      'ACE S-1-5-21-1-2-3-1201 Allow 1245631 0 3',
      `PROTECTED ${b64('C:\\data\\Lohn\\2026')}`,
      'ACE S-1-5-18 Allow 2032127 0 3',
      'DONE',
    ].join('\r\n');
    const found = assessSubfolders(parseSubfolderReport(out), serviceSid());
    // The nested one is below a folder already reported: listed once.
    expect(found).toEqual({
      unreachable: ['C:\\data\\Lohn'],
      unchecked: [],
      unlisted: [],
      incomplete: false,
    });
  });

  it.each([
    ['the service SID', serviceSid(), MODIFY],
    ['Users', 'S-1-5-32-545', READ_EXECUTE],
    ['Authenticated Users', 'S-1-5-11', READ_EXECUTE],
    ['Everyone', 'S-1-1-0', READ_EXECUTE],
    ['SERVICE', 'S-1-5-6', READ_EXECUTE],
  ])('a protected subfolder that grants %s read access is reachable', (_n, sid, rights) => {
    const out = [
      `PROTECTED ${b64('C:\\data\\Teams')}`,
      `ACE ${sid} Allow ${rights} 0 3`,
      'DONE',
    ].join('\n');
    expect(assessSubfolders(parseSubfolderReport(out), serviceSid()).unreachable).toEqual([]);
  });

  // Follow-up of #93: icacls (R) is FileSystemRights.Read = 0x120089 — no
  // Traverse/Execute (0x20). The service lists and reads such a folder
  // (bypass-traverse privilege), so it must not block the switch.
  it('an icacls (R) entry without Traverse counts as read access', () => {
    const out = [
      `PROTECTED ${b64('C:\\data\\Lohn')}`,
      `ACE S-1-5-32-545 Allow ${0x120089} 0 3`,
      'DONE',
    ].join('\n');
    expect(assessSubfolders(parseSubfolderReport(out), serviceSid()).unreachable).toEqual([]);
  });

  it('read attributes alone (no ReadData/ListDirectory) is not read access', () => {
    const out = [
      `PROTECTED ${b64('C:\\data\\Lohn')}`,
      `ACE S-1-5-32-545 Allow ${0x100080} 0 3`,
      'DONE',
    ].join('\n');
    expect(assessSubfolders(parseSubfolderReport(out), serviceSid()).unreachable).toEqual([
      'C:\\data\\Lohn',
    ]);
  });

  it('an inherit-only or a deny entry does not count as access', () => {
    const out = [
      `PROTECTED ${b64('C:\\data\\A')}`,
      `ACE S-1-5-32-545 Allow ${READ_EXECUTE} 1 3`,
      `PROTECTED ${b64('C:\\data\\B')}`,
      `ACE S-1-5-32-545 Allow ${READ_EXECUTE} 0 3`,
      `ACE S-1-1-0 Deny 1 0 3`,
      'DONE',
    ].join('\n');
    expect(assessSubfolders(parseSubfolderReport(out), serviceSid()).unreachable).toEqual([
      'C:\\data\\A',
      'C:\\data\\B',
    ]);
  });

  it('a walk that hit its limit, or did not finish, is incomplete — never safe', () => {
    expect(assessSubfolders(parseSubfolderReport('INCOMPLETE'), serviceSid()).incomplete).toBe(
      true,
    );
    expect(assessSubfolders(parseSubfolderReport(''), serviceSid()).incomplete).toBe(true);
  });

  // Follow-up of #93: an unreadable ACL is a protected folder the account
  // most likely cannot read either (it blocks); a folder whose subfolders
  // could not be LISTED (a path too long for PowerShell 5.1) is reported
  // apart — it only warns, or a large tree could never be hardened.
  it('an unreadable ACL is unchecked; an unlisted folder is reported apart', () => {
    const out = [`UNREADABLE ${b64('C:\\data\\X')}`, `UNLISTED ${b64('C:\\data\\Y')}`, 'DONE'].join(
      '\n',
    );
    expect(assessSubfolders(parseSubfolderReport(out), serviceSid())).toEqual({
      unreachable: [],
      unchecked: ['C:\\data\\X'],
      unlisted: ['C:\\data\\Y'],
      incomplete: false,
    });
  });

  it('the walk script never enters a reparse point, reads its path from the environment and stops at the limit', () => {
    const script = protectedSubfolderScript(7);
    expect(script).toContain('ReparsePoint');
    expect(script).toContain('$env:SV_ACL_TARGET');
    expect(script).toContain('$n -gt 7');
    expect(script).not.toMatch(/icacls|Set-Acl/);
  });
});

// Fix run 5 (R3 #64 follow-up): the marker that lets the re-own + reset walk
// be skipped. A user who could write into the data dir before the lock-down
// could hard-link an admin-owned file there under the marker's name — its
// owner reads as Administrators — and keep their own entries in the tree.
describe('treeMarkerTrusted (fix run 5)', () => {
  const DIR = 'C:\\ProgramData\\SyncVault';
  const MARKER = '.syncvault-acl-v3-virtual';
  const markerPath = `${DIR}\\${MARKER}`;
  const USER = 'S-1-5-21-1-2-3-1001';
  function deps(
    over: {
      marker?: { isFile: boolean; isSymbolicLink: boolean; nlink: number } | null;
      owners?: Record<string, string | null>;
      entries?: string[];
    } = {},
  ) {
    const m =
      over.marker === undefined ? { isFile: true, isSymbolicLink: false, nlink: 1 } : over.marker;
    return {
      lstat: (p: string) =>
        p === markerPath && m !== null
          ? { isFile: () => m.isFile, isSymbolicLink: () => m.isSymbolicLink, nlink: m.nlink }
          : null,
      ownerSid: (p: string) => {
        const name = p.slice(DIR.length + 1);
        return over.owners !== undefined && name in over.owners
          ? (over.owners[name] ?? null)
          : 'S-1-5-32-544';
      },
      readdir: () => over.entries ?? [MARKER, 'syncvault.db', 'logs'],
    };
  }

  it('trusts a single-link, admin-owned regular file in an all-trusted top level', () => {
    expect(treeMarkerTrusted(DIR, MARKER, deps())).toBe(true);
  });

  it('distrusts a hard-linked marker (nlink > 1)', () => {
    expect(
      treeMarkerTrusted(
        DIR,
        MARKER,
        deps({ marker: { isFile: true, isSymbolicLink: false, nlink: 2 } }),
      ),
    ).toBe(false);
  });

  it('distrusts a link, a folder or a missing marker', () => {
    for (const marker of [
      { isFile: false, isSymbolicLink: true, nlink: 1 },
      { isFile: false, isSymbolicLink: false, nlink: 1 },
      null,
    ]) {
      expect(treeMarkerTrusted(DIR, MARKER, deps({ marker }))).toBe(false);
    }
  });

  it('distrusts a marker a standard user owns', () => {
    expect(treeMarkerTrusted(DIR, MARKER, deps({ owners: { [MARKER]: USER } }))).toBe(false);
  });

  it('distrusts it when a top-level entry belongs to a standard user, or its owner is unreadable', () => {
    expect(
      treeMarkerTrusted(
        DIR,
        MARKER,
        deps({ owners: { 'planted.db': USER }, entries: [MARKER, 'planted.db'] }),
      ),
    ).toBe(false);
    expect(treeMarkerTrusted(DIR, MARKER, deps({ owners: { logs: null } }))).toBe(false);
  });

  it('accepts entries the service account itself created', () => {
    expect(
      treeMarkerTrusted(
        DIR,
        MARKER,
        deps({
          owners: { 'syncvault.db-wal': serviceSid() },
          entries: [MARKER, 'syncvault.db-wal'],
        }),
      ),
    ).toBe(true);
  });
});
