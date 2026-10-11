// packages/core/src/workflow/operations/backup-staging-dir.spec.ts
// ---------------------------------------------------------------------------
// SyncVault — private work folder per run (0.10.4 §C.2 steps 1 and 9)
// ---------------------------------------------------------------------------
// The Windows ACL path runs on any host through injected deps: what matters
// there is WHICH commands run in WHICH order and what is checked between
// them. The POSIX path runs for real.
//
// Security review S-1 / S-2: per-run folders live in SyncVault's OWN locked
// folder below the configured work folder (`SyncVault` on Windows,
// `syncvault-<uid>` elsewhere). Nothing is ever deleted recursively: only the
// files SyncVault wrote, by name, then a non-recursive `rmdir`.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createPrivateStagingDir,
  defaultStagingDirDeps,
  isPrivateGroup,
  isTrustedPosixRootMode,
  parseStagingAclProbe,
  prepareStagingWorkRoot,
  PRIVATE_STAGING_MARKER,
  PRIVATE_STAGING_PREFIX,
  privateStagingAclCommands,
  removeOwnFilesAndDir,
  SEVENZIP_LIST_FILE_NAME,
  StagingNotPrivateError,
  stagingWorkDirName,
  sweepOrphanPrivateStagingDirs,
  type StagingAclProbe,
  type StagingDirDeps,
} from './backup-staging.js';

const itPosix = process.platform === 'win32' ? it.skip : it;
const OWN_UID = process.getuid?.() ?? 0;
const OWN_GID = process.getgid?.() ?? 0;

const USER = 'S-1-5-21-1111-2222-3333-1001';
const STRANGER = 'S-1-5-21-1111-2222-3333-1002';
const SYSTEM = 'S-1-5-18';
const ADMINS = 'S-1-5-32-544';
const USERS = 'S-1-5-32-545';
const ICACLS = 'C:\\Windows\\System32\\icacls.exe';
const WIN_ENV = { SystemRoot: 'C:\\Windows' };
const DAY = 24 * 60 * 60 * 1000;
/** Far above any default pid_max: a process that is certainly not running. */
const DEAD_PID = 2 ** 22 + 12345;

let tmp: string;
let root: string;

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'sv-private-'));
  root = path.join(tmp, 'arbeitsordner');
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of [root, path.join(root, stagingWorkDirName())]) {
    await fsp.chmod(dir, 0o755).catch(() => undefined);
  }
  await fsp.rm(tmp, { recursive: true, force: true });
});

/** SyncVault's own folder below the work folder, as this host names it. */
function workDir(): string {
  return path.join(root, stagingWorkDirName());
}

function ownEntries(dir = workDir()): string[] {
  return fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((n) => n.startsWith(PRIVATE_STAGING_PREFIX))
    : [];
}

// ── POSIX ──────────────────────────────────────────────────────────────────

describe('stagingWorkDirName', () => {
  it('is SyncVault on Windows and per account elsewhere', () => {
    expect(stagingWorkDirName('win32')).toBe('SyncVault');
    expect(stagingWorkDirName('linux', 1000)).toBe('syncvault-1000');
    expect(stagingWorkDirName('darwin', 501)).toBe('syncvault-501');
  });
});

describe('isTrustedPosixRootMode', () => {
  const DIR = 0o040000; // S_IFDIR: the mode as lstat reports it
  const OWN = 1000;
  const OTHER = 100;

  it.each([
    ['private 0700', 0o700, OTHER, OWN, false],
    ['0755', 0o755, OTHER, OWN, false],
    ['0775 of the own PRIVATE primary group (user-private groups)', 0o775, OWN, OWN, true],
    ['0770 of the own PRIVATE primary group', 0o770, OWN, OWN, true],
    ['world-writable WITH the sticky bit, like /tmp', 0o1777, OTHER, OWN, false],
    ['group-writable of another group WITH the sticky bit', 0o1775, OTHER, OWN, false],
  ])('trusts %s', (_label, mode, gid, ownGid, groupIsPrivate) => {
    expect(isTrustedPosixRootMode(DIR | mode, gid, ownGid, groupIsPrivate)).toBe(true);
  });

  it.each([
    // F-B: a SHARED primary group (SUSE `users` 100, macOS `staff` 20) lets
    // its other members rename entries in a group-writable folder.
    ['0775 of the own primary group when it is shared', 0o775, OWN, OWN, false],
    ['0770 of the own primary group when it is shared', 0o770, OWN, OWN, false],
    ['0775 of another group', 0o775, OTHER, OWN, false],
    ['0775 of another group, whatever is claimed about it', 0o775, OTHER, OWN, true],
    ['0770 of another group', 0o770, OTHER, OWN, false],
    ['0775 when the own group is unknown', 0o775, OWN, undefined, true],
    ['world-writable 0777 even of the own private group', 0o777, OWN, OWN, true],
    ['world-writable 0707 (world bit alone)', 0o707, OWN, OWN, true],
    ['world-writable 0757 of the own private group', 0o757, OWN, OWN, true],
  ])('refuses %s', (_label, mode, gid, ownGid, groupIsPrivate) => {
    expect(isTrustedPosixRootMode(DIR | mode, gid, ownGid, groupIsPrivate)).toBe(false);
  });
});

describe('isPrivateGroup', () => {
  const PASSWD = '/etc/passwd';
  const GROUP = '/etc/group';
  const ME = 1000;

  /** A `readFile` over synthetic files; a missing one throws like fs does. */
  function files(content: Record<string, string>): (file: string, enc: 'utf8') => string {
    return (file) => {
      const text = content[file];
      if (text === undefined) {
        throw Object.assign(new Error(`ENOENT: no such file, open '${file}'`), { code: 'ENOENT' });
      }
      return text;
    };
  }
  const passwd = [
    'root:x:0:0:root:/root:/bin/bash',
    'manuel:x:1000:1000:Manuel:/home/manuel:/bin/bash',
    'anna:x:1001:1001:Anna:/home/anna:/bin/bash',
    '',
  ].join('\n');
  const group = ['root:x:0:', 'wheel:x:10:manuel', 'manuel:x:1000:', 'anna:x:1001:', ''].join('\n');

  it.each<[string, number, Record<string, string>, boolean]>([
    ['the user-private group of this account', 1000, { [PASSWD]: passwd, [GROUP]: group }, true],
    [
      'a group with a supplementary member',
      1000,
      { [PASSWD]: passwd, [GROUP]: group.replace('manuel:x:1000:', 'manuel:x:1000:anna') },
      false,
    ],
    [
      'a group that lists this account itself as a member (literal: no members at all)',
      1000,
      { [PASSWD]: passwd, [GROUP]: group.replace('manuel:x:1000:', 'manuel:x:1000:manuel') },
      false,
    ],
    [
      'a second /etc/group line for the same gid that lists a member',
      1000,
      { [PASSWD]: passwd, [GROUP]: `${group}alias:x:1000:anna\n` },
      false,
    ],
    [
      'a shared primary group (SUSE users 100): another account has it as its primary group',
      100,
      {
        [PASSWD]: 'manuel:x:1000:100::/home/manuel:/bin/sh\nanna:x:1001:100::/home/anna:/bin/sh\n',
        [GROUP]: 'users:x:100:\n',
      },
      false,
    ],
    ['/etc/group missing', 1000, { [PASSWD]: passwd }, false],
    ['/etc/passwd missing', 1000, { [GROUP]: group }, false],
    ['both files missing', 1000, {}, false],
    [
      'this account not in /etc/passwd (LDAP / NSS)',
      1000,
      { [PASSWD]: passwd.replace(/^manuel:.*$/m, ''), [GROUP]: group },
      false,
    ],
    [
      'the group not in /etc/group (LDAP / NSS)',
      1000,
      { [PASSWD]: passwd, [GROUP]: group.replace('manuel:x:1000:', '') },
      false,
    ],
    [
      'an NIS compat include in /etc/passwd',
      1000,
      { [PASSWD]: `${passwd}+::::::\n`, [GROUP]: group },
      false,
    ],
    [
      'an NIS compat include in /etc/group',
      1000,
      { [PASSWD]: passwd, [GROUP]: `${group}+:::\n` },
      false,
    ],
    [
      'a malformed /etc/group line',
      1000,
      { [PASSWD]: passwd, [GROUP]: `${group}broken-line\n` },
      false,
    ],
  ])('%s', (_label, gid, content, expected) => {
    expect(isPrivateGroup(gid, ME, files(content))).toBe(expected);
  });

  it('reads /etc/group and /etc/passwd and nothing else', () => {
    const read: string[] = [];
    const reader = files({ [PASSWD]: passwd, [GROUP]: group });
    isPrivateGroup(1000, ME, (file, enc) => {
      read.push(file);
      return reader(file, enc);
    });
    expect([...new Set(read)].sort()).toEqual([GROUP, PASSWD]);
  });
});

/** POSIX deps whose /etc/group and /etc/passwd make `gid` private, or shared. */
function posixDeps(gid: number, shared: boolean | 'unreadable'): StagingDirDeps {
  const me = `me:x:${OWN_UID}:${gid}::/home/me:/bin/sh`;
  const content: Record<string, string> = {
    '/etc/passwd': `root:x:0:0::/root:/bin/sh\n${me}\n`,
    '/etc/group': `root:x:0:\nme:x:${gid}:${shared === true ? 'colleague' : ''}\n`,
  };
  return {
    ...defaultStagingDirDeps(),
    readFile: (file) => {
      const text = shared === 'unreadable' ? undefined : content[file];
      if (text === undefined) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return text;
    },
  };
}

describe('createPrivateStagingDir — POSIX', () => {
  itPosix(
    'creates SyncVault-<random> inside the locked syncvault-<uid> folder, both 0700, with an owner marker',
    async () => {
      const staging = await createPrivateStagingDir(root, undefined, {
        artifactName: 'sicherung_20261011.7z',
      });
      try {
        const own = path.join(fs.realpathSync(root), stagingWorkDirName());
        expect(path.dirname(staging.dir)).toBe(own);
        expect(path.basename(staging.dir).startsWith(PRIVATE_STAGING_PREFIX)).toBe(true);
        for (const dir of [own, staging.dir]) {
          const st = fs.lstatSync(dir);
          expect(st.isSymbolicLink()).toBe(false);
          expect(st.isDirectory()).toBe(true);
          expect(st.mode & 0o777).toBe(0o700);
        }
        const marker: unknown = JSON.parse(
          fs.readFileSync(path.join(staging.dir, PRIVATE_STAGING_MARKER), 'utf8'),
        );
        expect(marker).toMatchObject({
          tool: 'SyncVault',
          purpose: 'private-staging',
          pid: process.pid,
          artifact: 'sicherung_20261011.7z',
        });
      } finally {
        await staging.cleanup();
      }
      expect(ownEntries()).toEqual([]);
      // SyncVault's own folder stays for the next run; the work folder holds nothing else.
      expect(fs.readdirSync(root)).toEqual([stagingWorkDirName()]);
    },
  );

  itPosix('refuses a work folder anyone may write into without the sticky bit', async () => {
    await fsp.mkdir(root);
    // World-writable refuses even when the group is the account's own one,
    // and the world bit alone is enough.
    await fsp.chown(root, OWN_UID, OWN_GID);
    for (const mode of [0o777, 0o707]) {
      await fsp.chmod(root, mode);
      await expect(createPrivateStagingDir(root)).rejects.toMatchObject({
        code: 'BACKUP_STAGING_NOT_PRIVATE',
      });
      expect(fs.readdirSync(root)).toEqual([]);
    }
  });

  itPosix(
    'refuses a GROUP-writable work folder of another group without the sticky bit (S-2)',
    async () => {
      await fsp.mkdir(root);
      await fsp.chmod(root, 0o775);
      const real = fsp.lstat.bind(fsp);
      const canonical = fs.realpathSync(root);
      vi.spyOn(fsp, 'lstat').mockImplementation((async (p: string, opts?: unknown) => {
        const st = await real(p, opts as never);
        if (path.resolve(String(p)) !== canonical) return st;
        const wide = (opts as { bigint?: boolean } | undefined)?.bigint === true;
        const gid = OWN_GID + 1;
        return Object.create(st, { gid: { value: wide ? BigInt(gid) : gid } });
      }) as never);
      await expect(createPrivateStagingDir(root)).rejects.toMatchObject({
        code: 'BACKUP_STAGING_NOT_PRIVATE',
      });
      vi.restoreAllMocks();
      expect(fs.readdirSync(root)).toEqual([]);
    },
  );

  itPosix(
    'accepts an existing 0775 work folder whose group is the account’s own PRIVATE primary group',
    async () => {
      // Ubuntu / Fedora user-private groups: umask 0002, so the user's own
      // folders are 0775 with a group that holds only the user.
      await fsp.mkdir(root);
      await fsp.chown(root, OWN_UID, OWN_GID);
      await fsp.chmod(root, 0o775);
      expect(fs.lstatSync(root).gid).toBe(OWN_GID);
      const staging = await createPrivateStagingDir(root, posixDeps(OWN_GID, false));
      try {
        expect(fs.lstatSync(workDir()).mode & 0o777).toBe(0o700);
        expect(fs.lstatSync(staging.dir).mode & 0o777).toBe(0o700);
      } finally {
        await staging.cleanup();
      }
      // The user's own folder is left as it was found.
      expect(fs.lstatSync(root).mode & 0o777).toBe(0o775);
    },
  );

  itPosix.each([
    ['other accounts share it (SUSE users, macOS staff)', true],
    ['/etc/group and /etc/passwd cannot be read (LDAP / NSS): fail closed', 'unreadable'],
  ] as const)(
    'refuses a 0775 work folder of the own primary group when %s, and says chmod g-w',
    async (_label, shared) => {
      await fsp.mkdir(root);
      await fsp.chown(root, OWN_UID, OWN_GID);
      await fsp.chmod(root, 0o775);
      const failure = createPrivateStagingDir(root, posixDeps(OWN_GID, shared));
      await expect(failure).rejects.toMatchObject({ code: 'BACKUP_STAGING_NOT_PRIVATE' });
      await expect(failure).rejects.toThrow(`chmod g-w "${fs.realpathSync(root)}"`);
      expect(fs.readdirSync(root)).toEqual([]);
    },
  );

  itPosix(
    'creates every missing level 0700 under umask 0002, and the run folder stays 0700',
    async () => {
      const nested = path.join(root, 'ebene-1', 'ebene-2');
      const previous = process.umask(0o002);
      try {
        const work = await prepareStagingWorkRoot(nested);
        for (const dir of [root, path.join(root, 'ebene-1'), nested, work.dir]) {
          expect({ dir, mode: fs.lstatSync(dir).mode & 0o777 }).toEqual({ dir, mode: 0o700 });
        }
        const staging = await createPrivateStagingDir(work);
        try {
          expect(fs.lstatSync(staging.dir).mode & 0o777).toBe(0o700);
        } finally {
          await staging.cleanup();
        }
      } finally {
        process.umask(previous);
      }
    },
  );

  itPosix('accepts a shared work folder with the sticky bit, like /tmp', async () => {
    await fsp.mkdir(root);
    await fsp.chmod(root, 0o1777);
    const staging = await createPrivateStagingDir(root);
    await staging.cleanup();
    expect(ownEntries()).toEqual([]);
  });

  itPosix('tightens its own folder when it was left readable by others', async () => {
    await fsp.mkdir(workDir(), { recursive: true });
    await fsp.chmod(workDir(), 0o755);
    const staging = await createPrivateStagingDir(root);
    await staging.cleanup();
    expect(fs.lstatSync(workDir()).mode & 0o777).toBe(0o700);
  });

  itPosix(
    'refuses its own folder name when it is a link — and writes nothing through it',
    async () => {
      const elsewhere = path.join(tmp, 'elsewhere');
      await fsp.mkdir(elsewhere);
      await fsp.mkdir(root);
      fs.symlinkSync(elsewhere, workDir());
      await expect(createPrivateStagingDir(root)).rejects.toMatchObject({
        code: 'BACKUP_STAGING_NOT_PRIVATE',
      });
      expect(fs.readdirSync(elsewhere)).toEqual([]);
    },
  );

  itPosix('refuses its own folder name when another account owns it', async () => {
    await fsp.mkdir(workDir(), { recursive: true, mode: 0o700 });
    const real = fsp.lstat.bind(fsp);
    const foreign = workDir();
    vi.spyOn(fsp, 'lstat').mockImplementation((async (p: string, opts?: unknown) => {
      const st = await real(p, opts as never);
      if (path.resolve(String(p)) !== fs.realpathSync(foreign)) return st;
      const wide = (opts as { bigint?: boolean } | undefined)?.bigint === true;
      const uid = (process.getuid?.() ?? 0) + 1;
      return Object.create(st, { uid: { value: wide ? BigInt(uid) : uid } });
    }) as never);
    await expect(createPrivateStagingDir(root)).rejects.toMatchObject({
      code: 'BACKUP_STAGING_NOT_PRIVATE',
    });
    vi.restoreAllMocks();
    expect(ownEntries()).toEqual([]);
  });

  itPosix('checks the owner of every folder level it creates', async () => {
    const deep = path.join(root, 'a', 'b');
    const real = fsp.lstat.bind(fsp);
    const intermediate = path.join(root, 'a');
    vi.spyOn(fsp, 'lstat').mockImplementation((async (p: string, opts?: unknown) => {
      const st = await real(p, opts as never);
      if (path.resolve(String(p)) !== intermediate) return st;
      const wide = (opts as { bigint?: boolean } | undefined)?.bigint === true;
      const uid = (process.getuid?.() ?? 0) + 1;
      return Object.create(st, { uid: { value: wide ? BigInt(uid) : uid } });
    }) as never);
    await expect(createPrivateStagingDir(deep)).rejects.toMatchObject({
      code: 'BACKUP_STAGING_NOT_PRIVATE',
    });
    vi.restoreAllMocks();
    // Stopped at the level that failed the check: nothing was created below it.
    expect(fs.existsSync(deep)).toBe(false);
  });

  it('notices when the private folder was replaced while the backup used it', async () => {
    const staging = await createPrivateStagingDir(root);
    await fsp.rename(staging.dir, `${staging.dir}-moved`);
    await fsp.mkdir(staging.dir);
    await expect(staging.assertIntact()).rejects.toMatchObject({
      code: 'BACKUP_STAGING_NOT_PRIVATE',
    });
    await staging.cleanup();
  });

  it('notices when its own folder below the work folder was replaced', async () => {
    const staging = await createPrivateStagingDir(root);
    const own = path.dirname(staging.dir);
    await fsp.rename(own, `${own}-moved`);
    await fsp.mkdir(own);
    await expect(staging.assertIntact()).rejects.toMatchObject({
      code: 'BACKUP_STAGING_NOT_PRIVATE',
    });
  });

  it('tells apart folders whose 64-bit file ids differ only beyond 2^53 (NTFS)', async () => {
    const real = fsp.lstat.bind(fsp);
    let calls = 0;
    let target = '';
    const spy = vi.spyOn(fsp, 'lstat').mockImplementation((async (p: string, opts?: unknown) => {
      const st = await real(p, opts as never);
      if (!path.basename(p).startsWith(PRIVATE_STAGING_PREFIX) || (target && p !== target)) {
        return st;
      }
      target = p;
      const wide = (opts as { bigint?: boolean } | undefined)?.bigint === true;
      // Two ids 2^53 and 2^53+1: identical as doubles, distinct as bigint.
      const ino = calls === 0 ? 2n ** 53n : 2n ** 53n + 1n;
      return Object.create(st, {
        ino: { value: wide ? ino : Number(ino) },
        dev: { value: wide ? 1n : 1 },
      });
    }) as never);
    let staging: Awaited<ReturnType<typeof createPrivateStagingDir>> | undefined;
    try {
      staging = await createPrivateStagingDir(root);
      calls = 1; // from here on the folder reports the neighbouring id
      await expect(staging.assertIntact()).rejects.toMatchObject({
        code: 'BACKUP_STAGING_NOT_PRIVATE',
      });
    } finally {
      spy.mockRestore();
    }
    await staging?.cleanup();
  });

  it('cleanup deletes only the files SyncVault wrote — a foreign file keeps the folder', async () => {
    const staging = await createPrivateStagingDir(root, undefined, { artifactName: 'a.7z' });
    await fsp.writeFile(path.join(staging.dir, 'a.7z'), 'archive');
    await fsp.writeFile(path.join(staging.dir, 'a.7z.tmp'), '7-Zip rewrite');
    await fsp.writeFile(path.join(staging.dir, SEVENZIP_LIST_FILE_NAME), 'list');
    await fsp.writeFile(path.join(staging.dir, 'fremd.txt'), 'not ours');

    await expect(staging.cleanup()).rejects.toMatchObject({ code: 'BACKUP_STAGING_LEFTOVER' });
    expect(fs.readFileSync(path.join(staging.dir, 'fremd.txt'), 'utf8')).toBe('not ours');

    await fsp.unlink(path.join(staging.dir, 'fremd.txt'));
    await staging.cleanup();
    expect(ownEntries()).toEqual([]);
  });

  it('never deletes recursively', async () => {
    const rm = vi.spyOn(fsp, 'rm');
    const staging = await createPrivateStagingDir(root, undefined, { artifactName: 'a.zip' });
    await fsp.writeFile(path.join(staging.dir, 'a.zip'), 'archive');
    await staging.cleanup();
    expect(rm).not.toHaveBeenCalled();
    expect(ownEntries()).toEqual([]);
  });
});

// ── removeOwnFilesAndDir ───────────────────────────────────────────────────

describe('removeOwnFilesAndDir', () => {
  it('deletes the named files and then the empty folder', async () => {
    const dir = path.join(tmp, 'x.7z.tmp');
    await fsp.mkdir(dir);
    await fsp.writeFile(path.join(dir, 'x.7z'), 'a');
    await removeOwnFilesAndDir(dir, ['x.7z', 'x.7z.tmp', PRIVATE_STAGING_MARKER]);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('deletes nothing when the folder holds anything it was not told about', async () => {
    const dir = path.join(tmp, 'x.7z.tmp');
    await fsp.mkdir(path.join(dir, 'sub'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'x.7z'), 'a');
    await expect(removeOwnFilesAndDir(dir, ['x.7z'])).rejects.toMatchObject({
      code: 'BACKUP_STAGING_LEFTOVER',
    });
    expect(fs.readFileSync(path.join(dir, 'x.7z'), 'utf8')).toBe('a');
    expect(fs.existsSync(path.join(dir, 'sub'))).toBe(true);
  });

  it('is a no-op for a folder that is already gone', async () => {
    await expect(removeOwnFilesAndDir(path.join(tmp, 'gone'), ['x'])).resolves.toBeUndefined();
  });
});

// ── Windows ACL commands (CLAUDE.md icacls rules) ──────────────────────────

describe('privateStagingAclCommands', () => {
  const DIR = 'C:\\temp\\SyncVault';

  it('grants by SID, then strips inheritance', () => {
    expect(privateStagingAclCommands(DIR, USER, WIN_ENV)).toEqual([
      {
        file: ICACLS,
        args: [
          DIR,
          '/grant',
          `*${USER}:(OI)(CI)M`,
          `*${SYSTEM}:(OI)(CI)F`,
          `*${ADMINS}:(OI)(CI)F`,
          '/L',
          '/Q',
        ],
      },
      { file: ICACLS, args: [DIR, '/inheritance:r', '/L', '/Q'] },
    ]);
  });

  it('never walks a tree, always acts on a link itself, and grants before it strips', () => {
    const commands = privateStagingAclCommands(DIR, USER, WIN_ENV);
    for (const { args } of commands) {
      expect(args).toContain('/L');
      expect(args).not.toContain('/T');
      // An (OI)(CI) grant and the inheritance strip never share a command.
      if (args.some((a) => a.includes('(OI)(CI)'))) expect(args).not.toContain('/inheritance:r');
    }
    const grantAt = commands.findIndex((c) => c.args.includes('/grant'));
    const stripAt = commands.findIndex((c) => c.args.includes('/inheritance:r'));
    expect(grantAt).toBeGreaterThanOrEqual(0);
    expect(grantAt).toBeLessThan(stripAt);
  });

  it('does not grant LocalSystem twice', () => {
    expect(privateStagingAclCommands(DIR, SYSTEM, WIN_ENV)[0]?.args).toEqual([
      DIR,
      '/grant',
      `*${SYSTEM}:(OI)(CI)F`,
      `*${ADMINS}:(OI)(CI)F`,
      '/L',
      '/Q',
    ]);
  });

  it('refuses anything that is not a SID', () => {
    expect(() => privateStagingAclCommands(DIR, 'Everyone', WIN_ENV)).toThrow(
      StagingNotPrivateError,
    );
  });
});

describe('parseStagingAclProbe', () => {
  it('reads user, owner and every ACE', () => {
    const out = [
      `USER ${USER}`,
      `OWNER ${ADMINS}`,
      `ACE ${SYSTEM} Allow`,
      `ACE ${USERS} Allow`,
      `ACE ${STRANGER} Deny`,
      '',
    ].join('\r\n');
    expect(parseStagingAclProbe(out)).toEqual({
      user: USER,
      owner: ADMINS,
      aces: [
        { sid: SYSTEM, type: 'Allow' },
        { sid: USERS, type: 'Allow' },
        { sid: STRANGER, type: 'Deny' },
      ],
    });
  });

  it('returns null without a user or an owner SID', () => {
    expect(parseStagingAclProbe(`OWNER ${ADMINS}`)).toBeNull();
    expect(parseStagingAclProbe(`USER ${USER}\nOWNER Administratoren`)).toBeNull();
  });
});

// ── Windows orchestration (injected deps) ──────────────────────────────────

function fakeWindows(
  probes: StagingAclProbe[],
  failRun = false,
): StagingDirDeps & { commands: Array<{ file: string; args: string[] }>; probed: string[] } {
  const commands: Array<{ file: string; args: string[] }> = [];
  const probed: string[] = [];
  const queue = [...probes];
  return {
    platform: 'win32',
    env: WIN_ENV,
    commands,
    probed,
    run: async (file, args) => {
      commands.push({ file, args: [...args] });
      if (failRun) throw new Error('icacls exited with 5');
    },
    probeAcl: async (dir) => {
      probed.push(dir);
      const next = queue.shift();
      if (next === undefined) throw new Error(`unexpected probe of ${dir}`);
      return next;
    },
    readFile: (file) => {
      throw new Error(`Windows never reads ${file}`);
    },
  };
}

/** `C:\temp` as Windows creates it: owned by Administrators, Authenticated Users may modify. */
const ROOT_OK: StagingAclProbe = {
  user: USER,
  owner: ADMINS,
  aces: [
    { sid: SYSTEM, type: 'Allow' },
    { sid: ADMINS, type: 'Allow' },
    { sid: 'S-1-5-11', type: 'Allow' },
  ],
};
const INHERITED: StagingAclProbe = {
  user: USER,
  owner: USER,
  aces: [
    { sid: SYSTEM, type: 'Allow' },
    { sid: ADMINS, type: 'Allow' },
    { sid: USERS, type: 'Allow' },
    { sid: USER, type: 'Allow' },
  ],
};
const LOCKED: StagingAclProbe = {
  user: USER,
  owner: USER,
  aces: [
    { sid: USER, type: 'Allow' },
    { sid: SYSTEM, type: 'Allow' },
    { sid: ADMINS, type: 'Allow' },
  ],
};

describe('createPrivateStagingDir — Windows ACL', () => {
  beforeEach(async () => {
    await fsp.mkdir(root);
  });

  const winOwn = (): string => path.join(fs.realpathSync(root), 'SyncVault');

  it('checks the work folder, locks SyncVault below it (grant, strip, check) and creates the run folder there', async () => {
    const deps = fakeWindows([ROOT_OK, INHERITED, LOCKED, LOCKED]);
    const staging = await createPrivateStagingDir(root, deps);
    try {
      expect(path.dirname(staging.dir)).toBe(winOwn());
      expect(deps.commands).toEqual(privateStagingAclCommands(winOwn(), USER, WIN_ENV));
      expect(deps.probed).toEqual([fs.realpathSync(root), winOwn(), winOwn(), staging.dir]);
      // The marker is written AFTER the lockdown, so it inherits it.
      expect(fs.existsSync(path.join(staging.dir, PRIVATE_STAGING_MARKER))).toBe(true);
    } finally {
      await staging.cleanup();
    }
  });

  it('accepts the usual C:\\temp (Authenticated Users may modify) because SyncVault locks its OWN folder', async () => {
    const deps = fakeWindows([ROOT_OK, LOCKED, LOCKED]);
    const staging = await createPrivateStagingDir(root, deps);
    expect(deps.commands).toEqual([]);
    await staging.cleanup();
  });

  it('refuses a work folder owned by another account before creating anything in it', async () => {
    const deps = fakeWindows([{ user: USER, owner: STRANGER, aces: [] }]);
    await expect(createPrivateStagingDir(root, deps)).rejects.toBeInstanceOf(
      StagingNotPrivateError,
    );
    expect(fs.readdirSync(root)).toEqual([]);
    expect(deps.commands).toEqual([]);
  });

  it('refuses a SyncVault folder another account owns — never re-permissions it', async () => {
    await fsp.mkdir(path.join(root, 'SyncVault'));
    const deps = fakeWindows([ROOT_OK, { ...INHERITED, owner: STRANGER }]);
    await expect(createPrivateStagingDir(root, deps)).rejects.toMatchObject({
      code: 'BACKUP_STAGING_NOT_PRIVATE',
    });
    expect(deps.commands).toEqual([]);
    expect(ownEntries(path.join(root, 'SyncVault'))).toEqual([]);
  });

  it('refuses when others still have access to the SyncVault folder afterwards', async () => {
    const deps = fakeWindows([ROOT_OK, INHERITED, INHERITED]);
    await expect(createPrivateStagingDir(root, deps)).rejects.toMatchObject({
      code: 'BACKUP_STAGING_NOT_PRIVATE',
    });
    expect(ownEntries(path.join(root, 'SyncVault'))).toEqual([]);
  });

  it('refuses when icacls fails', async () => {
    const deps = fakeWindows([ROOT_OK, INHERITED], true);
    await expect(createPrivateStagingDir(root, deps)).rejects.toMatchObject({
      code: 'BACKUP_STAGING_NOT_PRIVATE',
    });
    expect(deps.commands).toHaveLength(1);
    expect(ownEntries(path.join(root, 'SyncVault'))).toEqual([]);
  });

  it('refuses and removes a run folder another account owns', async () => {
    const deps = fakeWindows([ROOT_OK, LOCKED, { ...LOCKED, owner: STRANGER }]);
    await expect(createPrivateStagingDir(root, deps)).rejects.toMatchObject({
      code: 'BACKUP_STAGING_NOT_PRIVATE',
    });
    expect(ownEntries(path.join(root, 'SyncVault'))).toEqual([]);
  });

  it('checks the owner of the work folder right after creating it', async () => {
    const missing = path.join(root, 'neu');
    const deps = fakeWindows([{ user: USER, owner: STRANGER, aces: [] }]);
    await expect(createPrivateStagingDir(missing, deps)).rejects.toMatchObject({
      code: 'BACKUP_STAGING_NOT_PRIVATE',
    });
    expect(deps.probed).toEqual([missing]);
  });
});

// ── Orphan sweep (§C.2 step 9) ─────────────────────────────────────────────

describe('sweepOrphanPrivateStagingDirs', () => {
  const ours = (pid: number, createdAt: Date, artifact = 'half.7z'): Record<string, unknown> => ({
    tool: 'SyncVault',
    purpose: 'private-staging',
    version: 1,
    pid,
    createdAt: createdAt.toISOString(),
    artifact,
  });

  /** A run folder inside SyncVault's own folder, as a killed run leaves it. */
  async function plant(
    name: string,
    marker: Record<string, unknown> | null,
    files: string[] = ['half.7z'],
  ): Promise<string> {
    const dir = path.join(workDir(), name);
    await fsp.mkdir(dir, { recursive: true });
    if (marker !== null) {
      await fsp.writeFile(path.join(dir, PRIVATE_STAGING_MARKER), JSON.stringify(marker));
    }
    for (const file of files) await fsp.writeFile(path.join(dir, file), 'partial');
    return dir;
  }

  beforeEach(async () => {
    if (process.platform === 'win32') return;
    // SyncVault's own folder, created and locked the way a run does it.
    await prepareStagingWorkRoot(root);
  });

  itPosix('removes a marked folder whose process is gone — its own files, by name', async () => {
    const orphan = await plant(`${PRIVATE_STAGING_PREFIX}killed`, ours(DEAD_PID, new Date()), [
      'half.7z',
      'half.7z.tmp',
      SEVENZIP_LIST_FILE_NAME,
    ]);
    expect(await sweepOrphanPrivateStagingDirs(root)).toEqual([
      path.join(fs.realpathSync(workDir()), path.basename(orphan)),
    ]);
    expect(fs.existsSync(orphan)).toBe(false);
  });

  itPosix('removes a leftover of THIS process that is not a live run', async () => {
    const orphan = await plant(`${PRIVATE_STAGING_PREFIX}mine`, ours(process.pid, new Date()));
    await sweepOrphanPrivateStagingDirs(root);
    expect(fs.existsSync(orphan)).toBe(false);
  });

  itPosix('keeps the folder of another LIVE process however old it is', async () => {
    // `process.ppid` is alive while this test runs. A >24 h backup to a NAS
    // must not lose its work folder to a concurrent run's sweep.
    const other = await plant(`${PRIVATE_STAGING_PREFIX}other`, ours(process.ppid, new Date(0)));
    await sweepOrphanPrivateStagingDirs(root, { now: Date.now() + 30 * DAY });
    expect(fs.existsSync(path.join(other, 'half.7z'))).toBe(true);
  });

  itPosix('leaves a marked folder that holds a file SyncVault did not write', async () => {
    const odd = await plant(`${PRIVATE_STAGING_PREFIX}odd`, ours(DEAD_PID, new Date(0)), [
      'half.7z',
      'fremd.txt',
    ]);
    expect(await sweepOrphanPrivateStagingDirs(root)).toEqual([]);
    expect(fs.existsSync(path.join(odd, 'half.7z'))).toBe(true);
    expect(fs.existsSync(path.join(odd, 'fremd.txt'))).toBe(true);
  });

  itPosix('refuses an artifact name in the marker that is not a plain archive name', async () => {
    const victim = path.join(tmp, 'victim.7z');
    await fsp.writeFile(victim, 'not ours');
    const forged = await plant(
      `${PRIVATE_STAGING_PREFIX}forged`,
      ours(DEAD_PID, new Date(0), `..${path.sep}..${path.sep}..${path.sep}victim.7z`),
      [],
    );
    await sweepOrphanPrivateStagingDirs(root);
    expect(fs.readFileSync(victim, 'utf8')).toBe('not ours');
    expect(fs.existsSync(forged)).toBe(true);
  });

  itPosix('skips a folder owned by another account', async () => {
    const foreign = await plant(`${PRIVATE_STAGING_PREFIX}foreign`, ours(DEAD_PID, new Date(0)));
    const real = fsp.lstat.bind(fsp);
    vi.spyOn(fsp, 'lstat').mockImplementation((async (p: string, opts?: unknown) => {
      const st = await real(p, opts as never);
      if (path.basename(String(p)) !== path.basename(foreign)) return st;
      return Object.create(st, { uid: { value: (process.getuid?.() ?? 0) + 1 } });
    }) as never);
    expect(await sweepOrphanPrivateStagingDirs(root)).toEqual([]);
    vi.restoreAllMocks();
    expect(fs.existsSync(path.join(foreign, 'half.7z'))).toBe(true);
  });

  itPosix('sweeps nothing in a work folder others may write into (S-1)', async () => {
    const orphan = await plant(`${PRIVATE_STAGING_PREFIX}killed`, ours(DEAD_PID, new Date(0)));
    await fsp.chmod(root, 0o777);
    expect(await sweepOrphanPrivateStagingDirs(root)).toEqual([]);
    expect(fs.existsSync(path.join(orphan, 'half.7z'))).toBe(true);
  });

  itPosix('sweeps in a 0775 work folder of the account’s own PRIVATE primary group', async () => {
    const orphan = await plant(`${PRIVATE_STAGING_PREFIX}killed`, ours(DEAD_PID, new Date(0)));
    await fsp.chown(root, OWN_UID, OWN_GID);
    await fsp.chmod(root, 0o775);
    await sweepOrphanPrivateStagingDirs(root, { deps: posixDeps(OWN_GID, false) });
    expect(fs.existsSync(orphan)).toBe(false);
  });

  itPosix('sweeps nothing in a 0775 work folder whose own primary group is shared', async () => {
    const orphan = await plant(`${PRIVATE_STAGING_PREFIX}killed`, ours(DEAD_PID, new Date(0)));
    await fsp.chown(root, OWN_UID, OWN_GID);
    await fsp.chmod(root, 0o775);
    expect(await sweepOrphanPrivateStagingDirs(root, { deps: posixDeps(OWN_GID, true) })).toEqual(
      [],
    );
    expect(fs.existsSync(path.join(orphan, 'half.7z'))).toBe(true);
  });

  itPosix('sweeps nothing in a SyncVault folder that is not private to this account', async () => {
    const orphan = await plant(`${PRIVATE_STAGING_PREFIX}killed`, ours(DEAD_PID, new Date(0)));
    await fsp.chmod(workDir(), 0o777);
    expect(await sweepOrphanPrivateStagingDirs(root)).toEqual([]);
    expect(fs.existsSync(path.join(orphan, 'half.7z'))).toBe(true);
  });

  itPosix('never sweeps the work folder itself, only SyncVault’s own folder below it', async () => {
    const outside = path.join(root, `${PRIVATE_STAGING_PREFIX}outside`);
    await fsp.mkdir(outside);
    await fsp.writeFile(
      path.join(outside, PRIVATE_STAGING_MARKER),
      JSON.stringify(ours(DEAD_PID, new Date(0))),
    );
    await fsp.writeFile(path.join(outside, 'half.7z'), 'user data');
    await sweepOrphanPrivateStagingDirs(root, { now: Date.now() + 2 * DAY });
    expect(fs.existsSync(path.join(outside, 'half.7z'))).toBe(true);
  });

  itPosix('never deletes an unmarked folder that has content — it is not ours', async () => {
    const mine = await plant(`${PRIVATE_STAGING_PREFIX}Rechnungen`, null);
    await sweepOrphanPrivateStagingDirs(root, { now: Date.now() + 2 * DAY });
    expect(fs.existsSync(path.join(mine, 'half.7z'))).toBe(true);
  });

  itPosix('treats a marker of another purpose, or without a pid, as unmarked', async () => {
    const foreign = await plant(`${PRIVATE_STAGING_PREFIX}artifact`, {
      ...ours(DEAD_PID, new Date(0)),
      purpose: 'artifact-staging',
    });
    const nopid = await plant(`${PRIVATE_STAGING_PREFIX}nopid`, {
      ...ours(DEAD_PID, new Date(0)),
      pid: 'x',
    });
    await sweepOrphanPrivateStagingDirs(root, { now: Date.now() + 2 * DAY });
    expect(fs.existsSync(path.join(foreign, 'half.7z'))).toBe(true);
    expect(fs.existsSync(path.join(nopid, 'half.7z'))).toBe(true);
  });

  itPosix('removes an unmarked EMPTY folder only once it is stale', async () => {
    const shell = await plant(`${PRIVATE_STAGING_PREFIX}shell`, null, []);
    await sweepOrphanPrivateStagingDirs(root);
    expect(fs.existsSync(shell)).toBe(true);
    await sweepOrphanPrivateStagingDirs(root, { now: Date.now() + 2 * DAY });
    expect(fs.existsSync(shell)).toBe(false);
  });

  itPosix('keeps the folder of a run in progress in this process', async () => {
    const live = await createPrivateStagingDir(root);
    await sweepOrphanPrivateStagingDirs(root, { now: Date.now() + 2 * DAY });
    expect(fs.existsSync(live.dir)).toBe(true);
    await live.cleanup();
  });

  itPosix('does not follow a link that carries the prefix', async () => {
    const target = path.join(tmp, 'elsewhere');
    await fsp.mkdir(target);
    await fsp.writeFile(
      path.join(target, PRIVATE_STAGING_MARKER),
      JSON.stringify(ours(DEAD_PID, new Date(0))),
    );
    await fsp.writeFile(path.join(target, 'half.7z'), 'partial');
    fs.symlinkSync(target, path.join(workDir(), `${PRIVATE_STAGING_PREFIX}link`));
    await sweepOrphanPrivateStagingDirs(root, { now: Date.now() + 2 * DAY });
    expect(fs.existsSync(path.join(target, 'half.7z'))).toBe(true);
  });

  it('does nothing when the work folder does not exist yet', async () => {
    expect(await sweepOrphanPrivateStagingDirs(path.join(tmp, 'missing'))).toEqual([]);
  });

  it('Windows: sweeps only entries whose owner is this account, SYSTEM or Administrators', async () => {
    const winRoot = path.join(tmp, 'winroot');
    const own = path.join(winRoot, 'SyncVault');
    await fsp.mkdir(own, { recursive: true });
    const mine = path.join(own, `${PRIVATE_STAGING_PREFIX}mine`);
    const theirs = path.join(own, `${PRIVATE_STAGING_PREFIX}theirs`);
    for (const dir of [mine, theirs]) {
      await fsp.mkdir(dir);
      await fsp.writeFile(
        path.join(dir, PRIVATE_STAGING_MARKER),
        JSON.stringify(ours(DEAD_PID, new Date(0))),
      );
      await fsp.writeFile(path.join(dir, 'half.7z'), 'partial');
    }
    const byDir = new Map<string, StagingAclProbe>([
      [fs.realpathSync(winRoot), ROOT_OK],
      [fs.realpathSync(own), LOCKED],
      [fs.realpathSync(mine), LOCKED],
      [fs.realpathSync(theirs), { ...LOCKED, owner: STRANGER }],
    ]);
    const deps: StagingDirDeps = {
      platform: 'win32',
      env: WIN_ENV,
      run: async () => {
        throw new Error('the sweep never re-permissions anything');
      },
      probeAcl: async (dir) => {
        const probe = byDir.get(dir);
        if (probe === undefined) throw new Error(`unexpected probe of ${dir}`);
        return probe;
      },
      readFile: (file) => {
        throw new Error(`Windows never reads ${file}`);
      },
    };
    const removed = await sweepOrphanPrivateStagingDirs(winRoot, { deps });
    expect(removed).toEqual([fs.realpathSync(own) + path.sep + path.basename(mine)]);
    expect(fs.existsSync(path.join(theirs, 'half.7z'))).toBe(true);
  });
});
