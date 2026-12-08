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

import fssync from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import Database from 'better-sqlite3';
import type { StructuredLogger } from '../logging/structured-logger.js';
import { ConfigBackupError, ConfigRestoreRefusedError } from '../models/errors.js';
import { LATEST_SCHEMA_VERSION, createDatabase } from '../db/database.js';
import { RunStatus } from '../models/types.js';
import { parseUncPath } from '../models/unc-path.js';

const DB_FILE_NAME = 'syncvault.db';
const SIDECARS = ['-wal', '-shm'] as const;
export const KEYRING_NOTE =
  'OS-keyring secrets (e.g. AI API keys via keytar) are NOT part of this backup.';

export interface BackupManifest {
  /** The version that WROTE the snapshot (the one running at the time). */
  appVersion: string;
  /**
   * Review 2026-11-12 #192: for a pre-update snapshot, the version the
   * update installs. Older backups have none.
   */
  targetVersion?: string;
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
  /**
   * Settings rows that are never taken from a snapshot
   * ({@link RESTORE_RESET_SETTINGS}), always all of them: the service mints a
   * new token at its next start and paired apps must be paired again.
   */
  resetSettings: readonly string[];
  /**
   * Review 2026-11-12 #96: what happened to the backup ledger and the undo
   * table. `carried-over`: the live rows replaced the snapshot's.
   * `kept-from-snapshot`: the live database could not be read, so the
   * snapshot's rows stand (logged as a warning). `none`: there was no live
   * database with those tables.
   */
  operationalState: OperationalState;
}

export type OperationalState = 'carried-over' | 'kept-from-snapshot' | 'none';

/**
 * Tables that describe state on disk rather than configuration (#96): the
 * archives a Sicherung wrote and the files in the undo trash. A restore
 * takes them from the LIVE database, never from the snapshot — a snapshot's
 * ledger forgets every archive made since (retention never prunes them, the
 * history no longer lists them) and its undo table forgets every trash file.
 */
const OPERATIONAL_TABLES = ['backup_artifacts', 'undo_items'] as const;

/**
 * Review 2026-11-12 #45: settings a restore never takes from the snapshot —
 * the service's master token and the hashes of its paired clients. Taken
 * along, a client revoked after the snapshot regained full control of the
 * service and a rotated token became live again. Removed instead, the service
 * issues a new token at its next start (authPlugin) and pairing starts over —
 * which is what the backup manifest's secrets note already promises. The
 * service spec `settings-keys.spec.ts` checks the list against SENSITIVE_KEYS.
 */
export const RESTORE_RESET_SETTINGS: readonly string[] = ['auth_token', 'auth_clients'];

/**
 * Review 2026-11-12 #169: the reason on a run that was running or paused when
 * the snapshot was taken. The restore closes such a run as Cancelled — the
 * start-up sweep would otherwise report a failure that never happened (and
 * walk the job's folders for temp files), and a paused run would come back
 * with a plan that no longer matches the disk.
 */
export const RUN_RESTORED_SNAPSHOT_CODE = 'RUN_RESTORED_SNAPSHOT';

/** Tables every SyncVault database has had since schema version 1. */
const REQUIRED_TABLES = ['schema_version', 'jobs', 'settings'] as const;

/**
 * #97: refuse what this build cannot run on. The readonly handle sees the
 * committed content of a `-wal` beside the file, which is what is restored.
 */
function assertRestorable(probe: Database.Database): void {
  const integrity = probe.pragma('integrity_check', { simple: true });
  if (integrity !== 'ok') {
    throw new ConfigBackupError('restore', `integrity_check failed: ${String(integrity)}`);
  }
  const present = new Set(
    (
      probe
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${REQUIRED_TABLES.map(() => '?').join(', ')})`,
        )
        .all(...REQUIRED_TABLES) as { name: string }[]
    ).map((r) => r.name),
  );
  if (REQUIRED_TABLES.some((t) => !present.has(t))) {
    throw new ConfigRestoreRefusedError('not-a-syncvault-db');
  }
  const row = probe.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as
    { ver: number | null } | undefined;
  const version = row?.ver ?? null;
  if (version === null) throw new ConfigRestoreRefusedError('not-a-syncvault-db');
  if (version > LATEST_SCHEMA_VERSION) throw new ConfigRestoreRefusedError('schema-too-new');
}

/** A trigger or view as `sqlite_master` lists it. */
interface SchemaObject {
  type: string;
  name: string;
  sql: string | null;
}

function triggersAndViews(db: Database.Database): SchemaObject[] {
  return db
    .prepare(`SELECT type, name, sql FROM sqlite_master WHERE type IN ('trigger', 'view')`)
    .all() as SchemaObject[];
}

let ownTriggersAndViews: ReadonlySet<string> | undefined;

/**
 * The triggers and views SyncVault's own migrations create, read from a
 * freshly migrated in-memory database — never a hand-written list that drifts
 * from the schema. Today there are none. Keyed by type, name and exact SQL.
 */
function ownSchemaObjects(): ReadonlySet<string> {
  if (ownTriggersAndViews === undefined) {
    const fresh = createDatabase(':memory:');
    try {
      ownTriggersAndViews = new Set(triggersAndViews(fresh).map(schemaKey));
    } finally {
      fresh.close();
    }
  }
  return ownTriggersAndViews;
}

function schemaKey(o: SchemaObject): string {
  return `${o.type}\u0000${o.name}\u0000${o.sql ?? ''}`;
}

/**
 * Security follow-up to #45: a crafted snapshot can carry its own trigger
 * (`BEFORE DELETE ON settings … RAISE(IGNORE)` keeps the token through the
 * scrub; an `AFTER INSERT ON jobs` one plants a known token later) or view.
 * SyncVault writes neither beyond what its migrations create, so any other
 * one means the file is not a SyncVault database as SyncVault writes it.
 */
function assertNoForeignSchemaObjects(db: Database.Database): void {
  const own = ownSchemaObjects();
  if (triggersAndViews(db).some((o) => !own.has(schemaKey(o)))) {
    throw new ConfigRestoreRefusedError('not-a-syncvault-db');
  }
}

/**
 * #97: a backup folder's manifest names the snapshot's checksum and schema.
 * A missing or unreadable manifest (bare file, old backup) is no refusal —
 * the content checks still run.
 */
async function assertManifestMatches(folder: string, snapshot: string): Promise<void> {
  let manifest: unknown;
  try {
    manifest = JSON.parse(await fsp.readFile(path.join(folder, 'manifest.json'), 'utf-8'));
  } catch {
    return;
  }
  if (typeof manifest !== 'object' || manifest === null) return;
  const { sha256, schemaVersion } = manifest as Record<string, unknown>;
  if (typeof schemaVersion === 'number' && schemaVersion > LATEST_SCHEMA_VERSION) {
    throw new ConfigRestoreRefusedError('schema-too-new');
  }
  if (typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256)) {
    const actual = await sha256File(snapshot);
    if (actual.sha256 !== sha256) throw new ConfigRestoreRefusedError('manifest-mismatch');
  }
}

/** An SQL identifier in double quotes, any `"` inside doubled. */
function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Security follow-up to #45/#97: build the restored database at `target`
 * from SyncVault's OWN schema and copy only the DATA of the migrated
 * `stage` into it. No DDL of the snapshot reaches the live file — not a
 * settings column with a DEFAULT, CHECK or generated value, not an extra
 * table, column or partial index, not a column type with another affinity.
 *
 * Per table of the target (not `sqlite_*`, not `schema_version`, which the
 * target's migrations wrote themselves): the target's columns that the
 * stage's table also has. A table the stage lacks stays empty. Foreign keys
 * are off for the copy (tables are filled in any order); violations found
 * afterwards are logged, not refused — an old database may hold orphans,
 * and the restore before this one carried them along unchecked as well.
 */
function copyDataFromStage(stage: string, target: string, logger: StructuredLogger): void {
  // #168: a new, empty file — nothing to check.
  const db = createDatabase(target, { skipHealthCheck: true });
  try {
    const tables = (
      db
        .prepare(
          `SELECT name FROM main.sqlite_master
            WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name <> 'schema_version'
            ORDER BY name`,
        )
        .all() as { name: string }[]
    ).map((r) => r.name);
    db.pragma('foreign_keys = OFF');
    db.prepare('ATTACH DATABASE ? AS snap').run(stage);
    try {
      const columnsOf = db.prepare('SELECT name FROM pragma_table_info(?, ?)');
      const hasTable = db.prepare(
        `SELECT 1 FROM snap.sqlite_master WHERE type = 'table' AND name = ?`,
      );
      db.transaction(() => {
        for (const table of tables) {
          if (hasTable.get(table) === undefined) continue;
          const own = (columnsOf.all(table, 'main') as { name: string }[]).map((c) => c.name);
          const theirs = new Set(
            (columnsOf.all(table, 'snap') as { name: string }[]).map((c) => c.name.toLowerCase()),
          );
          const cols = own
            .filter((c) => theirs.has(c.toLowerCase()))
            .map(quoteIdent)
            .join(', ');
          if (cols === '') continue;
          const t = quoteIdent(table);
          db.exec(`INSERT INTO main.${t} (${cols}) SELECT ${cols} FROM snap.${t}`);
        }
      })();
    } finally {
      db.exec('DETACH DATABASE snap');
      db.pragma('foreign_keys = ON');
    }
    const violations = db.pragma('foreign_key_check') as unknown[];
    if (violations.length > 0) {
      logger.warn('Config restore: the snapshot holds rows whose reference is missing', {
        violations: violations.length,
      });
    }
    // One self-contained file: no -wal beside the temp to be left behind.
    db.pragma('journal_mode = DELETE');
  } finally {
    db.close();
  }
}

function tableColumns(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
}

type Row = Record<string, unknown>;

function insertRow(db: Database.Database, table: string, row: Row, columns: string[]): void {
  db.prepare(
    `INSERT OR IGNORE INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
  ).run(...columns.map((c) => row[c] ?? null));
}

/**
 * Review S1: a share row whose stored `unc_key` is not the key its own
 * `unc_root` derives to (or whose root is no plain UNC path) cannot come from
 * SyncVault — it is dropped, so no lookup by key can land on another server.
 */
function dropInconsistentShares(db: Database.Database, logger: StructuredLogger): void {
  const shares = db.prepare('SELECT id, unc_root, unc_key FROM network_shares').all() as {
    id: string;
    unc_root: unknown;
    unc_key: unknown;
  }[];
  const del = db.prepare('DELETE FROM network_shares WHERE id = ?');
  let dropped = 0;
  for (const share of shares) {
    const parsed = typeof share.unc_root === 'string' ? parseUncPath(share.unc_root) : null;
    if (parsed?.ok === true && parsed.value.key === share.unc_key) continue;
    del.run(share.id);
    dropped++;
  }
  if (dropped > 0) {
    logger.warn('Config restore: dropped network shares whose key does not match their path', {
      dropped,
    });
  }
}

/**
 * #96: replace the backup ledger and the undo table of the restored copy at
 * `target` with the rows of the moved-aside live database at `live`. The
 * copy is migrated first, so its columns are the live ones. An undo entry
 * keeps its run when that run's job or Sicherung exists in the restored
 * configuration (the run row is carried along, without its log); otherwise
 * it stays restorable without a run (`run_id` NULL — the Undo page joins
 * runs with LEFT JOIN).
 */
function carryOverOperationalState(
  live: string,
  target: string,
  logger: StructuredLogger,
): OperationalState {
  let rows: { artifacts: Row[]; undo: Row[]; runs: Map<string, Row>; shares: Row[] };
  // Reading a WAL database creates a -shm (and maybe an empty -wal) beside
  // it, and rewrites a -shm that was there. The live database must stay
  // exactly as it was — it stays live when the restore fails, and undoRestore
  // puts it back with its own sidecars — so whatever the read created goes
  // and a -shm that was there gets its bytes back. A read-only connection
  // never writes the -wal.
  const createdSidecars = SIDECARS.filter((ext) => !fssync.existsSync(`${live}${ext}`));
  const shmBefore = createdSidecars.includes('-shm') ? null : fssync.readFileSync(`${live}-shm`);
  try {
    const source = new Database(live, { readonly: true, fileMustExist: true });
    try {
      const present = OPERATIONAL_TABLES.filter(
        (t) =>
          source.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(t) !==
          undefined,
      );
      if (present.length !== OPERATIONAL_TABLES.length) return 'none';
      // #65: in recording order, so the restored rowids keep it.
      const artifacts = source
        .prepare('SELECT * FROM backup_artifacts ORDER BY rowid')
        .all() as Row[];
      const undo = source.prepare('SELECT * FROM undo_items').all() as Row[];
      const runs = new Map<string, Row>();
      const runById = source.prepare('SELECT * FROM runs WHERE id = ?');
      for (const u of undo) {
        if (typeof u.run_id === 'string' && !runs.has(u.run_id)) {
          const run = runById.get(u.run_id) as Row | undefined;
          if (run) runs.set(u.run_id, run);
        }
      }
      // Review D4: the passwords of the shares the live database knows —
      // DPAPI blobs of THIS engine account, readable after the restore. A
      // share the live database does not know keeps none (scrubbed above).
      const hasShares =
        source
          .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'network_shares'`)
          .get() !== undefined;
      const hasScope = hasShares && tableColumns(source, 'network_shares').includes('secret_scope');
      const shares = hasShares
        ? (source
            .prepare(
              `SELECT unc_key, unc_root, username, secret_blob, ${hasScope ? 'secret_scope' : 'NULL AS secret_scope'}
               FROM network_shares WHERE secret_blob IS NOT NULL`,
            )
            .all() as Row[])
        : [];
      rows = { artifacts, undo, runs, shares };
    } finally {
      source.close();
    }
  } catch (err) {
    // The damaged live database of #99 is exactly the case a restore is for.
    logger.warn(
      "Config restore: the backup ledger and undo entries of the current database could not be read; the snapshot's are kept",
      { error: err instanceof Error ? err.message : String(err) },
    );
    return 'kept-from-snapshot';
  } finally {
    for (const ext of createdSidecars) fssync.rmSync(`${live}${ext}`, { force: true });
    if (shmBefore !== null) fssync.writeFileSync(`${live}-shm`, shmBefore);
  }

  // #168: written by copyDataFromStage in this same restore.
  const db = createDatabase(target, { skipHealthCheck: true });
  try {
    const artifactColumns = tableColumns(db, 'backup_artifacts');
    const undoColumns = tableColumns(db, 'undo_items');
    const runColumns = tableColumns(db, 'runs');
    const hasRun = db.prepare('SELECT 1 FROM runs WHERE id = ?');
    const hasJob = db.prepare('SELECT 1 FROM jobs WHERE id = ?');
    const hasWorkflow = db.prepare('SELECT 1 FROM workflows WHERE id = ?');
    db.transaction(() => {
      db.exec('DELETE FROM undo_items');
      db.exec('DELETE FROM backup_artifacts');
      for (const a of rows.artifacts) insertRow(db, 'backup_artifacts', a, artifactColumns);
      for (const u of rows.undo) {
        let runId = typeof u.run_id === 'string' ? u.run_id : null;
        if (runId !== null && hasRun.get(runId) === undefined) {
          const run = rows.runs.get(runId);
          const owned =
            run !== undefined &&
            ((typeof run.job_id === 'string' && hasJob.get(run.job_id) !== undefined) ||
              (typeof run.workflow_id === 'string' &&
                hasWorkflow.get(run.workflow_id) !== undefined));
          if (run !== undefined && owned) insertRow(db, 'runs', run, runColumns);
          else runId = null;
        }
        insertRow(db, 'undo_items', { ...u, run_id: runId }, undoColumns);
      }
      // The user name goes with its password: they are one credential.
      // Review S1: only onto a restored row whose ROOT is the live row's
      // root (case-insensitive) — never by key alone; a crafted snapshot row
      // could carry the live key under another server's root. (Rows whose
      // key does not derive from their root were dropped before this.)
      const keepSecret = db.prepare(
        'UPDATE network_shares SET username = ?, secret_blob = ?, secret_scope = ? WHERE unc_key = ? AND lower(unc_root) = lower(?)',
      );
      for (const share of rows.shares) {
        keepSecret.run(
          share.username,
          share.secret_blob,
          share.secret_scope,
          share.unc_key,
          share.unc_root,
        );
      }
    })();
    // One self-contained file again before it is moved into place.
    db.pragma('journal_mode = DELETE');
  } finally {
    db.close();
  }
  return 'carried-over';
}

/**
 * Shape of a folder name `createBackup` generates:
 * `<reason>-<appVersion>-YYYYMMDD-HHMMSS`, both prefixes already reduced to
 * `[\w.-]`.
 */
const GENERATED_NAME = /^[\w.-]+-\d{8}-\d{6}$/;

/**
 * SEC-13: true only for a folder this service created — generated name AND a
 * manifest carrying our own fields. The backup folder is user-chosen, so a
 * file called `syncvault.db` proves nothing: before v0.10 pruneBackups
 * recursively deleted any subfolder that contained one.
 */
function isOwnBackup(entry: BackupEntry): boolean {
  const m = entry.manifest;
  return (
    GENERATED_NAME.test(path.basename(entry.backupDir)) &&
    m !== null &&
    m.dbFileName === DB_FILE_NAME &&
    m.keyringNote === KEYRING_NOTE &&
    typeof m.sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(m.sha256) &&
    typeof m.createdAt === 'string'
  );
}

/**
 * SHA-256 and size of a file, streamed (review 2026-11-12 #193). Reading the
 * database whole cost its full size in memory on every backup, and past
 * 2 GiB `readFile` throws ERR_FS_FILE_TOO_LARGE — every backup failed.
 */
export async function sha256File(p: string): Promise<{ sha256: string; sizeBytes: number }> {
  const hash = createHash('sha256');
  let sizeBytes = 0;
  const input = fssync.createReadStream(p);
  input.on('data', (chunk: Buffer | string) => {
    sizeBytes += chunk.length;
  });
  await pipeline(input, hash);
  return { sha256: hash.digest('hex'), sizeBytes };
}

/** Filesystem-safe timestamp `YYYYMMDD-HHMMSS`. */
function stamp(d: Date = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

/** Beside the database while a restore has the live file moved aside (#72). */
export function restoreJournalPath(dbPath: string): string {
  return `${dbPath}.restore-pending`;
}

/** A RegExp source for `text`, every special character escaped. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const STAMP = '\\d{8}-\\d{6}';

/**
 * #72: name the moved-aside file and the temp copy before the live file
 * moves. Basenames only — the next start resolves them beside `dbPath` and
 * accepts nothing else. Flushed to disk, or a power loss could keep the
 * renames and lose the journal.
 */
async function writeRestoreJournal(dbPath: string, preRestore: string, tmp: string): Promise<void> {
  const handle = await fsp.open(restoreJournalPath(dbPath), 'w');
  try {
    await handle.writeFile(
      JSON.stringify({ preRestore: path.basename(preRestore), tmp: path.basename(tmp) }),
    );
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function removeRestoreJournal(dbPath: string): Promise<void> {
  await fsp.rm(restoreJournalPath(dbPath), { force: true });
}

/** What {@link ConfigBackupService.recoverInterruptedRestore} found. */
/**
 * `pending`: a journal is there but could not be read, or the moved-aside
 * database could not be put back. The journal stays; the caller must NOT open
 * (and thereby create) the database — the next start tries again.
 */
export type InterruptedRestoreOutcome =
  'none' | 'finished' | 'rolled-back' | 'unusable-journal' | 'pending';

/** List backup folders under `dir`, newest first (by manifest.createdAt, mtime fallback). */
function listBackupsIn(dir: string): BackupEntry[] {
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

    let manifest: BackupManifest | null;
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
      createdAt:
        typeof manifest?.createdAt === 'string' ? manifest.createdAt : st.mtime.toISOString(),
      sizeBytes,
    });
  }
  return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** An own backup folder (SEC-13) that is not a symlink to somewhere else. */
function isOwnUnlinkedBackup(e: BackupEntry): boolean {
  // A symlinked "backup" folder points somewhere we never wrote.
  try {
    return !fssync.lstatSync(e.backupDir).isSymbolicLink() && isOwnBackup(e);
  } catch {
    return false;
  }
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
    targetVersion?: string;
  }): Promise<BackupResult> {
    const { destDir, reason, appVersion, targetVersion } = opts;
    const safeReason = reason.replace(/[^\w.-]/g, '_');
    const safeVer = appVersion.replace(/[^\w.-]/g, '_');
    const backupDir = path.join(destDir, `${safeReason}-${safeVer}-${stamp()}`);

    let created = false;
    try {
      await fsp.mkdir(destDir, { recursive: true });
      // Exclusive: what fails below removes only a folder this call made.
      await fsp.mkdir(backupDir);
      created = true;
      const dbDest = path.join(backupDir, DB_FILE_NAME);
      await this.db.backup(dbDest);

      // SyncVault tracks schema version in the `schema_version` table
      // (database.ts runMigrations: SELECT MAX(version)), NOT the user_version
      // pragma — which is never set, so reading it would record 0 on every
      // real DB. Read the table; guard for non-SyncVault DBs where it's absent.
      let schemaVersion = 0;
      try {
        const row = this.db.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as
          { ver: number | null } | undefined;
        schemaVersion = row?.ver ?? 0;
      } catch {
        schemaVersion = 0; // table absent (non-SyncVault DB) — record 0 rather than throw
      }
      const { sha256, sizeBytes } = await sha256File(dbDest);

      const manifest: BackupManifest = {
        appVersion,
        ...(targetVersion === undefined ? {} : { targetVersion }),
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
        sizeBytes,
      });
      return { backupDir, manifest, sizeBytes };
    } catch (err) {
      // A snapshot cut short (the install-time one runs under a time limit
      // that closes the DB) left a partial DB without a manifest — listed as
      // the newest restorable backup and never pruned. It goes.
      if (created) {
        await fsp.rm(backupDir, { recursive: true, force: true }).catch((rmErr: unknown) => {
          this.logger.warn('Could not remove an incomplete config backup', {
            backupDir,
            error: rmErr instanceof Error ? rmErr.message : String(rmErr),
          });
        });
      }
      throw new ConfigBackupError('create', err instanceof Error ? err.message : String(err));
    }
  }

  /** List backup folders under `dir`, newest first (by manifest.createdAt, mtime fallback). */
  listBackups(dir: string): BackupEntry[] {
    return listBackupsIn(dir);
  }

  /**
   * Review 2026-11-12 #99: the newest snapshot (pre-update or manual) under
   * `dir` that this build can restore — one of our own folders, not a link,
   * not from a newer schema. Needs no database handle: it is asked exactly
   * when the live database cannot be opened. `null` when there is none.
   */
  static newestRestorableBackup(dir: string): BackupEntry | null {
    for (const entry of listBackupsIn(dir)) {
      if (!isOwnUnlinkedBackup(entry)) continue;
      const version = entry.manifest?.schemaVersion;
      if (typeof version === 'number' && version > LATEST_SCHEMA_VERSION) continue;
      return entry;
    }
    return null;
  }

  /**
   * Restore the DB at `dbPath` from `source` (a backup folder or a bare
   * syncvault.db). The CALLER must have closed any live DB handle on
   * `dbPath` first.
   *
   * Every check runs before anything is moved (#97): a refused source leaves
   * the live DB as it was. The snapshot is written through SQLite's backup
   * API into a private stage file beside `dbPath` — so a `-wal` beside the
   * source is included — a stage holding a trigger or view SyncVault does
   * not create is refused, and the stage is migrated to the current schema.
   * No DDL of the snapshot ever goes live: a temp file is created fresh by
   * SyncVault's own migrations and only the stage's DATA is copied into it.
   * The service token and paired clients are removed from it (#45) and
   * proved gone, the live backup ledger and undo rows are carried into it
   * (#96 — read-only, before anything moves), a journal is written, the
   * current DB (+ -wal/-shm) is renamed aside, and the temp file is renamed
   * into place (#72: a kill in between is undone at the next start by
   * {@link recoverInterruptedRestore}). The stage is removed on every path.
   */
  static async restoreBackup(opts: {
    source: string;
    dbPath: string;
    logger: StructuredLogger;
  }): Promise<RestoreResult> {
    const { source, dbPath, logger } = opts;
    // Review 2026-11-12 #147: never open a share (\\host, //host or a mix of
    // both separators) — Windows would log on to that host as the user.
    if (/^[\\/]{2}/.test(source)) {
      throw new ConfigBackupError('restore', 'A network path is not accepted as a restore source');
    }
    let preRestore: string | null = null;
    let journal = false;
    const tmp = `${dbPath}.restore-tmp-${stamp()}`;
    const stage = `${dbPath}.restore-stage-${stamp()}`;
    try {
      const st = await fsp.stat(source);
      const snapshot = st.isDirectory() ? path.join(source, DB_FILE_NAME) : source;
      if (!fssync.existsSync(snapshot)) {
        throw new ConfigBackupError('restore', `No ${DB_FILE_NAME} found at ${snapshot}`);
      }
      // Guard against restoring a file onto itself (would destroy the only copy).
      if (path.resolve(snapshot) === path.resolve(dbPath)) {
        throw new ConfigBackupError('restore', 'source and dbPath resolve to the same file');
      }
      if (st.isDirectory()) await assertManifestMatches(source, snapshot);

      // Validate the snapshot BEFORE any destructive step, and copy it out
      // through the same readonly handle.
      const probe = new Database(snapshot, { readonly: true, fileMustExist: true });
      try {
        assertRestorable(probe);
        await probe.backup(stage);
      } finally {
        probe.close();
      }

      // The snapshot's copy is only ever READ from: triggers and views are
      // refused first (so none fires while it is migrated), then SyncVault's
      // own migrations bring it to the current schema. A migration that
      // fails stops the restore before anything was moved.
      const staged = new Database(stage);
      try {
        assertNoForeignSchemaObjects(staged);
      } finally {
        staged.close();
      }
      // #168: a page copy of the snapshot integrity_check just passed.
      const migrated = createDatabase(stage, { skipHealthCheck: true });
      try {
        migrated.pragma('journal_mode = DELETE');
      } finally {
        migrated.close();
      }

      // The file that goes live: SyncVault's own schema, the snapshot's data.
      copyDataFromStage(stage, tmp, logger);

      const copy = new Database(tmp);
      try {
        const del = copy.prepare('DELETE FROM settings WHERE key = ?');
        const left = copy.prepare('SELECT COUNT(*) AS n FROM settings WHERE key = ?');
        const closeRuns = copy.prepare(
          `UPDATE runs SET status = ?, finished_at = COALESCE(finished_at, started_at),
             error_code = ?, error_message = ?, remaining_plan = NULL
           WHERE status IN (?, ?)`,
        );
        const closed = copy.transaction(() => {
          for (const key of RESTORE_RESET_SETTINGS) del.run(key);
          // WP10: a share password is a DPAPI blob bound to the account (and
          // machine) that stored it. Snapshots carry none (scrubbed); a file
          // that still does — an unscrubbed copy, another machine's, the
          // desktop app's in service mode — must not come back as a password
          // nobody can decrypt. The share stays; the user re-enters it.
          // Review D4: the LIVE database's passwords come back below
          // (carryOverOperationalState) for every share it knows.
          copy.exec('UPDATE network_shares SET secret_blob = NULL, secret_scope = NULL');
          dropInconsistentShares(copy, logger);
          return closeRuns.run(
            RunStatus.Cancelled,
            RUN_RESTORED_SNAPSHOT_CODE,
            'Snapshot taken while this run was in progress',
            RunStatus.Running,
            RunStatus.Paused,
          ).changes;
        })();
        if (closed > 0)
          logger.info('Closed runs that were in progress in the snapshot', { closed });
        // Whatever the snapshot holds, a reset key that survived the scrub
        // must never go live.
        for (const key of RESTORE_RESET_SETTINGS) {
          const row = left.get(key) as { n: number } | undefined;
          if ((row?.n ?? 0) !== 0) throw new ConfigRestoreRefusedError('not-a-syncvault-db');
        }
      } finally {
        copy.close();
      }

      // #96: the backup ledger and the undo table describe the disk as it is
      // NOW — they come from the live database, not from the snapshot. A
      // failure here (other than an unreadable live DB) leaves the live DB
      // untouched. #72: done BEFORE the live DB is moved aside, so the time
      // without a syncvault.db shrinks to a few renames.
      const liveExists = fssync.existsSync(dbPath);
      const operationalState = liveExists ? carryOverOperationalState(dbPath, tmp, logger) : 'none';

      // Move the current DB (+ WAL/SHM) aside. CORE-25: the WAL holds
      // committed transactions not yet checkpointed into the main file, so it
      // is NEVER deleted. A sidecar that cannot be moved aborts the restore
      // (the catch below puts everything back) — leaving it beside the new
      // DB would make SQLite replay it onto the restored file.
      if (liveExists) {
        const movedAside = `${dbPath}.pre-restore-${stamp()}`;
        // #72: a kill between here and the final rename leaves no
        // syncvault.db; the journal lets the next start put this one back.
        await writeRestoreJournal(dbPath, movedAside, tmp);
        journal = true;
        preRestore = movedAside;
        await fsp.rename(dbPath, preRestore);
        for (const ext of SIDECARS) {
          const side = `${dbPath}${ext}`;
          if (fssync.existsSync(side)) {
            await fsp.rename(side, `${preRestore}${ext}`);
          }
        }
      }

      // Same directory: the restored file appears whole or not at all.
      await fsp.rename(tmp, dbPath);
      if (journal) await removeRestoreJournal(dbPath);
      logger.info('Config restored', { source: snapshot, dbPath, preRestore, operationalState });
      return {
        restoredFrom: snapshot,
        preRestoreBackup: preRestore,
        resetSettings: RESTORE_RESET_SETTINGS,
        operationalState,
      };
    } catch (err) {
      for (const ext of ['', ...SIDECARS, '-journal']) {
        await fsp.rm(`${tmp}${ext}`, { force: true }).catch(() => undefined);
      }
      // Roll back so dbPath is never left absent/partial after a failed restore.
      if (preRestore && fssync.existsSync(preRestore)) {
        await ConfigBackupService.rollBackRestore(dbPath, preRestore, logger);
      }
      if (journal && fssync.existsSync(dbPath)) await removeRestoreJournal(dbPath);
      if (err instanceof ConfigBackupError || err instanceof ConfigRestoreRefusedError) throw err;
      throw new ConfigBackupError('restore', err instanceof Error ? err.message : String(err));
    } finally {
      for (const ext of ['', ...SIDECARS, '-journal', '.clean-shutdown']) {
        await fsp.rm(`${stage}${ext}`, { force: true }).catch(() => undefined);
      }
    }
  }

  /**
   * Review 2026-11-12 #72: run BEFORE the database is opened at start. A
   * restore that was killed after it moved the live database aside left no
   * `syncvault.db` — the start would have created an empty one and the real
   * configuration sat in an unlisted `.pre-restore-*` file. With the
   * restore's journal beside it, the moved-aside database (and its sidecars)
   * is put back and the temp copy removed. A journal beside a database that
   * is in place only goes away (the restore finished, or never moved
   * anything). Without a journal nothing is ever reinstated, and a journal
   * that names anything but this restore's own files is ignored.
   */
  static async recoverInterruptedRestore(
    dbPath: string,
    logger: StructuredLogger,
  ): Promise<InterruptedRestoreOutcome> {
    const journalPath = restoreJournalPath(dbPath);
    let raw: string;
    try {
      raw = await fsp.readFile(journalPath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'none';
      logger.error('Config restore journal could not be read; the database stays unopened', {
        journalPath,
        error: err instanceof Error ? err.message : String(err),
      });
      return 'pending';
    }
    // Best effort: a scanner holding a leftover must not stop the start —
    // only putting the database back may.
    const removeQuietly = async (p: string): Promise<void> => {
      try {
        await fsp.rm(p, { force: true });
      } catch (err) {
        logger.warn('Could not remove a leftover of an interrupted config restore', {
          path: p,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };
    const dir = path.dirname(dbPath);
    const base = escapeRegExp(path.basename(dbPath));
    let names: { preRestore: string; tmp: string } | null = null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null) {
        const { preRestore, tmp } = parsed as Record<string, unknown>;
        if (
          typeof preRestore === 'string' &&
          typeof tmp === 'string' &&
          new RegExp(`^${base}\\.pre-restore-${STAMP}$`).test(preRestore) &&
          new RegExp(`^${base}\\.restore-tmp-${STAMP}$`).test(tmp)
        ) {
          names = { preRestore, tmp };
        }
      }
    } catch {
      names = null;
    }
    if (names === null) {
      logger.error('Config restore journal unusable; nothing was moved', { journalPath });
      await removeQuietly(journalPath);
      return 'unusable-journal';
    }
    const preRestore = path.join(dir, names.preRestore);
    const tmp = path.join(dir, names.tmp);
    const removeTmp = async (): Promise<void> => {
      for (const ext of ['', ...SIDECARS, '-journal']) {
        await removeQuietly(`${tmp}${ext}`);
      }
    };

    if (fssync.existsSync(dbPath)) {
      await removeTmp();
      await removeQuietly(journalPath);
      return 'finished';
    }
    if (!fssync.existsSync(preRestore)) {
      logger.error('Config restore was interrupted and the previous database is missing', {
        dbPath,
        preRestore,
      });
      await removeQuietly(journalPath);
      return 'unusable-journal';
    }
    await ConfigBackupService.rollBackRestore(dbPath, preRestore, logger);
    // Not back in place: keep the journal so the next start tries again, and
    // tell the caller not to create an empty database meanwhile.
    if (!fssync.existsSync(dbPath)) return 'pending';
    await removeTmp();
    await removeQuietly(journalPath);
    logger.warn('An interrupted config restore was taken back; the previous database is in place', {
      dbPath,
    });
    return 'rolled-back';
  }

  /**
   * Review 2026-11-12 #166: remove what earlier restores left beside
   * `dbPath` — stage and temp copies of a restore that was killed (older than
   * `minAgeMs`, so a running restore keeps its own), and every
   * `.pre-restore-*` copy (with its sidecars) but the newest `keepPreRestore`.
   * Each one is a full copy of an earlier database, settings included. Run at
   * start, after the database opened — never inside a restore: #73's undo
   * needs this restore's pre-restore copy, and it is always the newest.
   * Only regular files matching the exact names are touched (no link is
   * followed); nothing is pruned while a restore journal is pending.
   */
  static async sweepRestoreLeftovers(
    dbPath: string,
    logger: StructuredLogger,
    opts: { now?: number; keepPreRestore?: number; minAgeMs?: number } = {},
  ): Promise<string[]> {
    const now = opts.now ?? Date.now();
    const keep = opts.keepPreRestore ?? 2;
    const minAgeMs = opts.minAgeMs ?? 10 * 60 * 1000;
    const dir = path.dirname(dbPath);
    const base = escapeRegExp(path.basename(dbPath));
    const transient = new RegExp(
      `^${base}\\.restore-(stage|tmp)-${STAMP}(-wal|-shm|-journal|\\.clean-shutdown)?$`,
    );
    const moved = new RegExp(`^${base}\\.pre-restore-(${STAMP})(-wal|-shm)?$`);
    const removed: string[] = [];

    const oldRegularFile = async (name: string): Promise<boolean> => {
      try {
        const st = await fsp.lstat(path.join(dir, name));
        return st.isFile() && now - st.mtimeMs >= minAgeMs;
      } catch {
        return false;
      }
    };
    const remove = async (name: string): Promise<void> => {
      try {
        await fsp.rm(path.join(dir, name));
        removed.push(name);
        logger.info('Removed a leftover of an earlier config restore', { file: name });
      } catch (err) {
        logger.warn('Could not remove a leftover of an earlier config restore', {
          file: name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    const entries = await fsp.readdir(dir);
    for (const name of entries) {
      if (transient.test(name) && (await oldRegularFile(name))) await remove(name);
    }

    if (fssync.existsSync(restoreJournalPath(dbPath))) return removed;
    const groups = new Map<string, string[]>();
    for (const name of entries) {
      const m = moved.exec(name);
      if (m?.[1] === undefined) continue;
      groups.set(m[1], [...(groups.get(m[1]) ?? []), name]);
    }
    const stamps = [...groups.keys()].sort().reverse();
    for (const s of stamps.slice(keep)) {
      const members = groups.get(s) ?? [];
      const all = await Promise.all(members.map(oldRegularFile));
      if (!all.every(Boolean)) continue;
      for (const name of members) await remove(name);
    }
    return removed;
  }

  /**
   * Review 2026-11-12 #73: take back a restore that succeeded on disk but
   * whose database the service then could not start on. Removes the restored
   * DB and the sidecars a start on it created (they belong to the discarded
   * file — left beside the original, SQLite would replay them onto it), then
   * puts the moved-aside DB and ITS sidecars back. With no previous DB
   * (`preRestoreBackup: null`) only the restored file is removed. The CALLER
   * must have closed any handle on `dbPath`.
   */
  static async undoRestore(opts: {
    dbPath: string;
    preRestoreBackup: string | null;
    logger: StructuredLogger;
  }): Promise<void> {
    const { dbPath, preRestoreBackup, logger } = opts;
    for (const ext of SIDECARS) {
      await fsp.rm(`${dbPath}${ext}`, { force: true });
    }
    if (preRestoreBackup === null) {
      await fsp.rm(dbPath, { force: true });
      return;
    }
    await ConfigBackupService.rollBackRestore(dbPath, preRestoreBackup, logger);
    logger.warn('Config restore undone: the service did not start on the restored database', {
      dbPath,
    });
  }

  /**
   * Put the moved-aside DB and its sidecars back. Each step is attempted even
   * if an earlier one failed, and a failure is logged with where the file
   * now is — a rollback that fails silently leaves the user's configuration
   * in a file nobody knows about.
   */
  private static async rollBackRestore(
    dbPath: string,
    preRestore: string,
    logger: StructuredLogger,
  ): Promise<void> {
    // Remove only what the restore may have written (the copied snapshot and
    // any sidecar SQLite created beside it) — never a moved-aside original.
    await fsp.rm(dbPath, { force: true }).catch(() => undefined);
    for (const [from, to] of [
      [preRestore, dbPath],
      ...SIDECARS.map((ext) => [`${preRestore}${ext}`, `${dbPath}${ext}`] as const),
    ] as const) {
      if (!fssync.existsSync(from)) continue;
      try {
        await fsp.rename(from, to);
      } catch (rollbackErr) {
        logger.error('restoreBackup: rollback failed — original kept at the moved-aside path', {
          movedAsidePath: from,
          intendedPath: to,
          error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
        });
      }
    }
  }

  /**
   * Review 2026-11-12 #151: delete one snapshot the user picked. Only a
   * folder `listBackups(dir)` lists — a direct child of `dir`, compared by
   * canonical path — and only one of our own (SEC-13: generated name, our
   * manifest, not a link). Returns false and deletes nothing otherwise.
   */
  deleteBackup(dir: string, backupDir: string): boolean {
    let canonicalDir: string;
    let canonicalParent: string;
    try {
      canonicalDir = fssync.realpathSync(dir);
      // The entry itself is not resolved: a link must stay a link (refused
      // below), never the folder it points to.
      canonicalParent = fssync.realpathSync(path.dirname(path.resolve(backupDir)));
    } catch {
      return false;
    }
    if (canonicalParent !== canonicalDir) return false;
    const wanted = path.join(canonicalDir, path.basename(path.resolve(backupDir)));
    const entry = listBackupsIn(canonicalDir).find((e) => e.backupDir === wanted);
    if (entry === undefined || !isOwnUnlinkedBackup(entry)) return false;
    fssync.rmSync(entry.backupDir, { recursive: true, force: true });
    this.logger.info('deleteBackup: removed a config snapshot', { backupDir: entry.backupDir });
    return true;
  }

  /**
   * Keep the newest `keep` backups under `dir`; delete the rest. Returns
   * removed dirs. Only folders `isOwnBackup` recognises are counted or
   * deleted (SEC-13) — anything else in the folder is a stranger's.
   *
   * With `opts.reason`, only snapshots of that kind are counted and deleted
   * (review 2026-11-12 #122): the pre-update prune must never take the
   * user's manual snapshots in the same folder.
   */
  pruneBackups(dir: string, keep: number, opts: { reason?: string } = {}): string[] {
    const all = this.listBackups(dir).filter(
      (e) =>
        isOwnUnlinkedBackup(e) && (opts.reason === undefined || e.manifest?.reason === opts.reason),
    );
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
}
