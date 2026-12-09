import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type {
  Job,
  Location,
  Trigger,
  FileFilter,
  JobOptions,
  JobType,
} from '../../models/types.js';
import { logDamagedRow, mapSkippingDamaged, parseColumn } from './damaged-row.js';
import type { DamagedRowInfo, DamagedRowOptions } from './damaged-row.js';

interface JobRow {
  id: string;
  name: string;
  description: string | null;
  type: string;
  source: string;
  destination: string;
  triggers: string;
  filters: string;
  options: string;
  enabled: number;
  created_at: number;
  updated_at: number;
}

/**
 * Job-level options that were removed because nothing ever read them. Rows
 * written by older versions still carry them in the `options` JSON column;
 * they are dropped on read so they never leak back out through the API.
 */
const LEGACY_JOB_OPTION_KEYS: readonly string[] = ['retryCount', 'retryDelayMs', 'versionBackup'];

function parseJobOptions(id: string, json: string): JobOptions {
  const raw = parseColumn('jobs', id, 'options', json) as Record<string, unknown>;
  for (const key of LEGACY_JOB_OPTION_KEYS) {
    delete raw[key];
  }
  // Same trust level as the other JSON columns here: the row was written by
  // `create`/`update` from an already-validated Job.
  return raw as unknown as JobOptions;
}

/**
 * A stored location. `local` is read as stored. Anything else — an FTP / SFTP
 * location saved before those adapters were removed, or a value without a
 * type — is read as an `UnsupportedLocation`: never as a local folder (a
 * remote `/backup` is not this machine's `/backup`), and without the old
 * connection data, which stays in the row. The row itself is never rewritten
 * here; `update` writes a location only when the caller passes a new one.
 */
function parseLocation(id: string, column: string, text: string): Location {
  const raw = parseColumn('jobs', id, column, text);
  const type = typeof raw === 'object' && raw !== null && 'type' in raw ? raw.type : undefined;
  if (type === 'local') {
    // Same trust level as the other JSON columns: written from a validated Job.
    return raw as Location;
  }
  return {
    type: 'unsupported',
    adapter: typeof type === 'string' && type !== '' ? type : 'unknown',
  };
}

function rowToJob(row: JobRow): Job {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? '',
    type: row.type as JobType,
    source: parseLocation(row.id, 'source', row.source),
    destination: parseLocation(row.id, 'destination', row.destination),
    triggers: parseColumn('jobs', row.id, 'triggers', row.triggers) as Trigger[],
    filters: parseColumn('jobs', row.id, 'filters', row.filters) as FileFilter,
    options: parseJobOptions(row.id, row.options),
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class JobRepository {
  private readonly reportDamaged: (info: DamagedRowInfo) => void;
  private readonly damagedSeen = new Set<string>();

  constructor(
    private db: Database.Database,
    opts: DamagedRowOptions = {},
  ) {
    this.reportDamaged = opts.onDamagedRow ?? logDamagedRow;
  }

  /** #195: a row whose JSON cannot be read is left out and reported. */
  findAll(): Job[] {
    const rows = this.db.prepare('SELECT * FROM jobs ORDER BY created_at DESC').all() as JobRow[];
    return mapSkippingDamaged(rows, rowToJob, this.reportDamaged, this.damagedSeen);
  }

  findById(id: string): Job | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined;
    return row ? rowToJob(row) : null;
  }

  create(job: Omit<Job, 'id' | 'createdAt' | 'updatedAt'>): Job {
    const id = crypto.randomUUID();
    const now = Date.now();

    this.db
      .prepare(
        `
      INSERT INTO jobs (id, name, description, type, source, destination, triggers, filters, options, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        id,
        job.name,
        job.description || null,
        job.type,
        JSON.stringify(job.source),
        JSON.stringify(job.destination),
        JSON.stringify(job.triggers),
        JSON.stringify(job.filters),
        JSON.stringify(job.options),
        job.enabled ? 1 : 0,
        now,
        now,
      );

    return this.findById(id)!;
  }

  update(id: string, data: Partial<Omit<Job, 'id' | 'createdAt' | 'updatedAt'>>): Job {
    const existing = this.findById(id);
    if (!existing) {
      throw new Error(`Job not found: ${id}`);
    }

    const setClauses: string[] = [];
    const params: unknown[] = [];

    if (data.name !== undefined) {
      setClauses.push('name = ?');
      params.push(data.name);
    }
    if (data.description !== undefined) {
      setClauses.push('description = ?');
      params.push(data.description || null);
    }
    if (data.type !== undefined) {
      setClauses.push('type = ?');
      params.push(data.type);
    }
    if (data.source !== undefined) {
      setClauses.push('source = ?');
      params.push(JSON.stringify(data.source));
    }
    if (data.destination !== undefined) {
      setClauses.push('destination = ?');
      params.push(JSON.stringify(data.destination));
    }
    if (data.triggers !== undefined) {
      setClauses.push('triggers = ?');
      params.push(JSON.stringify(data.triggers));
    }
    if (data.filters !== undefined) {
      setClauses.push('filters = ?');
      params.push(JSON.stringify(data.filters));
    }
    if (data.options !== undefined) {
      setClauses.push('options = ?');
      params.push(JSON.stringify(data.options));
    }
    if (data.enabled !== undefined) {
      setClauses.push('enabled = ?');
      params.push(data.enabled ? 1 : 0);
    }

    if (setClauses.length === 0) {
      return existing;
    }

    const now = Date.now();
    setClauses.push('updated_at = ?');
    params.push(now);
    params.push(id);

    this.db.prepare(`UPDATE jobs SET ${setClauses.join(', ')} WHERE id = ?`).run(...params);

    return this.findById(id)!;
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM jobs WHERE id = ?').run(id);
  }

  findEnabled(): Job[] {
    const rows = this.db
      .prepare('SELECT * FROM jobs WHERE enabled = 1 ORDER BY created_at DESC')
      .all() as JobRow[];
    return mapSkippingDamaged(rows, rowToJob, this.reportDamaged, this.damagedSeen);
  }
}
