// packages/core/src/workflow/operations/backup-staging-dir.spec.ts
// ---------------------------------------------------------------------------
// SyncVault — private work folder per run (0.10.4 §C.2 steps 1 and 9)
// ---------------------------------------------------------------------------
// The Windows ACL path runs on any host through injected deps: what matters
// there is WHICH commands run in WHICH order and what is checked between
// them. The POSIX path runs for real.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createPrivateStagingDir,
  parseStagingAclProbe,
  PRIVATE_STAGING_MARKER,
  PRIVATE_STAGING_PREFIX,
  privateStagingAclCommands,
  StagingNotPrivateError,
  sweepOrphanPrivateStagingDirs,
  type StagingAclProbe,
  type StagingDirDeps,
} from './backup-staging.js';

const itPosix = process.platform === 'win32' ? it.skip : it;

const USER = 'S-1-5-21-1111-2222-3333-1001';
const STRANGER = 'S-1-5-21-1111-2222-3333-1002';
const SYSTEM = 'S-1-5-18';
const ADMINS = 'S-1-5-32-544';
const USERS = 'S-1-5-32-545';
const ICACLS = 'C:\\Windows\\System32\\icacls.exe';
const WIN_ENV = { SystemRoot: 'C:\\Windows' };
const DAY = 24 * 60 * 60 * 1000;

let tmp: string;
let root: string;

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'sv-private-'));
  root = path.join(tmp, 'arbeitsordner');
});

afterEach(async () => {
  await fsp.chmod(root, 0o755).catch(() => undefined);
  await fsp.rm(tmp, { recursive: true, force: true });
});

function ownEntries(): string[] {
  return fs.existsSync(root)
    ? fs.readdirSync(root).filter((n) => n.startsWith(PRIVATE_STAGING_PREFIX))
    : [];
}

// ── POSIX ──────────────────────────────────────────────────────────────────

describe('createPrivateStagingDir — POSIX', () => {
  itPosix(
    'creates SyncVault-<random> below the work folder, mode 0700, with an owner marker',
    async () => {
      const staging = await createPrivateStagingDir(root);
      try {
        expect(path.dirname(staging.dir)).toBe(fs.realpathSync(root));
        expect(path.basename(staging.dir).startsWith(PRIVATE_STAGING_PREFIX)).toBe(true);
        const st = fs.lstatSync(staging.dir);
        expect(st.isSymbolicLink()).toBe(false);
        expect(st.isDirectory()).toBe(true);
        expect(st.mode & 0o777).toBe(0o700);
        const marker: unknown = JSON.parse(
          fs.readFileSync(path.join(staging.dir, PRIVATE_STAGING_MARKER), 'utf8'),
        );
        expect(marker).toMatchObject({
          tool: 'SyncVault',
          purpose: 'private-staging',
          pid: process.pid,
        });
      } finally {
        await staging.cleanup();
      }
      expect(ownEntries()).toEqual([]);
      expect(fs.existsSync(root)).toBe(true);
    },
  );

  itPosix('refuses a work folder anyone may write into without the sticky bit', async () => {
    await fsp.mkdir(root);
    await fsp.chmod(root, 0o777);
    await expect(createPrivateStagingDir(root)).rejects.toMatchObject({
      code: 'BACKUP_STAGING_NOT_PRIVATE',
    });
    expect(ownEntries()).toEqual([]);
  });

  itPosix('accepts a shared work folder with the sticky bit, like /tmp', async () => {
    await fsp.mkdir(root);
    await fsp.chmod(root, 0o1777);
    const staging = await createPrivateStagingDir(root);
    await staging.cleanup();
    expect(ownEntries()).toEqual([]);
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

  it('tells apart folders whose 64-bit file ids differ only beyond 2^53 (NTFS)', async () => {
    const real = fsp.lstat.bind(fsp);
    let calls = 0;
    let target = '';
    const spy = vi.spyOn(fsp, 'lstat').mockImplementation((async (p: string, opts?: unknown) => {
      const st = await real(p, opts as never);
      if (!p.includes(PRIVATE_STAGING_PREFIX) || (target && p !== target)) return st;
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
});

// ── Windows ACL commands (CLAUDE.md icacls rules) ──────────────────────────

describe('privateStagingAclCommands', () => {
  const DIR = 'C:\\temp\\SyncVault-abc123';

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
  };
}

const ROOT_OK: StagingAclProbe = { user: USER, owner: ADMINS, aces: [] };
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
  it('checks the work folder, then grants, strips inheritance and checks again', async () => {
    const deps = fakeWindows([ROOT_OK, INHERITED, LOCKED]);
    const staging = await createPrivateStagingDir(root, deps);
    try {
      expect(deps.commands).toEqual(privateStagingAclCommands(staging.dir, USER, WIN_ENV));
      expect(deps.probed).toEqual([fs.realpathSync(root), staging.dir, staging.dir]);
      // The marker is written AFTER the lockdown, so it inherits it.
      expect(fs.existsSync(path.join(staging.dir, PRIVATE_STAGING_MARKER))).toBe(true);
    } finally {
      await staging.cleanup();
    }
  });

  it('leaves an already private folder alone (the service default below its data dir)', async () => {
    const deps = fakeWindows([ROOT_OK, LOCKED]);
    const staging = await createPrivateStagingDir(root, deps);
    expect(deps.commands).toEqual([]);
    await staging.cleanup();
  });

  it('refuses a work folder owned by another account before creating anything in it', async () => {
    const deps = fakeWindows([{ user: USER, owner: STRANGER, aces: [] }]);
    await expect(createPrivateStagingDir(root, deps)).rejects.toBeInstanceOf(
      StagingNotPrivateError,
    );
    expect(ownEntries()).toEqual([]);
    expect(deps.commands).toEqual([]);
  });

  it('refuses and removes a private folder owned by another account', async () => {
    const deps = fakeWindows([ROOT_OK, { ...INHERITED, owner: STRANGER }]);
    await expect(createPrivateStagingDir(root, deps)).rejects.toMatchObject({
      code: 'BACKUP_STAGING_NOT_PRIVATE',
    });
    expect(deps.commands).toEqual([]);
    expect(ownEntries()).toEqual([]);
  });

  it('refuses and removes the folder when others still have access afterwards', async () => {
    const deps = fakeWindows([ROOT_OK, INHERITED, INHERITED]);
    await expect(createPrivateStagingDir(root, deps)).rejects.toMatchObject({
      code: 'BACKUP_STAGING_NOT_PRIVATE',
    });
    expect(ownEntries()).toEqual([]);
  });

  it('refuses and removes the folder when icacls fails', async () => {
    const deps = fakeWindows([ROOT_OK, INHERITED], true);
    await expect(createPrivateStagingDir(root, deps)).rejects.toMatchObject({
      code: 'BACKUP_STAGING_NOT_PRIVATE',
    });
    expect(deps.commands).toHaveLength(1);
    expect(ownEntries()).toEqual([]);
  });
});

// ── Orphan sweep (§C.2 step 9) ─────────────────────────────────────────────

describe('sweepOrphanPrivateStagingDirs', () => {
  async function plant(
    name: string,
    marker: Record<string, unknown> | null,
    withContent = true,
  ): Promise<string> {
    const dir = path.join(root, name);
    await fsp.mkdir(dir, { recursive: true });
    if (marker !== null) {
      await fsp.writeFile(path.join(dir, PRIVATE_STAGING_MARKER), JSON.stringify(marker));
    }
    if (withContent) await fsp.writeFile(path.join(dir, 'half.7z'), 'partial');
    return dir;
  }
  const ours = (pid: number, createdAt: Date): Record<string, unknown> => ({
    tool: 'SyncVault',
    purpose: 'private-staging',
    version: 1,
    pid,
    createdAt: createdAt.toISOString(),
  });

  it('removes a marked folder whose run is gone', async () => {
    const orphan = await plant(`${PRIVATE_STAGING_PREFIX}killed`, ours(process.pid, new Date()));
    expect(await sweepOrphanPrivateStagingDirs(root)).toEqual([
      path.join(fs.realpathSync(root), path.basename(orphan)),
    ]);
    expect(fs.existsSync(orphan)).toBe(false);
  });

  it('keeps a fresh folder of another live process, and removes it once stale', async () => {
    const other = await plant(`${PRIVATE_STAGING_PREFIX}other`, ours(process.ppid, new Date()));
    await sweepOrphanPrivateStagingDirs(root);
    expect(fs.existsSync(other)).toBe(true);
    await sweepOrphanPrivateStagingDirs(root, { now: Date.now() + 2 * DAY });
    expect(fs.existsSync(other)).toBe(false);
  });

  it('never deletes an unmarked folder that has content — it is not ours', async () => {
    const mine = await plant(`${PRIVATE_STAGING_PREFIX}Rechnungen`, null);
    await sweepOrphanPrivateStagingDirs(root, { now: Date.now() + 2 * DAY });
    expect(fs.existsSync(path.join(mine, 'half.7z'))).toBe(true);
  });

  it('treats a marker of another purpose as unmarked', async () => {
    const foreign = await plant(`${PRIVATE_STAGING_PREFIX}artifact`, {
      ...ours(process.pid, new Date(0)),
      purpose: 'artifact-staging',
    });
    await sweepOrphanPrivateStagingDirs(root, { now: Date.now() + 2 * DAY });
    expect(fs.existsSync(foreign)).toBe(true);
  });

  it('removes an unmarked EMPTY folder only once it is stale', async () => {
    const shell = await plant(`${PRIVATE_STAGING_PREFIX}shell`, null, false);
    await sweepOrphanPrivateStagingDirs(root);
    expect(fs.existsSync(shell)).toBe(true);
    await sweepOrphanPrivateStagingDirs(root, { now: Date.now() + 2 * DAY });
    expect(fs.existsSync(shell)).toBe(false);
  });

  it('keeps the folder of a run in progress in this process', async () => {
    const live = await createPrivateStagingDir(root);
    await sweepOrphanPrivateStagingDirs(root, { now: Date.now() + 2 * DAY });
    expect(fs.existsSync(live.dir)).toBe(true);
    await live.cleanup();
  });

  itPosix('does not follow a link that carries the prefix', async () => {
    const target = await plant('elsewhere', ours(process.pid, new Date(0)));
    fs.symlinkSync(target, path.join(root, `${PRIVATE_STAGING_PREFIX}link`));
    await sweepOrphanPrivateStagingDirs(root, { now: Date.now() + 2 * DAY });
    expect(fs.existsSync(path.join(target, 'half.7z'))).toBe(true);
  });

  it('does nothing when the work folder does not exist yet', async () => {
    expect(await sweepOrphanPrivateStagingDirs(path.join(tmp, 'missing'))).toEqual([]);
  });
});
