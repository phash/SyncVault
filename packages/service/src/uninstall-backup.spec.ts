// ---------------------------------------------------------------------------
// Review 2026-11-12 #115 (owner decision): the uninstaller copied the app's
// database — SMTP password and service token in plain text — onto the
// Desktop, often a OneDrive folder, and left it there. The copy now goes to
// `%ProgramData%\SyncVault-backup\<timestamp>`, administrators only, with
// every sensitive setting removed by the same scrub as a config snapshot.
// ---------------------------------------------------------------------------
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import Database from 'better-sqlite3';
import { ConfigBackupService, createConsoleLogger, createDatabase } from '@syncvault/core';
import type { AdminOnlyDirDeps } from './pairing.js';
import type { AclReport } from './windows-acl.js';
import {
  UNINSTALL_BACKUP_ROOT_NAME,
  runUninstallBackup,
  scrubbedUninstallSnapshot,
  serviceDataDirFromWinswXml,
  uninstallBackupSources,
  type UninstallBackupDeps,
} from './uninstall-backup.js';
import { SENSITIVE_KEYS } from './settings-keys.js';

const logger = createConsoleLogger('uninstall-backup-spec');

const LOCKED: AclReport = {
  owner: 'S-1-5-32-544',
  protected: true,
  aces: [
    { sid: 'S-1-5-18', type: 'Allow' },
    { sid: 'S-1-5-32-544', type: 'Allow' },
  ],
};

const SECRETS = ['TOKEN-SECRET-0001', 'SMTP-SECRET-0002', 'CLIENT-SECRET-0004'];

function seedDb(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const db = createDatabase(join(dir, 'syncvault.db'));
  try {
    const set = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
    set.run('auth_token', 'TOKEN-SECRET-0001');
    set.run('auth_clients', '[{"id":"c","hash":"CLIENT-SECRET-0004"}]');
    set.run('smtp_pass', 'SMTP-SECRET-0002');
    set.run('smtp_host', 'smtp.example.com');
  } finally {
    db.close();
  }
}

/** Every file below `dir`, recursively. */
function filesBelow(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesBelow(join(dir, e.name)) : [join(dir, e.name)],
  );
}

describe('runUninstallBackup (#115)', () => {
  let base: string;
  let root: string;
  let target: string;
  let calls: string[];

  /**
   * Real filesystem and the real scrub; only the Windows ACL calls are
   * stood in. `createProtected` records the call and makes the folder, like
   * [IO.Directory]::CreateDirectory(path, acl) does.
   */
  function deps(over: Partial<AdminOnlyDirDeps> = {}): UninstallBackupDeps {
    return {
      dir: {
        exists: existsSync,
        createProtected: (p) => {
          calls.push(`create ${p}`);
          mkdirSync(p);
        },
        reapplyAcl: (p) => calls.push(`acl ${p}`),
        isLink: () => false,
        realpath: (p) => path.win32.resolve(p),
        securityOf: () => LOCKED,
        ...over,
      },
      fileExists: existsSync,
      copyFile: (from, to) => copyFile(from, to, fsConstants.COPYFILE_EXCL),
      mkdir: async (p) => {
        await mkdir(p);
      },
      rm: (p) => rm(p, { recursive: true, force: true }),
      snapshot: (input) => scrubbedUninstallSnapshot({ ...input, logger }),
    };
  }

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'svault-uninstall-'));
    root = join(base, 'ProgramData', UNINSTALL_BACKUP_ROOT_NAME);
    mkdirSync(join(base, 'ProgramData'));
    target = join(root, '2026-11-13_09-30-12');
    calls = [];
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('creates nothing when there is no database to back up', async () => {
    const res = await runUninstallBackup(
      {
        target,
        sources: [{ label: 'app', dataDir: join(base, 'none') }],
        appVersion: '0.10.8',
      },
      deps(),
    );
    expect(res.outcome).toBe('nothing');
    expect(existsSync(root)).toBe(false);
    expect(calls).toEqual([]);
  });

  it('writes a scrubbed, restorable copy of each database into an admin-only folder', async () => {
    seedDb(join(base, 'user', '@syncvault', 'app'));
    seedDb(join(base, 'machine', 'SyncVault'));
    const res = await runUninstallBackup(
      {
        target,
        sources: [
          { label: 'app', dataDir: join(base, 'user', '@syncvault', 'app') },
          { label: 'legacy-SyncVault', dataDir: join(base, 'user', 'SyncVault') },
          { label: 'service', dataDir: join(base, 'machine', 'SyncVault') },
        ],
        appVersion: '0.10.8',
      },
      deps(),
    );
    expect(res.errors).toEqual([]);
    expect(res.outcome).toBe('done');
    expect(res.copies.map((c) => c.label)).toEqual(['app', 'service']);

    // Root and the timestamp folder are created WITH their protected ACL,
    // before anything is written into them.
    expect(calls).toEqual([`create ${root}`, `create ${target}`]);

    for (const copy of res.copies) {
      expect(copy.backupDir.startsWith(join(target, copy.label) + path.sep)).toBe(true);
      const dbFile = join(copy.backupDir, 'syncvault.db');
      const bytes = readFileSync(dbFile);
      for (const secret of SECRETS) expect(bytes.includes(Buffer.from(secret))).toBe(false);
      const db = new Database(dbFile, { readonly: true });
      try {
        const keys = (db.prepare('SELECT key FROM settings').all() as { key: string }[]).map(
          (r) => r.key,
        );
        for (const key of SENSITIVE_KEYS) expect(keys).not.toContain(key);
        expect(keys).toContain('smtp_host');
      } finally {
        db.close();
      }
      // `syncvault restore <folder>` takes it: the newest restorable backup
      // below the label folder is this one.
      expect(ConfigBackupService.newestRestorableBackup(join(target, copy.label))?.backupDir).toBe(
        copy.backupDir,
      );
    }

    // Nothing unscrubbed is left anywhere below the target: no raw source
    // copy, no staging folder, no -wal carrying old pages. Not even the key
    // names — the VM gate (.win-test/upgrade-checks.ps1) greps for them.
    for (const file of filesBelow(target)) {
      const bytes = readFileSync(file);
      for (const secret of [...SECRETS, 'auth_token', 'auth_clients', 'smtp_pass']) {
        expect(bytes.includes(Buffer.from(secret)), `${file} holds ${secret}`).toBe(false);
      }
    }
    expect(readdirSync(target).sort()).toEqual(['app', 'service']);

    // The live databases are untouched.
    const live = new Database(join(base, 'user', '@syncvault', 'app', 'syncvault.db'), {
      readonly: true,
    });
    try {
      expect(live.prepare(`SELECT value FROM settings WHERE key = 'smtp_pass'`).get()).toEqual({
        value: 'SMTP-SECRET-0002',
      });
    } finally {
      live.close();
    }
  });

  it('carries the rows still in the -wal into the copy', async () => {
    const dir = join(base, 'user', '@syncvault', 'app');
    seedDb(dir);
    // A writer that never checkpointed: its last row lives in the -wal only.
    const writer = createDatabase(join(dir, 'syncvault.db'));
    writer.pragma('wal_autocheckpoint = 0');
    writer.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('k', 'v');
    try {
      expect(existsSync(join(dir, 'syncvault.db-wal'))).toBe(true);
      const res = await runUninstallBackup(
        { target, sources: [{ label: 'app', dataDir: dir }], appVersion: '0.10.8' },
        deps(),
      );
      expect(res.outcome).toBe('done');
      const copy = new Database(join(res.copies[0]?.backupDir ?? '', 'syncvault.db'), {
        readonly: true,
      });
      try {
        expect(copy.prepare(`SELECT value FROM settings WHERE key = 'k'`).get()).toEqual({
          value: 'v',
        });
      } finally {
        copy.close();
      }
    } finally {
      writer.close();
    }
  });

  it('never writes into a backup root a standard user owns or that is a link', async () => {
    seedDb(join(base, 'user'));
    const sources = [{ label: 'app' as const, dataDir: join(base, 'user') }];
    const userOwned = await runUninstallBackup(
      { target, sources, appVersion: '0.10.8' },
      deps({ securityOf: () => ({ ...LOCKED, owner: 'S-1-5-21-1-2-3-1001' }) }),
    );
    // Review 2026-11-12 #163: its own outcome, so the uninstaller can say why.
    expect(userOwned.outcome).toBe('target-foreign');
    expect(existsSync(target)).toBe(false);

    rmSync(root, { recursive: true, force: true });
    const linked = await runUninstallBackup(
      { target, sources, appVersion: '0.10.8' },
      deps({ isLink: (p) => p === root }),
    );
    expect(linked.outcome).toBe('failed');
    expect(existsSync(target)).toBe(false);
  });

  it('never reuses an existing timestamp folder', async () => {
    seedDb(join(base, 'user'));
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'planted'), 'x');
    const res = await runUninstallBackup(
      { target, sources: [{ label: 'app', dataDir: join(base, 'user') }], appVersion: '0.10.8' },
      deps(),
    );
    expect(res.outcome).toBe('failed');
    expect(readdirSync(target)).toEqual(['planted']);
  });

  it('refuses a target that is not a folder directly below SyncVault-backup', async () => {
    seedDb(join(base, 'user'));
    for (const bad of [
      join(base, 'Desktop', 'SyncVault-Backup-x'),
      join(root, 'a', 'b'),
      join(root, '..', 'x'),
      'relative\\SyncVault-backup\\x',
      '',
    ]) {
      const res = await runUninstallBackup(
        { target: bad, sources: [{ label: 'app', dataDir: join(base, 'user') }], appVersion: '1' },
        deps(),
      );
      expect(res.outcome, bad).toBe('failed');
    }
    expect(calls).toEqual([]);
  });

  it('reports a database it could not copy, keeps the others, and leaves nothing unscrubbed', async () => {
    seedDb(join(base, 'good'));
    mkdirSync(join(base, 'bad'));
    writeFileSync(join(base, 'bad', 'syncvault.db'), 'SMTP-SECRET-0002 but not a database');
    const res = await runUninstallBackup(
      {
        target,
        sources: [
          { label: 'app', dataDir: join(base, 'bad') },
          { label: 'service', dataDir: join(base, 'good') },
        ],
        appVersion: '0.10.8',
      },
      deps(),
    );
    expect(res.outcome).toBe('partial');
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0]).toMatch(/^app: /);
    expect(res.copies.map((c) => c.label)).toEqual(['service']);
    for (const file of filesBelow(target)) {
      expect(readFileSync(file).includes(Buffer.from('SMTP-SECRET-0002')), file).toBe(false);
    }
  });
});

describe('uninstallBackupSources (#115)', () => {
  it('reads the per-user folders from the uninstaller and the service folder from its XML first', () => {
    expect(
      uninstallBackupSources({
        env: {
          SV_UNINSTALL_APP_DIR: 'C:\\Users\\u\\AppData\\Roaming\\@syncvault\\app',
          SV_UNINSTALL_LEGACY_DIR: 'C:\\Users\\u\\AppData\\Roaming\\SyncVault',
          SV_UNINSTALL_MACHINE_DIR: 'C:\\ProgramData',
        },
        installedServiceDataDir: 'D:\\SvData',
      }),
    ).toEqual([
      { label: 'app', dataDir: 'C:\\Users\\u\\AppData\\Roaming\\@syncvault\\app' },
      { label: 'legacy-SyncVault', dataDir: 'C:\\Users\\u\\AppData\\Roaming\\SyncVault' },
      { label: 'service', dataDir: 'D:\\SvData' },
    ]);
  });

  it('falls back to the known-folder ProgramData the uninstaller passes, never the user environment', () => {
    expect(
      uninstallBackupSources({
        env: { SV_UNINSTALL_MACHINE_DIR: 'C:\\ProgramData', ProgramData: 'C:\\Users\\u\\evil' },
        installedServiceDataDir: null,
      }),
    ).toEqual([{ label: 'service', dataDir: 'C:\\ProgramData\\SyncVault' }]);
  });

  // Follow-up of #207: the default service install writes NO
  // SYNCVAULT_DATA_DIR entry. Reading the XML used to fall back to the
  // elevated uninstaller's inherited ProgramData environment right there, so
  // the known-folder value the uninstaller passes was never used.
  it('an XML without a SYNCVAULT_DATA_DIR entry names no folder; the known-folder ProgramData wins', () => {
    const xml =
      '<service><id>syncvault.exe</id><env name="SYNCVAULT_RESOURCES_DIR" value="C:\\x"/></service>';
    expect(serviceDataDirFromWinswXml(xml)).toBeNull();
    expect(
      uninstallBackupSources({
        env: { SV_UNINSTALL_MACHINE_DIR: 'C:\\ProgramData', ProgramData: 'C:\\Users\\u\\evil' },
        installedServiceDataDir: serviceDataDirFromWinswXml(xml),
      }),
    ).toEqual([{ label: 'service', dataDir: 'C:\\ProgramData\\SyncVault' }]);
  });

  it('an explicit SYNCVAULT_DATA_DIR entry in the XML is used, unescaped', () => {
    expect(
      serviceDataDirFromWinswXml(
        '<service><env name="SYNCVAULT_DATA_DIR" value="D:\\Sv &amp; Daten"/></service>',
      ),
    ).toBe('D:\\Sv & Daten');
  });

  it('skips a source that is not an absolute path', () => {
    expect(
      uninstallBackupSources({
        env: { SV_UNINSTALL_APP_DIR: 'rel\\app', SV_UNINSTALL_LEGACY_DIR: '' },
        installedServiceDataDir: null,
      }),
    ).toEqual([]);
  });
});
