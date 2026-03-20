import Database from 'better-sqlite3';

export type { Database };

const TABLE_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    type TEXT NOT NULL CHECK(type IN ('backup','sync-one','sync-two')),
    source JSON NOT NULL,
    destination JSON NOT NULL,
    triggers JSON NOT NULL,
    filters JSON NOT NULL,
    options JSON NOT NULL,
    enabled INTEGER DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
    status TEXT CHECK(status IN ('running','success','warning','error','cancelled')),
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    files_scanned INTEGER DEFAULT 0,
    files_copied INTEGER DEFAULT 0,
    files_deleted INTEGER DEFAULT 0,
    files_skipped INTEGER DEFAULT 0,
    bytes_total INTEGER DEFAULT 0,
    error_message TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
    level TEXT CHECK(level IN ('debug','info','warn','error')),
    message TEXT NOT NULL,
    file_path TEXT,
    timestamp INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS undo_items (
    id TEXT PRIMARY KEY,
    run_id TEXT REFERENCES runs(id),
    original_path TEXT NOT NULL,
    backup_path TEXT NOT NULL,
    action TEXT CHECK(action IN ('overwrite','delete')),
    size INTEGER,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
];

const V3_MIGRATIONS: string[] = [
  // Recreate undo_items with ON DELETE CASCADE on run_id
  // (original table was missing CASCADE, causing FK violations when deleting jobs)
  `CREATE TABLE IF NOT EXISTS undo_items_new (
    id TEXT PRIMARY KEY,
    run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
    original_path TEXT NOT NULL,
    backup_path TEXT NOT NULL,
    action TEXT CHECK(action IN ('overwrite','delete')),
    size INTEGER,
    expires_at INTEGER NOT NULL
  )`,
  `INSERT OR IGNORE INTO undo_items_new SELECT * FROM undo_items`,
  `DROP TABLE IF EXISTS undo_items`,
  `ALTER TABLE undo_items_new RENAME TO undo_items`,
];

const V2_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS workflows (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    steps_json TEXT NOT NULL,
    edges_json TEXT NOT NULL,
    triggers_json TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
];

function runMigrations(db: Database.Database): void {
  db.transaction(() => {
    // Create schema_version tracking table
    db.exec(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)`);

    const row = db.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as
      | { ver: number | null }
      | undefined;
    const currentVersion = row?.ver ?? 0;

    // Version 1: create all initial tables
    if (currentVersion < 1) {
      for (const sql of TABLE_MIGRATIONS) {
        db.exec(sql);
      }
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(1);
    }

    // Version 2: add workflows table
    if (currentVersion < 2) {
      for (const sql of V2_MIGRATIONS) {
        db.exec(sql);
      }
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(2);
    }

    // Version 3: fix undo_items FK — add ON DELETE CASCADE for run_id
    if (currentVersion < 3) {
      for (const sql of V3_MIGRATIONS) {
        db.exec(sql);
      }
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(3);
    }
  })();
}

export function createDatabase(dbPath: string): Database.Database {
  const db = new Database(dbPath);

  // Performance and safety pragmas
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  runMigrations(db);

  return db;
}
