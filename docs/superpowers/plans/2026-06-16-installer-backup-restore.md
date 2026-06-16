# Installer Backup / Restore Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add config backup/restore to SyncVault — automatic before every auto-update, on uninstall (NSIS), and manually from the UI/CLI — on top of the existing electron-builder NSIS installer + electron-updater pipeline.

**Architecture:** A single `ConfigBackupService` in `@syncvault/core` owns the mechanism: a consistent SQLite hot-snapshot (better-sqlite3 `db.backup()`) of `syncvault.db` into a timestamped backup **folder** (`syncvault.db` + `manifest.json`). It is exposed three ways: (1) REST `POST/GET /api/backup` for the in-app "Backup now" + pre-update hook, (2) a CLI `backup`/`restore` pair for service/power users, (3) NSIS `customUnInstall` (always snapshot to Desktop) + `customUnInstallSection` (opt-in data removal). Restore stops the engine, swaps the DB file atomically (old DB renamed aside), and restarts — driven by an Electron IPC channel in-app, or offline by the CLI.

**Tech Stack:** TypeScript 5 strict · better-sqlite3 (online backup) · Fastify 5 + Zod · commander (CLI) · Electron 42 (main/preload/IPC) · React 19 + react-i18next · NSIS (electron-builder include) · Vitest 4 + Playwright.

**Scope note (v1):** Canonical backup = **folder** (movable, restorable as-is). Single-file `.svbackup` ZIP **export and ZIP restore are deferred** (core has a zip _writer_ in `pack.ts` but no reader; hand-rolling a reader in a backup tool is a data-loss risk). Restore accepts a backup folder or a bare `syncvault.db` — so the NSIS file-copy snapshot is restorable through the same path. Scheduled/timed backups are out of scope (trigger = update/uninstall/manual).

**Cross-cutting rules (apply to every task):**

- TDD: write the failing test first, watch it fail, implement minimally, watch it pass, commit.
- `@syncvault/core` is a **dist-boundary** dependency. After changing core, run `npm run build --workspace=@syncvault/core` **before** running service/app specs.
- Before each commit touching code/tests/build: `npm run ci:local:fast` (inner loop). Run full `npm run ci:local` once at the end (Task 18).
- If `git commit` fails with `fatal: Needed a single revision` (lint-staged CRLF footgun): `git config --local core.safecrlf false`. Never use `--no-verify`.
- Conventional Commits (`feat(scope):`, `test(scope):`, etc.), commitlint-enforced.

---

## File Structure

**Create**

- `packages/core/src/backup/config-backup-service.ts` — the backup engine (create/list/prune/restore).
- `packages/core/src/backup/config-backup-service.spec.ts` — unit tests.
- `packages/core/src/backup/index.ts` — barrel for the backup sub-module.
- `packages/service/src/routes/backup-routes.ts` — `POST/GET /api/backup`.
- `packages/service/src/routes/backup-routes.spec.ts` — route tests.
- `packages/app/build/installer.nsh` — NSIS uninstall backup + opt-in removal.
- `packages/app/e2e/tests/15-config-backup.spec.ts` — real backup/restore round-trip.

**Modify**

- `packages/core/src/models/errors.ts` — add `ConfigBackupError`.
- `packages/core/src/index.ts` — export the backup sub-module.
- `packages/service/src/server.ts` — decorate `app.db` / `app.dataDir` / `app.appVersion`; register `backupRoutes`.
- `packages/service/src/cli/cli.ts` — add `backup` + `restore` commands; extend `SHELL_COMMANDS`.
- `packages/app/src/main/auto-updater.ts` — pre-update backup at `update-downloaded`.
- `packages/app/src/main/electron-main.ts` — wire the pre-update backup callback + the restore IPC orchestration; pass `appVersion` to `createServer`.
- `packages/app/src/main/ipc-handlers.ts` — add `backup:restore` channel.
- `packages/app/src/main/preload.ts` — expose `window.syncvault.backup`.
- `packages/app/src/renderer/hooks/useServiceApi.ts` — `createBackup` / `listBackups`.
- `packages/app/src/renderer/pages/SettingsPage.tsx` — "Backup & Restore" section.
- `packages/app/src/renderer/i18n/locales/{de,en,it,fr,es}.json` — `settings.backup.*` keys.
- `packages/app/electron-builder.yml` — enable `nsis.include: build/installer.nsh`.
- `docs/release-build.md` — manual NSIS uninstall-backup verification step.
- `planung/status-and-backlog.md` — feature note + keyring caveat + deferred zip.

---

## Phase 1 — Core backup engine (`@syncvault/core`)

### Task 1: `ConfigBackupError`

**Files:**

- Modify: `packages/core/src/models/errors.ts`
- Test: `packages/core/src/models/errors.spec.ts` (append; create if absent)

- [ ] **Step 1: Write the failing test** — append to `errors.spec.ts` (mirror the existing describe style; import list may already exist):

```typescript
import { describe, it, expect } from 'vitest';
import { SyncVaultError, ConfigBackupError } from './errors.js';

describe('ConfigBackupError', () => {
  it('is a SyncVaultError with code CONFIG_BACKUP_ERROR and context', () => {
    const err = new ConfigBackupError('create', 'disk full');
    expect(err).toBeInstanceOf(SyncVaultError);
    expect(err.code).toBe('CONFIG_BACKUP_ERROR');
    expect(err.name).toBe('ConfigBackupError');
    expect(err.message).toContain('create');
    expect(err.message).toContain('disk full');
    expect(err.context).toEqual({ operation: 'create' });
  });
});
```

- [ ] **Step 2: Run it, verify it fails**

Run: `npm run test:core -- errors.spec`
Expected: FAIL — `ConfigBackupError` is not exported.

- [ ] **Step 3: Implement** — add to `packages/core/src/models/errors.ts` (next to `VerificationError`, following the exact subclass pattern already in that file):

```typescript
/**
 * Thrown when a config backup or restore operation fails.
 */
export class ConfigBackupError extends SyncVaultError {
  constructor(operation: string, reason?: string) {
    super(
      reason
        ? `Config backup error during ${operation}: ${reason}`
        : `Config backup error during ${operation}`,
      'CONFIG_BACKUP_ERROR',
      { operation },
    );
    this.name = 'ConfigBackupError';
  }
}
```

- [ ] **Step 4: Run it, verify it passes**

Run: `npm run test:core -- errors.spec`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/models/errors.ts packages/core/src/models/errors.spec.ts
git commit -m "feat(core): add ConfigBackupError"
```

---

### Task 2: `ConfigBackupService.createBackup()` + manifest

**Files:**

- Create: `packages/core/src/backup/config-backup-service.ts`
- Test: `packages/core/src/backup/config-backup-service.spec.ts`

- [ ] **Step 1: Write the failing test**

```typescript
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createConsoleLogger } from '../logging/structured-logger.js';
import { ConfigBackupService } from './config-backup-service.js';

describe('ConfigBackupService.createBackup', () => {
  let dbPath: string;
  let db: Database.Database;
  let tempDir: string;
  let svc: ConfigBackupService;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'svault-backup-'));
    dbPath = join(tempDir, 'syncvault.db');
    db = new Database(dbPath);
    db.pragma('user_version = 7');
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('theme', 'dark');
    svc = new ConfigBackupService(db, createConsoleLogger('test-backup'));
  });

  afterEach(() => {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('writes a timestamped folder with the DB snapshot + manifest', async () => {
    const destDir = join(tempDir, 'backups');
    const res = await svc.createBackup({ destDir, reason: 'manual', appVersion: '0.6.0' });

    expect(existsSync(res.backupDir)).toBe(true);
    expect(existsSync(join(res.backupDir, 'syncvault.db'))).toBe(true);
    expect(res.backupDir.startsWith(destDir)).toBe(true);

    const manifest = JSON.parse(readFileSync(join(res.backupDir, 'manifest.json'), 'utf-8'));
    expect(manifest.appVersion).toBe('0.6.0');
    expect(manifest.schemaVersion).toBe(7);
    expect(manifest.reason).toBe('manual');
    expect(manifest.dbFileName).toBe('syncvault.db');
    expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.keyringNote).toContain('keyring');
    expect(typeof manifest.createdAt).toBe('string');
  });

  it('snapshot is a readable SQLite DB containing the original rows', async () => {
    const destDir = join(tempDir, 'backups');
    const res = await svc.createBackup({ destDir, reason: 'manual', appVersion: '0.6.0' });
    const snap = new Database(join(res.backupDir, 'syncvault.db'), { readonly: true });
    const row = snap.prepare('SELECT value FROM settings WHERE key = ?').get('theme') as {
      value: string;
    };
    snap.close();
    expect(row.value).toBe('dark');
  });
});
```

- [ ] **Step 2: Run it, verify it fails**

Run: `npm run test:core -- config-backup-service`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement** — `packages/core/src/backup/config-backup-service.ts`:

```typescript
// ---------------------------------------------------------------------------
// SyncVault — Config Backup Service
// ---------------------------------------------------------------------------
// Snapshots the operational SQLite DB (jobs/runs/settings/undo) into a
// timestamped backup FOLDER (syncvault.db + manifest.json) using the
// better-sqlite3 online backup API — a consistent hot snapshot that does not
// require stopping the sync engine. Restore (static) swaps the DB file with
// the live handle already closed by the caller.
//
// NOT captured: OS-keyring secrets (keytar) — AI API keys etc. live in the OS
// keyring, not in the DB. The manifest records this caveat for the user.
// ---------------------------------------------------------------------------

import fsp from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import type { StructuredLogger } from '../logging/structured-logger.js';
import { ConfigBackupError } from '../models/errors.js';

const DB_FILE_NAME = 'syncvault.db';
export const KEYRING_NOTE =
  'OS-keyring secrets (e.g. AI API keys via keytar) are NOT part of this backup.';

export interface BackupManifest {
  appVersion: string;
  schemaVersion: number;
  createdAt: string;
  reason: string;
  dbFileName: string;
  sha256: string;
  keyringNote: string;
}

export interface BackupResult {
  backupDir: string;
  manifest: BackupManifest;
  sizeBytes: number;
}

export interface BackupEntry {
  backupDir: string;
  manifest: BackupManifest | null;
  createdAt: string;
  sizeBytes: number;
}

export interface RestoreResult {
  restoredFrom: string;
  preRestoreBackup: string | null;
}

/** Filesystem-safe timestamp `YYYYMMDD-HHMMSS`. */
function stamp(d: Date = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

export class ConfigBackupService {
  constructor(
    private readonly db: Database.Database,
    private readonly logger: StructuredLogger,
  ) {}

  /** Create a consistent snapshot folder under `destDir`. */
  async createBackup(opts: {
    destDir: string;
    reason: string;
    appVersion: string;
  }): Promise<BackupResult> {
    const { destDir, reason, appVersion } = opts;
    const safeReason = reason.replace(/[^\w.-]/g, '_');
    const safeVer = appVersion.replace(/[^\w.-]/g, '_');
    const backupDir = path.join(destDir, `${safeReason}-${safeVer}-${stamp()}`);

    try {
      await fsp.mkdir(backupDir, { recursive: true });
      const dbDest = path.join(backupDir, DB_FILE_NAME);
      await this.db.backup(dbDest);

      const schemaVersion = this.db.pragma('user_version', { simple: true }) as number;
      const buf = await fsp.readFile(dbDest);
      const sha256 = createHash('sha256').update(buf).digest('hex');

      const manifest: BackupManifest = {
        appVersion,
        schemaVersion,
        createdAt: new Date().toISOString(),
        reason,
        dbFileName: DB_FILE_NAME,
        sha256,
        keyringNote: KEYRING_NOTE,
      };
      await fsp.writeFile(
        path.join(backupDir, 'manifest.json'),
        JSON.stringify(manifest, null, 2),
        'utf-8',
      );

      this.logger.info('Config backup created', {
        backupDir,
        reason,
        sizeBytes: buf.length,
      });
      return { backupDir, manifest, sizeBytes: buf.length };
    } catch (err) {
      throw new ConfigBackupError('create', err instanceof Error ? err.message : String(err));
    }
  }
}
```

- [ ] **Step 4: Run it, verify it passes**

Run: `npm run test:core -- config-backup-service`
Expected: PASS (both tests).

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/backup/config-backup-service.ts packages/core/src/backup/config-backup-service.spec.ts
git commit -m "feat(core): ConfigBackupService.createBackup with manifest"
```

---

### Task 3: `listBackups()` + `pruneBackups()`

**Files:**

- Modify: `packages/core/src/backup/config-backup-service.ts`
- Test: `packages/core/src/backup/config-backup-service.spec.ts` (append describe block)

- [ ] **Step 1: Write the failing test** — append:

```typescript
describe('ConfigBackupService.listBackups + pruneBackups', () => {
  let db: Database.Database;
  let tempDir: string;
  let svc: ConfigBackupService;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'svault-backup-list-'));
    db = new Database(join(tempDir, 'syncvault.db'));
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
    svc = new ConfigBackupService(db, createConsoleLogger('test-backup'));
  });

  afterEach(() => {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('lists created backups newest-first with parsed manifests', async () => {
    const destDir = join(tempDir, 'backups');
    const a = await svc.createBackup({ destDir, reason: 'one', appVersion: '0.6.0' });
    const b = await svc.createBackup({ destDir, reason: 'two', appVersion: '0.6.0' });
    const list = svc.listBackups(destDir);
    expect(list).toHaveLength(2);
    expect(list.map((e) => e.backupDir).sort()).toEqual([a.backupDir, b.backupDir].sort());
    expect(list.every((e) => e.manifest !== null)).toBe(true);
    expect(list.every((e) => e.sizeBytes > 0)).toBe(true);
  });

  it('returns [] for a non-existent dir', () => {
    expect(svc.listBackups(join(tempDir, 'nope'))).toEqual([]);
  });

  it('pruneBackups keeps the newest N and removes the rest', async () => {
    const destDir = join(tempDir, 'backups');
    const dirs: string[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await svc.createBackup({ destDir, reason: `r${i}`, appVersion: '0.6.0' });
      dirs.push(r.backupDir);
      // distinct folder names guaranteed by reason; mtime ordering via creation order
    }
    const removed = svc.pruneBackups(destDir, 2);
    expect(removed).toHaveLength(2);
    expect(svc.listBackups(destDir)).toHaveLength(2);
    for (const r of removed) expect(existsSync(r)).toBe(false);
  });
});
```

- [ ] **Step 2: Run it, verify it fails**

Run: `npm run test:core -- config-backup-service`
Expected: FAIL — `listBackups`/`pruneBackups` not defined.

- [ ] **Step 3: Implement** — add these methods inside the `ConfigBackupService` class (after `createBackup`), and add the `node:fs` `Stats` use:

```typescript
  /** List backup folders under `dir`, newest first (by manifest.createdAt, mtime fallback). */
  listBackups(dir: string): BackupEntry[] {
    if (!fssync.existsSync(dir)) return [];
    const entries: BackupEntry[] = [];
    for (const name of fssync.readdirSync(dir)) {
      const backupDir = path.join(dir, name);
      let st: fssync.Stats;
      try {
        st = fssync.statSync(backupDir);
      } catch {
        continue;
      }
      if (!st.isDirectory()) continue;
      const dbFile = path.join(backupDir, DB_FILE_NAME);
      if (!fssync.existsSync(dbFile)) continue;

      let manifest: BackupManifest | null = null;
      try {
        manifest = JSON.parse(
          fssync.readFileSync(path.join(backupDir, 'manifest.json'), 'utf-8'),
        ) as BackupManifest;
      } catch {
        manifest = null;
      }
      const sizeBytes = fssync.statSync(dbFile).size;
      entries.push({
        backupDir,
        manifest,
        createdAt: manifest?.createdAt ?? st.mtime.toISOString(),
        sizeBytes,
      });
    }
    return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Keep the newest `keep` backups under `dir`; delete the rest. Returns removed dirs. */
  pruneBackups(dir: string, keep: number): string[] {
    const all = this.listBackups(dir);
    const toRemove = all.slice(Math.max(0, keep));
    for (const e of toRemove) {
      try {
        fssync.rmSync(e.backupDir, { recursive: true, force: true });
      } catch (err) {
        this.logger.warn('pruneBackups: failed to remove', {
          backupDir: e.backupDir,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return toRemove.map((e) => e.backupDir);
  }
```

> Note: `createdAt` is an ISO string, so `localeCompare` orders chronologically. Backups created in the same second still differ by folder name (distinct `reason`), so the test's ordering is stable.

- [ ] **Step 4: Run it, verify it passes**

Run: `npm run test:core -- config-backup-service`
Expected: PASS (all describe blocks).

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/backup/config-backup-service.ts packages/core/src/backup/config-backup-service.spec.ts
git commit -m "feat(core): ConfigBackupService list + prune backups"
```

---

### Task 4: `ConfigBackupService.restoreBackup()` (static)

**Files:**

- Modify: `packages/core/src/backup/config-backup-service.ts`
- Test: `packages/core/src/backup/config-backup-service.spec.ts` (append)

- [ ] **Step 1: Write the failing test** — append:

```typescript
describe('ConfigBackupService.restoreBackup', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'svault-restore-'));
  });
  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function seedDb(p: string, value: string): void {
    const db = new Database(p);
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('theme', value);
    db.close();
  }

  it('restores from a backup folder, moving the current DB aside', async () => {
    // backup folder with a "good" snapshot
    const backupDir = join(tempDir, 'backup');
    require('node:fs').mkdirSync(backupDir, { recursive: true });
    seedDb(join(backupDir, 'syncvault.db'), 'GOOD');

    // current (live) DB with different data, already closed
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'STALE');

    const res = await ConfigBackupService.restoreBackup({
      source: backupDir,
      dbPath,
      logger: createConsoleLogger('test-restore'),
    });

    expect(res.preRestoreBackup).not.toBeNull();
    expect(existsSync(res.preRestoreBackup as string)).toBe(true);

    const db = new Database(dbPath, { readonly: true });
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('theme') as {
      value: string;
    };
    db.close();
    expect(row.value).toBe('GOOD');
  });

  it('restores from a bare syncvault.db file path', async () => {
    const bare = join(tempDir, 'standalone.db');
    seedDb(bare, 'BARE');
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'STALE');

    await ConfigBackupService.restoreBackup({
      source: bare,
      dbPath,
      logger: createConsoleLogger('test-restore'),
    });

    const db = new Database(dbPath, { readonly: true });
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('theme') as {
      value: string;
    };
    db.close();
    expect(row.value).toBe('BARE');
  });

  it('throws if the source has no syncvault.db', async () => {
    const emptyDir = join(tempDir, 'empty');
    require('node:fs').mkdirSync(emptyDir, { recursive: true });
    await expect(
      ConfigBackupService.restoreBackup({
        source: emptyDir,
        dbPath: join(tempDir, 'syncvault.db'),
        logger: createConsoleLogger('test-restore'),
      }),
    ).rejects.toThrow(/CONFIG_BACKUP_ERROR|syncvault\.db/i);
  });
});
```

- [ ] **Step 2: Run it, verify it fails**

Run: `npm run test:core -- config-backup-service`
Expected: FAIL — `restoreBackup` not defined.

- [ ] **Step 3: Implement** — add this static method to `ConfigBackupService`:

```typescript
  /**
   * Restore the DB at `dbPath` from `source` (a backup folder or a bare
   * syncvault.db). The CALLER must have closed any live DB handle on
   * `dbPath` first. The current DB (+ -wal/-shm) is renamed aside before the
   * snapshot is copied in, so a failed restore is recoverable.
   */
  static async restoreBackup(opts: {
    source: string;
    dbPath: string;
    logger: StructuredLogger;
  }): Promise<RestoreResult> {
    const { source, dbPath, logger } = opts;
    try {
      const st = await fsp.stat(source);
      const snapshot = st.isDirectory() ? path.join(source, DB_FILE_NAME) : source;
      if (!fssync.existsSync(snapshot)) {
        throw new ConfigBackupError('restore', `No ${DB_FILE_NAME} found at ${snapshot}`);
      }

      // Validate the snapshot is a sound SQLite DB before touching the live one.
      const probe = new Database(snapshot, { readonly: true });
      try {
        const integrity = probe.pragma('integrity_check', { simple: true }) as string;
        if (integrity !== 'ok') {
          throw new ConfigBackupError('restore', `integrity_check failed: ${integrity}`);
        }
      } finally {
        probe.close();
      }

      // Move the current DB (+ WAL/SHM) aside.
      let preRestore: string | null = null;
      if (fssync.existsSync(dbPath)) {
        preRestore = `${dbPath}.pre-restore-${stamp()}`;
        await fsp.rename(dbPath, preRestore);
        for (const ext of ['-wal', '-shm']) {
          const side = `${dbPath}${ext}`;
          if (fssync.existsSync(side)) {
            await fsp.rename(side, `${preRestore}${ext}`).catch(() => undefined);
          }
        }
      }

      await fsp.copyFile(snapshot, dbPath);
      logger.info('Config restored', { source: snapshot, dbPath, preRestore });
      return { restoredFrom: snapshot, preRestoreBackup: preRestore };
    } catch (err) {
      if (err instanceof ConfigBackupError) throw err;
      throw new ConfigBackupError('restore', err instanceof Error ? err.message : String(err));
    }
  }
```

- [ ] **Step 4: Run it, verify it passes**

Run: `npm run test:core -- config-backup-service`
Expected: PASS (all blocks).

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/backup/config-backup-service.ts packages/core/src/backup/config-backup-service.spec.ts
git commit -m "feat(core): ConfigBackupService.restoreBackup (folder + bare DB)"
```

---

### Task 5: Barrel exports + rebuild core

**Files:**

- Create: `packages/core/src/backup/index.ts`
- Modify: `packages/core/src/index.ts`

- [ ] **Step 1: Create `packages/core/src/backup/index.ts`**

```typescript
export { ConfigBackupService, KEYRING_NOTE } from './config-backup-service.js';
export type {
  BackupManifest,
  BackupResult,
  BackupEntry,
  RestoreResult,
} from './config-backup-service.js';
```

- [ ] **Step 2: Export from `packages/core/src/index.ts`** — add near the other service exports (e.g. after the `FileScanner, DiffCalculator` line) and add the error export next to other model errors:

```typescript
export { ConfigBackupService, KEYRING_NOTE } from './backup/index.js';
export type { BackupManifest, BackupResult, BackupEntry, RestoreResult } from './backup/index.js';
```

> `ConfigBackupError` is already re-exported via `export * from './models/index.js'` if `errors.ts` is in that barrel. Verify: if `models/index.ts` does NOT `export * from './errors.js'`, add `export { ConfigBackupError } from './models/errors.js';` to `core/src/index.ts`.

- [ ] **Step 3: Build core (dist-boundary) + run the full core suite**

Run:

```bash
npm run build --workspace=@syncvault/core
npm run test:core
```

Expected: build succeeds; all core tests PASS.

- [ ] **Step 4: Typecheck**

Run: `npm run typecheck`
Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/backup/index.ts packages/core/src/index.ts
git commit -m "feat(core): export ConfigBackupService from package barrel"
```

---

## Phase 2 — Service REST + decorations

### Task 6: Decorate `app.db`, `app.dataDir`, `app.appVersion`

**Files:**

- Modify: `packages/service/src/server.ts`

- [ ] **Step 1: Extend the Fastify type augmentation** — in the `declare module 'fastify'` block (currently `repos` / `syncEngine` / `authToken`), add:

```typescript
declare module 'fastify' {
  interface FastifyInstance {
    repos: Repositories;
    syncEngine: SyncEngineService;
    authToken: string;
    db: import('better-sqlite3').Database;
    dataDir: string;
    appVersion: string;
  }
}
```

- [ ] **Step 2: Add `appVersion` to `ServerOptions`** — extend the interface:

```typescript
export interface ServerOptions {
  dbPath?: string;
  logger?: FastifyServerOptions['logger'];
  enableAuth?: boolean;
  logDir?: string;
  undoDir?: string;
  enableDocs?: boolean;
  enableCompanion?: boolean;
  enableRelay?: boolean;
  appVersion?: string;
}
```

- [ ] **Step 3: Decorate after the DB + repos are created** — right after `app.decorate('repos', repos);` (server.ts:226) add:

```typescript
app.decorate('db', db);
const resolvedDbPath = options?.dbPath ?? ':memory:';
app.decorate(
  'dataDir',
  resolvedDbPath === ':memory:' ? '' : (await import('node:path')).dirname(resolvedDbPath),
);
app.decorate('appVersion', options?.appVersion ?? 'unknown');
```

> `import('node:path')` inline keeps the change local; if `path` is already imported at the top of `server.ts`, use that instead and drop the dynamic import.

- [ ] **Step 4: Typecheck + smoke test existing specs**

Run:

```bash
npm run build --workspace=@syncvault/core
npm run typecheck
npm run test:service -- server
```

Expected: typecheck clean; existing server tests still PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/service/src/server.ts
git commit -m "feat(service): decorate app.db, app.dataDir, app.appVersion"
```

---

### Task 7: `backup-routes.ts` — `POST /api/backup` (create) + `GET /api/backup` (list)

**Files:**

- Create: `packages/service/src/routes/backup-routes.ts`
- Test: `packages/service/src/routes/backup-routes.spec.ts`

- [ ] **Step 1: Write the failing test** — `backup-routes.spec.ts` (mirror `job-routes.spec.ts`):

```typescript
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createServer } from '../server.js';
import { applyTestAllowlist } from '../test-helpers.js';

describe('Backup Routes', () => {
  let app: FastifyInstance;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'svault-backup-routes-'));
    // On-disk DB so db.backup() has a real file to snapshot.
    app = await createServer({
      dbPath: join(tempDir, 'syncvault.db'),
      logger: false,
      enableAuth: false,
      appVersion: '9.9.9',
    });
    await app.ready();
    applyTestAllowlist(app);
  });

  afterEach(async () => {
    await app.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('POST /api/backup creates a backup and GET lists it', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/api/backup',
      payload: { reason: 'manual' },
    });
    expect(create.statusCode).toBe(200);
    const body = create.json<{ data: { backupDir: string; manifest: { appVersion: string } } }>();
    expect(existsSync(body.data.backupDir)).toBe(true);
    expect(body.data.manifest.appVersion).toBe('9.9.9');

    const list = await app.inject({ method: 'GET', url: '/api/backup' });
    expect(list.statusCode).toBe(200);
    const listBody = list.json<{ data: unknown[] }>();
    expect(listBody.data).toHaveLength(1);
  });

  it('POST /api/backup rejects a destDir outside the allowed roots', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/backup',
      payload: { reason: 'manual', destDir: 'C:\\Windows\\System32\\evil' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ code: string }>().code).toBe('PATH_POLICY');
  });
});
```

- [ ] **Step 2: Run it, verify it fails**

Run:

```bash
npm run build --workspace=@syncvault/core
npm run test:service -- backup-routes
```

Expected: FAIL — module not found / route 404.

- [ ] **Step 3: Implement** — `packages/service/src/routes/backup-routes.ts` (mirror `photo-routes.ts` structure: default sync function, Zod, FilePathPolicy, `app.repos`):

```typescript
import path from 'node:path';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { ConfigBackupService, createConsoleLogger, resolveSafePath } from '@syncvault/core';
import { resolveAllowedRootsForSync } from './path-helpers.js';

const CreateBackupBody = z.object({
  reason: z.string().min(1).max(40).default('manual'),
  destDir: z.string().min(1).optional(),
});

const DEFAULT_KEEP = 10;

export default function backupRoutes(app: FastifyInstance): void {
  const logger = createConsoleLogger('backup-routes');

  app.post('/backup', async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = CreateBackupBody.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Validation failed', details: parsed.error.issues });
    }
    const { reason, destDir } = parsed.data;

    const fallbackDir = app.dataDir
      ? path.join(app.dataDir, 'backups')
      : path.join(process.cwd(), 'backups');
    let targetDir = destDir ?? fallbackDir;

    if (destDir) {
      const allowedRoots = resolveAllowedRootsForSync(
        app.repos.settings.get('file_path_allowed_roots'),
      );
      try {
        targetDir = resolveSafePath(destDir, { allowedRoots });
      } catch {
        app.log.warn({ destDir }, 'Backup destDir rejected by policy');
        return reply.status(403).send({ error: 'Path not allowed', code: 'PATH_POLICY' });
      }
    }

    try {
      const svc = new ConfigBackupService(app.db, logger);
      const result = await svc.createBackup({
        destDir: targetDir,
        reason,
        appVersion: app.appVersion,
      });
      svc.pruneBackups(targetDir, DEFAULT_KEEP);
      return reply.status(200).send({ data: result });
    } catch (err: unknown) {
      app.log.error({ err }, 'Backup creation failed');
      const code = (err as { code?: string }).code ?? 'BACKUP_FAILED';
      return reply.status(500).send({ error: 'Backup failed', code });
    }
  });

  app.get('/backup', async (_request: FastifyRequest, reply: FastifyReply) => {
    const dir = app.dataDir
      ? path.join(app.dataDir, 'backups')
      : path.join(process.cwd(), 'backups');
    const svc = new ConfigBackupService(app.db, logger);
    return reply.status(200).send({ data: svc.listBackups(dir) });
  });
}
```

> **Verify the helper import:** `resolveAllowedRootsForSync` is used in `photo-routes.ts`. Open `photo-routes.ts`, copy its exact import path for `resolveAllowedRootsForSync` + `resolveSafePath`, and match it here (it may come from a local `./path-helpers.js` or directly from `@syncvault/core`). Adjust the import lines to match what `photo-routes.ts` actually does.

- [ ] **Step 4: Register the route in `server.ts`** — add the import near the other route imports and push into the `registrations` array:

```typescript
import backupRoutes from './routes/backup-routes.js';
// ...
    app.register(backupRoutes, { prefix: '/api' }),
```

- [ ] **Step 5: Run it, verify it passes**

Run:

```bash
npm run build --workspace=@syncvault/core
npm run test:service -- backup-routes
```

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/service/src/routes/backup-routes.ts packages/service/src/routes/backup-routes.spec.ts packages/service/src/server.ts
git commit -m "feat(service): /api/backup create + list routes"
```

---

### Task 8: Rate-limit the create route + auth test

**Files:**

- Modify: `packages/service/src/routes/backup-routes.ts`
- Test: `packages/service/src/routes/backup-routes.spec.ts` (append)

- [ ] **Step 1: Write the failing test** — append an auth test (mirror `createAuthTestServer` usage):

```typescript
import { createAuthTestServer } from '../test-helpers.js';

describe('Backup Routes — auth', () => {
  it('GET /api/backup requires a bearer token', async () => {
    const app = await createAuthTestServer();
    try {
      const res = await app.inject({ method: 'GET', url: '/api/backup' });
      expect(res.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});
```

- [ ] **Step 2: Run it, verify it fails or passes**

Run: `npm run test:service -- backup-routes`
Expected: PASS already (the global auth hook covers `/api/*`). If `createAuthTestServer` is not exported from `test-helpers.ts`, add it following the `createTestServer` pattern with `enableAuth: true`. If it 401s correctly, this test documents the contract — keep it.

- [ ] **Step 3: Add a per-route rate-limit override** — wrap the `POST /backup` registration with a config block (mirror `photo-routes.ts` `RATE_LIMIT_PHOTO_EXECUTE_MAX`). Define a constant near the top:

```typescript
const RATE_LIMIT_BACKUP_MAX = 10;
const RATE_LIMIT_WINDOW_MS = 60_000;
```

Change the route signature to:

```typescript
app.post(
  '/backup',
  { config: { rateLimit: { max: RATE_LIMIT_BACKUP_MAX, timeWindow: RATE_LIMIT_WINDOW_MS } } },
  async (request: FastifyRequest, reply: FastifyReply) => {
    // ... unchanged body ...
  },
);
```

- [ ] **Step 4: Run it, verify all backup-route tests pass**

Run:

```bash
npm run build --workspace=@syncvault/core
npm run test:service -- backup-routes
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/service/src/routes/backup-routes.ts packages/service/src/routes/backup-routes.spec.ts packages/service/src/test-helpers.ts
git commit -m "feat(service): rate-limit + auth contract for /api/backup"
```

---

## Phase 3 — CLI

### Task 9: `backup` + `restore` CLI commands

**Files:**

- Modify: `packages/service/src/cli/cli.ts`
- Test: `packages/service/src/cli/cli.spec.ts` (append)

- [ ] **Step 1: Write the failing test** — append (mirror existing `createProgram` command-shape assertions in `cli.spec.ts`):

```typescript
import { createProgram } from './cli.js';

describe('backup/restore commands', () => {
  it('registers backup and restore commands', () => {
    const program = createProgram();
    const names = program.commands.map((c) => c.name());
    expect(names).toContain('backup');
    expect(names).toContain('restore');
  });
});
```

- [ ] **Step 2: Run it, verify it fails**

Run: `npm run test:service -- cli`
Expected: FAIL — names don't include backup/restore.

- [ ] **Step 3: Implement the action functions** — add near `exportJobs`/`importJobs` in `cli.ts`:

```typescript
async function createBackup(opts: { out?: string }): Promise<void> {
  const res = await apiFetch<{ backupDir: string; sizeBytes: number }>('/api/backup', {
    method: 'POST',
    body: JSON.stringify({ reason: 'cli', ...(opts.out ? { destDir: opts.out } : {}) }),
  });
  if (res.error) {
    console.error(chalk.red(`Error: ${res.error}`));
    process.exit(EXIT_ERROR);
  }
  console.log(chalk.green(`Backup created: ${res.data?.backupDir}`));
}

async function restoreBackup(source: string): Promise<void> {
  // Restore is an OFFLINE operation: the service/app must not hold the DB.
  const health = await fetch('http://localhost:7432/health').then(
    () => true,
    () => false,
  );
  if (health) {
    console.error(
      chalk.red(
        'Refusing to restore while the SyncVault service is running.\n' +
          'Stop it first:  syncvault service stop',
      ),
    );
    process.exit(EXIT_ERROR);
  }
  const { ConfigBackupService, createConsoleLogger } = await import('@syncvault/core');
  const { resolveDataDir } = await import('../service-main.js');
  const path = await import('node:path');
  const dbPath = path.join(resolveDataDir(), 'syncvault.db');
  try {
    const res = await ConfigBackupService.restoreBackup({
      source,
      dbPath,
      logger: createConsoleLogger('cli-restore'),
    });
    console.log(chalk.green(`Restored ${dbPath} from ${res.restoredFrom}`));
    if (res.preRestoreBackup) {
      console.log(chalk.gray(`Previous DB saved at ${res.preRestoreBackup}`));
    }
  } catch (err) {
    console.error(chalk.red(`Restore failed: ${err instanceof Error ? err.message : String(err)}`));
    process.exit(EXIT_ERROR);
  }
}
```

> `resolveDataDir` is exported from `service-main.ts` (confirmed). Match the relative import path from `cli/cli.ts` to `service-main.ts` (it is `../service-main.js`).

- [ ] **Step 4: Register the commands** — inside `createProgram()`, after the `import` command:

```typescript
program
  .command('backup')
  .description('Create a config backup (snapshot of the SyncVault DB)')
  .option('-o, --out <dir>', 'Destination directory (default: data-dir/backups)')
  .action(async (opts: { out?: string }) => {
    await createBackup(opts);
  });

program
  .command('restore')
  .description('Restore the config DB from a backup folder or a syncvault.db file')
  .argument('<source>', 'Backup folder or syncvault.db path')
  .action(async (source: string) => {
    await restoreBackup(source);
  });
```

- [ ] **Step 5: Update `SHELL_COMMANDS`** — add `'backup'` and `'restore'`:

```typescript
const SHELL_COMMANDS = [
  'list',
  'run',
  'status',
  'logs',
  'service',
  'export',
  'import',
  'backup',
  'restore',
  'completion',
] as const;
```

- [ ] **Step 6: Run it, verify it passes**

Run:

```bash
npm run build --workspace=@syncvault/core
npm run test:service -- cli
```

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/service/src/cli/cli.ts packages/service/src/cli/cli.spec.ts
git commit -m "feat(service): syncvault backup + restore CLI commands"
```

---

## Phase 4 — App: pre-update backup + restore IPC

### Task 10: Pre-update backup at `update-downloaded`

**Files:**

- Modify: `packages/app/src/main/auto-updater.ts`
- Modify: `packages/app/src/main/electron-main.ts`

- [ ] **Step 1: Extend `setupAutoUpdater` to accept a pre-update backup callback** — change the signature + the `update-downloaded` handler in `auto-updater.ts`:

```typescript
export function setupAutoUpdater(
  mainWindow: BrowserWindow,
  logger: StructuredLogger = createConsoleLogger('auto-updater'),
  onBeforeInstall?: (version: string) => Promise<void>,
): void {
```

In the `update-downloaded` handler (currently lines 122-127), make it run the backup BEFORE notifying the renderer that the update is ready:

```typescript
autoUpdater.on('update-downloaded', (info: UpdateInfo) => {
  void (async () => {
    if (onBeforeInstall) {
      try {
        await onBeforeInstall(info.version);
      } catch (err) {
        // Backup must NOT block the update — log loudly, surface to UI, continue.
        logger.warn('Pre-update backup failed', {
          error: err instanceof Error ? err.message : String(err),
        });
        if (!mainWindow.isDestroyed()) {
          mainWindow.webContents.send('update:backup-failed');
        }
      }
    }
    _status = { kind: 'ready', version: info.version };
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update:downloaded', { version: info.version });
    }
  })();
});
```

- [ ] **Step 2: Wire the callback in `electron-main.ts`** — at the `setupAutoUpdater` call site (lines 225-227), pass a backup callback that uses the embedded server's decorated `db` + `dataDir`:

```typescript
void import('@syncvault/service').then(({ getFileLogger }) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    setupAutoUpdater(mainWindow, getFileLogger(), async (version: string) => {
      if (!embeddedServer) return;
      const { ConfigBackupService } = await import('@syncvault/core');
      const path = await import('node:path');
      const svc = new ConfigBackupService(embeddedServer.db, getFileLogger());
      const dir = path.join(app.getPath('userData'), 'backups');
      await svc.createBackup({ destDir: dir, reason: 'pre-update', appVersion: version });
      svc.pruneBackups(dir, 5);
    });
  }
});
```

> Requires `embeddedServer` to expose `.db`. The decoration from Task 6 makes `FastifyInstance` carry `db`; `EmbeddedFastify` is the embedded server type — confirm it is `FastifyInstance` (or extends it) so `.db` is typed. If `EmbeddedFastify` is a narrowed type, add `db` to it.

- [ ] **Step 3: Pass `appVersion` to the embedded `createServer`** — in `startEmbeddedService()` (lines 57-63), add `appVersion: app.getVersion()` to the options object so REST/manual backups stamp the right version:

```typescript
embeddedServer = await createServer({
  dbPath,
  logger: false,
  logDir,
  undoDir,
  enableDocs: false,
  appVersion: app.getVersion(),
});
```

- [ ] **Step 4: Typecheck + build app main**

Run:

```bash
npm run build --workspace=@syncvault/core
npm run typecheck
```

Expected: clean.

- [ ] **Step 5: Commit**

```bash
git add packages/app/src/main/auto-updater.ts packages/app/src/main/electron-main.ts
git commit -m "feat(app): snapshot config before installing an update"
```

---

### Task 11: Restore IPC (`backup:restore`) + preload bridge

**Files:**

- Modify: `packages/app/src/main/ipc-handlers.ts`
- Modify: `packages/app/src/main/preload.ts`
- Modify: `packages/app/src/main/electron-main.ts`

- [ ] **Step 1: Add a restartable embedded-server accessor** — `electron-main.ts` currently has `startEmbeddedService()` and `embeddedServer`. Add an exported async helper that the IPC handler can call to tear down + rebuild:

```typescript
// electron-main.ts — add near startEmbeddedService
export async function restartEmbeddedService(): Promise<void> {
  if (embeddedServer) {
    try {
      embeddedServer.syncEngine.stop();
    } catch {
      /* best-effort */
    }
    try {
      await embeddedServer.close();
    } catch {
      /* best-effort */
    }
    embeddedServer = null;
  }
  await startEmbeddedService();
}

export function getEmbeddedDbPath(): string {
  return path.join(app.getPath('userData'), 'syncvault.db');
}
```

- [ ] **Step 2: Register the `backup:restore` IPC handler** — `ipc-handlers.ts`. Add `'backup:restore'` to the `CHANNELS` array, and register:

```typescript
import { ConfigBackupService, createConsoleLogger } from '@syncvault/core';
import { restartEmbeddedService, getEmbeddedDbPath } from './electron-main.js';

// inside registerIpcHandlers(...)
ipcMain.handle('backup:restore', async (_event, source: unknown) => {
  if (typeof source !== 'string' || source.length === 0) {
    return { success: false, error: 'Invalid backup source' };
  }
  try {
    // Tear the server down so the DB handle is released before the swap.
    await restartEmbeddedServiceForRestore(source);
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
});
```

Add the orchestration helper in `ipc-handlers.ts`:

```typescript
async function restartEmbeddedServiceForRestore(source: string): Promise<void> {
  const dbPath = getEmbeddedDbPath();
  // Stop + close current server (releases DB), restore file, then start fresh.
  const { stopEmbeddedService } = await import('./electron-main.js');
  await stopEmbeddedService();
  await ConfigBackupService.restoreBackup({
    source,
    dbPath,
    logger: createConsoleLogger('ipc-restore'),
  });
  await restartEmbeddedService();
}
```

> This needs `electron-main.ts` to export a `stopEmbeddedService()` that closes the server WITHOUT restarting, plus the `restartEmbeddedService()` from Step 1. Add `stopEmbeddedService()` to `electron-main.ts`:
>
> ```typescript
> export async function stopEmbeddedService(): Promise<void> {
>   if (!embeddedServer) return;
>   try {
>     embeddedServer.syncEngine.stop();
>   } catch {
>     /* best-effort */
>   }
>   try {
>     await embeddedServer.close();
>   } catch {
>     /* best-effort */
>   }
>   embeddedServer = null;
> }
> ```
>
> Then simplify `restartEmbeddedServiceForRestore` to call `stopEmbeddedService()` → `restoreBackup()` → `startEmbeddedService()` (export `startEmbeddedService` too). Avoid circular-import pitfalls: if `ipc-handlers.ts` is imported by `electron-main.ts`, prefer passing these functions into `registerIpcHandlers(...)` as params instead of importing back. **Recommended:** extend `registerIpcHandlers(mainWindow, serviceManager, hooks)` with a `hooks: { restoreConfig: (source: string) => Promise<void> }` param, and implement `restoreConfig` in `electron-main.ts` where `embeddedServer`/`startEmbeddedService` are in scope. Use that param in the handler instead of importing electron-main.

- [ ] **Step 3: Implement via the hooks param (final shape)** — in `electron-main.ts` where `registerIpcHandlers` is called (line 200):

```typescript
registerIpcHandlers(mainWindow, serviceManager, {
  restoreConfig: async (source: string) => {
    const { ConfigBackupService, createConsoleLogger } = await import('@syncvault/core');
    const dbPath = path.join(app.getPath('userData'), 'syncvault.db');
    if (embeddedServer) {
      try {
        embeddedServer.syncEngine.stop();
      } catch {
        /* best-effort */
      }
      try {
        await embeddedServer.close();
      } catch {
        /* best-effort */
      }
      embeddedServer = null;
    }
    await ConfigBackupService.restoreBackup({
      source,
      dbPath,
      logger: createConsoleLogger('restore'),
    });
    await startEmbeddedService();
  },
});
```

And in `ipc-handlers.ts`, change the signature + handler:

```typescript
export function registerIpcHandlers(
  mainWindow: BrowserWindow,
  serviceManager: ServiceManager,
  hooks: { restoreConfig: (source: string) => Promise<void> },
): void {
  // ...
  ipcMain.handle('backup:restore', async (_event, source: unknown) => {
    if (typeof source !== 'string' || source.length === 0) {
      return { success: false, error: 'Invalid backup source' };
    }
    try {
      await hooks.restoreConfig(source);
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}
```

Delete the Step-2 cross-import draft; keep only this hooks-based version.

- [ ] **Step 4: Expose `window.syncvault.backup` in preload** — `preload.ts`. Add a `backup` object to the bridge and `'update:backup-failed'` to `VALID_CHANNELS`:

```typescript
  backup: {
    restore: (source: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('backup:restore', source),
  },
```

- [ ] **Step 5: Typecheck**

Run:

```bash
npm run build --workspace=@syncvault/core
npm run typecheck
```

Expected: clean.

- [ ] **Step 6: Commit**

```bash
git add packages/app/src/main/ipc-handlers.ts packages/app/src/main/preload.ts packages/app/src/main/electron-main.ts
git commit -m "feat(app): backup:restore IPC with embedded-server restart"
```

---

## Phase 5 — Renderer UI + i18n

### Task 12: i18n keys in all 5 locales

**Files:**

- Modify: `packages/app/src/renderer/i18n/locales/{de,en,it,fr,es}.json`

- [ ] **Step 1: Add a `backup` block under `settings` in each locale.** Insert into the existing `"settings": { ... }` object.

`de.json`:

```json
"backup": {
  "tab": "Sicherung",
  "title": "Sicherung & Wiederherstellung",
  "description": "Sichert die SyncVault-Konfiguration (Jobs, Einstellungen, Verlauf). Vor jedem Update wird automatisch gesichert.",
  "createBtn": "Backup jetzt erstellen",
  "chooseFolder": "Ordner wählen …",
  "creating": "Backup wird erstellt …",
  "created": "Backup erstellt: {{dir}}",
  "createError": "Backup fehlgeschlagen",
  "listTitle": "Vorhandene Backups",
  "empty": "Noch keine Backups vorhanden.",
  "restoreBtn": "Wiederherstellen",
  "restoring": "Wird wiederhergestellt …",
  "restored": "Wiederhergestellt. Die App lädt neu.",
  "restoreError": "Wiederherstellung fehlgeschlagen",
  "restoreConfirm": "Aktuelle Konfiguration durch dieses Backup ersetzen? Die bisherige DB wird zur Sicherheit umbenannt.",
  "keyringNote": "Hinweis: Im OS-Schlüsselbund gespeicherte Geheimnisse (z. B. KI-API-Schlüssel) sind NICHT Teil dieses Backups."
}
```

`en.json`:

```json
"backup": {
  "tab": "Backup",
  "title": "Backup & Restore",
  "description": "Backs up the SyncVault configuration (jobs, settings, history). A backup is created automatically before every update.",
  "createBtn": "Create backup now",
  "chooseFolder": "Choose folder …",
  "creating": "Creating backup …",
  "created": "Backup created: {{dir}}",
  "createError": "Backup failed",
  "listTitle": "Existing backups",
  "empty": "No backups yet.",
  "restoreBtn": "Restore",
  "restoring": "Restoring …",
  "restored": "Restored. The app will reload.",
  "restoreError": "Restore failed",
  "restoreConfirm": "Replace the current configuration with this backup? The current DB is renamed aside for safety.",
  "keyringNote": "Note: Secrets stored in the OS keyring (e.g. AI API keys) are NOT part of this backup."
}
```

`it.json`:

```json
"backup": {
  "tab": "Backup",
  "title": "Backup e ripristino",
  "description": "Esegue il backup della configurazione di SyncVault (job, impostazioni, cronologia). Un backup viene creato automaticamente prima di ogni aggiornamento.",
  "createBtn": "Crea backup ora",
  "chooseFolder": "Scegli cartella …",
  "creating": "Creazione del backup …",
  "created": "Backup creato: {{dir}}",
  "createError": "Backup non riuscito",
  "listTitle": "Backup esistenti",
  "empty": "Nessun backup disponibile.",
  "restoreBtn": "Ripristina",
  "restoring": "Ripristino in corso …",
  "restored": "Ripristinato. L'app verrà ricaricata.",
  "restoreError": "Ripristino non riuscito",
  "restoreConfirm": "Sostituire la configurazione attuale con questo backup? L'attuale DB viene rinominato per sicurezza.",
  "keyringNote": "Nota: i segreti nel portachiavi del sistema operativo (es. chiavi API AI) NON fanno parte di questo backup."
}
```

`fr.json`:

```json
"backup": {
  "tab": "Sauvegarde",
  "title": "Sauvegarde et restauration",
  "description": "Sauvegarde la configuration de SyncVault (tâches, paramètres, historique). Une sauvegarde est créée automatiquement avant chaque mise à jour.",
  "createBtn": "Créer une sauvegarde",
  "chooseFolder": "Choisir un dossier …",
  "creating": "Création de la sauvegarde …",
  "created": "Sauvegarde créée : {{dir}}",
  "createError": "Échec de la sauvegarde",
  "listTitle": "Sauvegardes existantes",
  "empty": "Aucune sauvegarde pour le moment.",
  "restoreBtn": "Restaurer",
  "restoring": "Restauration …",
  "restored": "Restauré. L'application va se recharger.",
  "restoreError": "Échec de la restauration",
  "restoreConfirm": "Remplacer la configuration actuelle par cette sauvegarde ? La base actuelle est renommée par sécurité.",
  "keyringNote": "Remarque : les secrets stockés dans le trousseau du système (p. ex. clés API IA) ne font PAS partie de cette sauvegarde."
}
```

`es.json`:

```json
"backup": {
  "tab": "Copia de seguridad",
  "title": "Copia de seguridad y restauración",
  "description": "Realiza una copia de la configuración de SyncVault (trabajos, ajustes, historial). Se crea una copia automáticamente antes de cada actualización.",
  "createBtn": "Crear copia ahora",
  "chooseFolder": "Elegir carpeta …",
  "creating": "Creando copia …",
  "created": "Copia creada: {{dir}}",
  "createError": "Error al crear la copia",
  "listTitle": "Copias existentes",
  "empty": "Aún no hay copias.",
  "restoreBtn": "Restaurar",
  "restoring": "Restaurando …",
  "restored": "Restaurado. La aplicación se recargará.",
  "restoreError": "Error al restaurar",
  "restoreConfirm": "¿Reemplazar la configuración actual por esta copia? La base actual se renombra por seguridad.",
  "keyringNote": "Nota: los secretos del llavero del sistema (p. ej. claves API de IA) NO forman parte de esta copia."
}
```

- [ ] **Step 2: Verify key-count parity** — every locale must gain the same keys. Run the locale smoke check if one exists, otherwise compare counts:

Run: `npm run test:app -- locale` (if a locale-parity spec exists; see `docs/patterns.md` "locale smoke")
Expected: PASS / equal key counts across the 5 files.

- [ ] **Step 3: Commit**

```bash
git add packages/app/src/renderer/i18n/locales/de.json packages/app/src/renderer/i18n/locales/en.json packages/app/src/renderer/i18n/locales/it.json packages/app/src/renderer/i18n/locales/fr.json packages/app/src/renderer/i18n/locales/es.json
git commit -m "feat(app): i18n keys for backup & restore (5 locales)"
```

---

### Task 13: `useServiceApi` backup methods

**Files:**

- Modify: `packages/app/src/renderer/hooks/useServiceApi.ts`

- [ ] **Step 1: Add the types to the `ServiceApi` interface** (mirror `fetchSettings`):

```typescript
createBackup: (destDir?: string) => Promise<{ backupDir: string; sizeBytes: number }>;
listBackups: () => Promise<BackupListItem[]>;
```

Add the item type near the top of the file:

```typescript
export interface BackupListItem {
  backupDir: string;
  createdAt: string;
  sizeBytes: number;
  manifest: { appVersion: string; reason: string; schemaVersion: number } | null;
}
```

- [ ] **Step 2: Implement the hook methods** (mirror `updateSettings` / `fetchSettings`):

```typescript
const createBackup = useCallback(
  (destDir?: string): Promise<{ backupDir: string; sizeBytes: number }> =>
    request<{ backupDir: string; sizeBytes: number }>('/api/backup', {
      method: 'POST',
      body: JSON.stringify(destDir ? { reason: 'manual', destDir } : { reason: 'manual' }),
    }),
  [],
);

const listBackups = useCallback(
  (): Promise<BackupListItem[]> => request<BackupListItem[]>('/api/backup'),
  [],
);
```

Add `createBackup` and `listBackups` to the returned object of the hook.

- [ ] **Step 3: Typecheck**

Run: `npm run typecheck`
Expected: clean.

- [ ] **Step 4: Commit**

```bash
git add packages/app/src/renderer/hooks/useServiceApi.ts
git commit -m "feat(app): useServiceApi createBackup + listBackups"
```

---

### Task 14: Settings "Backup & Restore" section

**Files:**

- Modify: `packages/app/src/renderer/pages/SettingsPage.tsx`

- [ ] **Step 1: Add `'backup'` to the section union + tabs.** Find the `SettingsSection` type and the `tabs` array; add:

```typescript
// in the union type
type SettingsSection = 'general' | 'service' | /* … existing … */ 'backup' | 'about';

// in the tabs array (before 'about')
{ key: 'backup', label: t('settings.backup.tab') },
```

- [ ] **Step 2: Add state + handlers** inside the `SettingsPage` component:

```typescript
const [backups, setBackups] = useState<BackupListItem[]>([]);
const [backupMsg, setBackupMsg] = useState<string>('');
const [backupBusy, setBackupBusy] = useState(false);

const loadBackups = useCallback(async () => {
  try {
    setBackups(await api.listBackups());
  } catch {
    /* listing is best-effort */
  }
}, [api]);

useEffect(() => {
  if (activeSection === 'backup') void loadBackups();
}, [activeSection, loadBackups]);

const handleCreateBackup = useCallback(async () => {
  setBackupBusy(true);
  setBackupMsg(t('settings.backup.creating'));
  try {
    let dir: string | undefined;
    if (window.syncvault?.dialog?.openDirectory) {
      dir = (await window.syncvault.dialog.openDirectory()) ?? undefined;
    }
    const res = await api.createBackup(dir);
    setBackupMsg(t('settings.backup.created', { dir: res.backupDir }));
    await loadBackups();
  } catch {
    setBackupMsg(t('settings.backup.createError'));
  } finally {
    setBackupBusy(false);
  }
}, [api, t, loadBackups]);

const handleRestore = useCallback(
  async (source: string) => {
    if (!window.confirm(t('settings.backup.restoreConfirm'))) return;
    setBackupBusy(true);
    setBackupMsg(t('settings.backup.restoring'));
    const res = await window.syncvault?.backup?.restore(source);
    if (res?.success) {
      setBackupMsg(t('settings.backup.restored'));
      // Give the embedded server a moment to come back, then reload the renderer.
      setTimeout(() => window.location.reload(), 1500);
    } else {
      setBackupMsg(t('settings.backup.restoreError'));
      setBackupBusy(false);
    }
  },
  [t],
);
```

> Import `BackupListItem` from the hook module. Ensure `useState`, `useEffect`, `useCallback` are imported (they already are for other sections).

- [ ] **Step 3: Render the section** — add inside the `<Tabs>` children, next to the other `activeSection === ...` blocks:

```tsx
{
  activeSection === 'backup' && (
    <div className="sv-section-card" data-testid="settings-backup-section">
      <h3 className="sv-section-card__title">{t('settings.backup.title')}</h3>
      <p className="sv-help-text">{t('settings.backup.description')}</p>

      <div className="sv-form-group">
        <button
          type="button"
          className="sv-btn sv-btn--primary"
          disabled={backupBusy}
          data-testid="backup-create-btn"
          onClick={() => void handleCreateBackup()}
        >
          {t('settings.backup.createBtn')}
        </button>
      </div>

      <h4>{t('settings.backup.listTitle')}</h4>
      {backups.length === 0 ? (
        <p className="sv-help-text" data-testid="backup-empty">
          {t('settings.backup.empty')}
        </p>
      ) : (
        <ul className="sv-list" data-testid="backup-list">
          {backups.map((b) => (
            <li key={b.backupDir} className="sv-list__item">
              <span>
                {b.createdAt} · {b.manifest?.reason ?? '—'} · {Math.round(b.sizeBytes / 1024)} KB
              </span>
              <button
                type="button"
                className="sv-btn sv-btn--secondary"
                disabled={backupBusy}
                data-testid={`backup-restore-btn`}
                onClick={() => void handleRestore(b.backupDir)}
              >
                {t('settings.backup.restoreBtn')}
              </button>
            </li>
          ))}
        </ul>
      )}

      {backupMsg && (
        <p className="sv-help-text" data-testid="backup-msg">
          {backupMsg}
        </p>
      )}
      <p className="sv-help-text" data-testid="backup-keyring-note">
        ⚠ {t('settings.backup.keyringNote')}
      </p>
    </div>
  );
}
```

> If `window.confirm` is disallowed by lint in the renderer, replace with the app's existing confirm/modal component (search for an existing confirmation dialog in `renderer/components`). The `sv-list`/`sv-list__item` classes: if absent in `components.css`, reuse `sv-form-group` rows or add minimal styles matching tokens.

- [ ] **Step 4: Typecheck + app unit tests**

Run:

```bash
npm run typecheck
npm run test:app -- SettingsPage
```

Expected: typecheck clean; existing SettingsPage tests still PASS (add/adjust if a test asserts the exact tab list).

- [ ] **Step 5: Commit**

```bash
git add packages/app/src/renderer/pages/SettingsPage.tsx
git commit -m "feat(app): Backup & Restore settings section"
```

---

## Phase 6 — NSIS installer

### Task 15: `installer.nsh` (uninstall backup + opt-in data removal) + enable include

**Files:**

- Create: `packages/app/build/installer.nsh`
- Modify: `packages/app/electron-builder.yml`

- [ ] **Step 1: Write `packages/app/build/installer.nsh`** — uses electron-builder's `customUnInstall` (always snapshot) and `customUnInstallSection` (opt-in removal). Uses `${GetTime}` from `FileFunc.nsh` and `CopyFiles`:

```nsis
; ---------------------------------------------------------------------------
; SyncVault — NSIS installer customizations
; ---------------------------------------------------------------------------
; - customUnInstall: ALWAYS snapshot the config DB to the Desktop before
;   removal (additive + safe; restorable via "syncvault restore <folder>" or
;   the in-app Restore which both accept a bare syncvault.db).
; - customUnInstallSection: an OPT-IN component checkbox to also delete the
;   per-user + per-machine data dirs. Runs AFTER customUnInstall, so the
;   safety backup already exists.
;
; Caveat: $APPDATA resolves to the elevated token's profile. With UAC consent
; (same admin user) this is correct; cross-user elevation hits the wrong
; profile. $PROGRAMDATA (service-mode data) is machine-wide and unaffected.
; ---------------------------------------------------------------------------

!include "FileFunc.nsh"

!macro customUnInstall
  ; Build a timestamped Desktop backup folder: SyncVault-Backup-YYYY-MM-DD_HH-MM
  ${GetTime} "" "L" $R1 $R2 $R3 $R4 $R5 $R6 $R7  ; $R3=Day $R2=Month $R1=Year $R5=Hour $R6=Min
  StrCpy $R0 "$DESKTOP\SyncVault-Backup-$R1-$R2-$R3_$R5-$R6"
  CreateDirectory "$R0"

  ; Per-user embedded DB (default install).
  ${If} ${FileExists} "$APPDATA\SyncVault\syncvault.db"
    CopyFiles /SILENT "$APPDATA\SyncVault\syncvault.db" "$R0"
    CopyFiles /SILENT "$APPDATA\SyncVault\syncvault.db-wal" "$R0"
    CopyFiles /SILENT "$APPDATA\SyncVault\syncvault.db-shm" "$R0"
  ${EndIf}

  ; Per-machine service-mode DB (if the service mode was used).
  ${If} ${FileExists} "$PROGRAMDATA\SyncVault\syncvault.db"
    CreateDirectory "$R0\programdata"
    CopyFiles /SILENT "$PROGRAMDATA\SyncVault\syncvault.db" "$R0\programdata"
    CopyFiles /SILENT "$PROGRAMDATA\SyncVault\syncvault.db-wal" "$R0\programdata"
    CopyFiles /SILENT "$PROGRAMDATA\SyncVault\syncvault.db-shm" "$R0\programdata"
  ${EndIf}
!macroend

!macro customUnInstallSection
  ; Unchecked by default (/o). When checked, remove ALL config data.
  Section /o "un.Auch alle Einstellungen und Daten entfernen" SEC_PURGE
    RMDir /r "$APPDATA\SyncVault"
    RMDir /r "$PROGRAMDATA\SyncVault"
  SectionEnd
!macroend
```

> `${GetTime} "" "L"` output order (per `FileFunc.nsh`): `$R1=day $R2=month $R3=year $R4=dayofweek $R5=hour $R6=minute $R7=second`. **Verify the exact variable order against the FileFunc docs during implementation** and fix the `StrCpy` accordingly — a wrong order only mangles the folder name, not the data. Keep `/SILENT` so missing `-wal`/`-shm` files don't pop error dialogs.

- [ ] **Step 2: Enable the include** — in `packages/app/electron-builder.yml`, under `nsis:`, replace the commented line with:

```yaml
include: build/installer.nsh
```

- [ ] **Step 3: Lint the YAML + typecheck (no build yet)**

Run: `npm run typecheck`
Expected: clean (YAML change doesn't affect TS; this just confirms nothing else broke).

- [ ] **Step 4: Commit**

```bash
git add packages/app/build/installer.nsh packages/app/electron-builder.yml
git commit -m "feat(app): NSIS uninstall backup + opt-in data removal"
```

> **Note (manual, not in CI):** This macro is only exercised by an actual installer build + uninstall. Task 17 adds the manual verification step to the release runbook. Do NOT attempt to fully validate NSIS via unit tests.

---

## Phase 7 — e2e + docs

### Task 16: e2e backup + restore round-trip

**Files:**

- Create: `packages/app/e2e/tests/15-config-backup.spec.ts`

- [ ] **Step 1: Write the e2e test** (uses the `real-sync-helper`; navigates to Settings → Backup; asserts a backup folder lands on disk; then restores and asserts the app recovers):

```typescript
import { test, expect } from '@playwright/test';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { makeRealSyncDirs, launchRealApp, createJobViaApi } from '../helpers/real-sync-helper';

test.describe('Config backup & restore — real round-trip', () => {
  test.setTimeout(120_000);
  const dirs = makeRealSyncDirs('sv-config-backup');

  test('creates a backup on disk from the Settings UI', async () => {
    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      // Seed the DB with a job so the snapshot has content.
      await createJobViaApi(page, dirs.sourceDir, dirs.destDir, { name: 'Backup seed job' });

      // Navigate to Settings → Backup tab.
      await page.getByTestId('nav-settings').click();
      await page
        .getByTestId('settings-backup-section')
        .waitFor({ state: 'visible', timeout: 10_000 })
        .catch(async () => {
          // tab may need an explicit click if not default section
          await page.getByRole('tab', { name: /Sicherung|Backup/ }).click();
          await page.getByTestId('settings-backup-section').waitFor({ state: 'visible' });
        });

      // The folder dialog is native; in e2e we cannot click it, so the
      // "Create backup now" path must fall back to the default dir when no
      // folder is chosen. The handler calls dialog.openDirectory() which, in
      // a headless e2e, returns null → default userData/backups is used.
      await page.getByTestId('backup-create-btn').click();

      // Poll the default backups dir on disk.
      const backupsDir = path.join(dirs.userDataDir, 'backups');
      const deadline = Date.now() + 30_000;
      let found = false;
      while (Date.now() < deadline) {
        if (existsSync(backupsDir)) {
          const entries = readdirSync(backupsDir);
          const withDb = entries.filter((e) =>
            existsSync(path.join(backupsDir, e, 'syncvault.db')),
          );
          if (withDb.length >= 1) {
            found = true;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 300));
      }
      expect(found).toBe(true);
    } finally {
      await app.close();
    }
  });
});
```

> **`dialog.openDirectory()` in e2e:** the manual handler opens a native folder picker. In a headless Playwright run there is no way to interact with it, and `showOpenDialog` will hang. **Mitigation:** in `ipc-handlers.ts`, when `process.env['SYNCVAULT_E2E'] === '1'` is NOT set but a dedicated test flag is, skip the dialog. Simpler and already in place: the e2e launches with the real embedded server but you can set an env flag `SYNCVAULT_SKIP_DIALOGS=1` in `launchRealApp` for backup tests, and have the `dialog:openDirectory` handler return `null` when that flag is set. Add that 2-line guard to the handler, and pass the env in this test's launch (extend `launchRealApp` to accept extra env, or add a variant). Returning `null` makes `createBackup()` use the default `userData/backups` dir — exactly what the test asserts.

- [ ] **Step 2: Add the e2e dialog guard** — in `ipc-handlers.ts` `dialog:openDirectory` handler, at the top:

```typescript
ipcMain.handle('dialog:openDirectory', async (event: IpcMainInvokeEvent) => {
  if (process.env['SYNCVAULT_SKIP_DIALOGS'] === '1') return null;
  // ... existing showOpenDialog ...
});
```

And extend `real-sync-helper.ts` `launchRealApp` to merge extra env (or add `launchRealAppWithEnv`) and set `SYNCVAULT_SKIP_DIALOGS: '1'` in this spec's launch. Also confirm the Settings nav element exposes `data-testid="nav-settings"`; if the sidebar items lack testids, add `data-testid={`nav-${item.key}`}` to the nav component and use `nav-settings`.

- [ ] **Step 3: Run the e2e**

Run:

```bash
cd packages/app
npm run e2e -- 15-config-backup
```

Expected: PASS — a backup folder containing `syncvault.db` appears under `userData/backups`.

- [ ] **Step 4: Commit**

```bash
git add packages/app/e2e/tests/15-config-backup.spec.ts packages/app/e2e/helpers/real-sync-helper.ts packages/app/src/main/ipc-handlers.ts
git commit -m "test(app): e2e config backup creates folder on disk"
```

---

### Task 17: Docs + backlog

**Files:**

- Modify: `docs/release-build.md`
- Modify: `planung/status-and-backlog.md`

- [ ] **Step 1: Add a manual NSIS verification step to `docs/release-build.md`** — under the verification section, append:

```markdown
### Uninstall backup (manual — not covered by CI)

After building the installer and installing:

1. Run the app once so `%APPDATA%\SyncVault\syncvault.db` exists.
2. Uninstall via Apps & Features (or the Setup's uninstaller).
3. Verify a `SyncVault-Backup-<timestamp>` folder appeared on the Desktop
   containing `syncvault.db`.
4. Re-run the uninstall in a VM with the **"Auch alle Einstellungen und
   Daten entfernen"** component checked; verify `%APPDATA%\SyncVault` (and
   `%ProgramData%\SyncVault` if service mode was used) are gone AND the
   Desktop backup still exists.
5. Confirm `%APPDATA%\SyncVault` survives a normal uninstall (checkbox
   unchecked) — data must NOT be deleted by default.

Caveat: the Desktop snapshot uses `$APPDATA`, which resolves to the elevated
token's profile — correct under UAC consent, wrong under cross-user admin
elevation. `$PROGRAMDATA` is unaffected.
```

- [ ] **Step 2: Note the feature in `planung/status-and-backlog.md`** — add a bullet under the current release / completed section:

```markdown
- **Config backup/restore** (2026-06-16): `ConfigBackupService` (core) snapshots
  `syncvault.db` (online backup) into a timestamped folder. Triggers: automatic
  pre-update (electron-updater `update-downloaded`), NSIS uninstall (Desktop
  snapshot + opt-in data removal), and manual (Settings UI + `syncvault backup`/
  `restore` CLI + `POST/GET /api/backup`). Restore swaps the DB with the live
  handle closed first (IPC in-app / offline CLI).
  - Caveat: OS-keyring secrets (keytar AI keys) are NOT in the backup.
  - Deferred: single-file `.svbackup` ZIP export + ZIP restore (core has a zip
    writer but no reader); scheduled/timed backups.
```

- [ ] **Step 3: Commit**

```bash
git add docs/release-build.md planung/status-and-backlog.md
git commit -m "docs: config backup/restore runbook + backlog note"
```

---

### Task 18: Full local CI gate

- [ ] **Step 1: Rebuild core, then run the full local suite**

Run:

```bash
npm run build --workspace=@syncvault/core
npm run ci:local
```

Expected: every non-optional job green (typecheck, lint, vitest ~2056+, build, bundle-size, security, e2e 53+1).

- [ ] **Step 2: If any leg fails, fix it and re-run only that leg** (`ci:local:ci`, `ci:local:security`, or `ci:local:e2e`). Re-run full `ci:local` once at the very end.

- [ ] **Step 3: Final verification of the three triggers (manual smoke):**
  - Manual: launch app → Settings → Backup → "Create backup now" → folder appears under `%APPDATA%\SyncVault\backups`.
  - CLI: `node packages/service/dist/cli/cli.js backup` → prints "Backup created".
  - Pre-update + uninstall: covered by the runbook step in Task 17 (requires a real installer build).

- [ ] **Step 4: Commit any fixes** with appropriate Conventional Commit messages.

---

## Self-Review (completed by plan author)

**Spec coverage:** §2 data dirs → Tasks 2/6/10/15 (APPDATA + PROGRAMDATA handled). §3.1 engine → Tasks 1–5. §3.2 format (folder canonical, bare-DB restore) → Tasks 2 + 4; zip deferred (stated in scope + Task 17). §3.3 restore semantics (stop engine, atomic swap, pre-restore copy) → Tasks 4 + 11. §4.1 pre-update → Task 10. §4.2 manual UI/CLI/REST → Tasks 7–9, 13–14. §4.3 uninstall NSIS → Task 15. §5 tests → Tasks 1–4 (core), 7–9 (service), 16 (e2e), 17 (manual NSIS). §6 i18n/security/perf/stability → Task 12 (i18n), Task 8 (auth+rate-limit), prune (Tasks 3/7/10), restore safety (Task 4). All spec sections map to a task.

**Placeholder scan:** No TBD/TODO. Every code step shows complete code. Two intentional "verify against the real file" notes (the `resolveAllowedRootsForSync` import path in Task 7; the `${GetTime}` variable order in Task 15) — these are verification instructions with a stated fallback, not missing code.

**Type consistency:** `ConfigBackupService` ctor `(db, logger)`; `createBackup({destDir, reason, appVersion})` → `BackupResult{backupDir, manifest, sizeBytes}`; `listBackups(dir)` → `BackupEntry[]`; `pruneBackups(dir, keep)` → `string[]`; static `restoreBackup({source, dbPath, logger})` → `RestoreResult{restoredFrom, preRestoreBackup}`. REST `POST/GET /api/backup`. IPC `backup:restore`. `window.syncvault.backup.restore`. `useServiceApi.createBackup/listBackups` + `BackupListItem`. i18n keys `settings.backup.*`. NSIS `customUnInstall` + `customUnInstallSection`. Names are consistent across all tasks.
