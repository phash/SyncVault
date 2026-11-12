import { describe, it, expect } from 'vitest';
import { JobType, TriggerType, RunStatus, LogLevel, ConflictStrategy } from './types.js';
import {
  JobTypeSchema,
  TriggerTypeSchema,
  RunStatusSchema,
  LogLevelSchema,
  ConflictStrategySchema,
  LocalLocationSchema,
  FtpLocationSchema,
  SftpLocationSchema,
  LocationSchema,
  TriggerSchema,
  FileFilterSchema,
  JobOptionsSchema,
  JobSchema,
  RunSchema,
  LogEntrySchema,
  UndoItemSchema,
  FileInfoSchema,
  SyncActionSchema,
  SyncPlanSchema,
  SyncResultSchema,
  SyncProgressSchema,
} from './schemas.js';
import {
  SyncVaultError,
  InvalidPathError,
  JobNotFoundError,
  FtpConnectionError,
  SyncAbortedError,
  DatabaseError,
} from './errors.js';

// ── Helpers ────────────────────────────────────────────────────────────────

function expectSuccess(schema: { parse: (v: unknown) => unknown }, value: unknown) {
  expect(() => schema.parse(value)).not.toThrow();
}

function expectFailure(schema: { parse: (v: unknown) => unknown }, value: unknown) {
  expect(() => schema.parse(value)).toThrow();
}

// ── Enum Schemas ───────────────────────────────────────────────────────────

describe('Enum Schemas', () => {
  describe('JobTypeSchema', () => {
    it('accepts all valid JobType values', () => {
      for (const value of Object.values(JobType)) {
        expectSuccess(JobTypeSchema, value);
      }
    });

    it('rejects invalid values', () => {
      expectFailure(JobTypeSchema, 'invalid');
      expectFailure(JobTypeSchema, '');
      expectFailure(JobTypeSchema, 42);
      expectFailure(JobTypeSchema, null);
    });
  });

  describe('TriggerTypeSchema', () => {
    it('accepts all valid TriggerType values', () => {
      for (const value of Object.values(TriggerType)) {
        expectSuccess(TriggerTypeSchema, value);
      }
    });

    it('rejects invalid values', () => {
      expectFailure(TriggerTypeSchema, 'cron');
      expectFailure(TriggerTypeSchema, 'watch');
      expectFailure(TriggerTypeSchema, undefined);
    });
  });

  describe('RunStatusSchema', () => {
    it('accepts all valid RunStatus values', () => {
      for (const value of Object.values(RunStatus)) {
        expectSuccess(RunStatusSchema, value);
      }
    });

    it('rejects invalid values', () => {
      expectFailure(RunStatusSchema, 'pending');
      expectFailure(RunStatusSchema, 'RUNNING');
    });
  });

  describe('LogLevelSchema', () => {
    it('accepts all valid LogLevel values', () => {
      for (const value of Object.values(LogLevel)) {
        expectSuccess(LogLevelSchema, value);
      }
    });

    it('rejects invalid values', () => {
      expectFailure(LogLevelSchema, 'verbose');
      expectFailure(LogLevelSchema, 'INFO');
    });
  });

  describe('ConflictStrategySchema', () => {
    it('accepts all valid ConflictStrategy values', () => {
      for (const value of Object.values(ConflictStrategy)) {
        expectSuccess(ConflictStrategySchema, value);
      }
    });

    it('rejects invalid values', () => {
      expectFailure(ConflictStrategySchema, 'always');
      expectFailure(ConflictStrategySchema, '');
    });
  });
});

// ── Location Schemas ───────────────────────────────────────────────────────

describe('Location Schemas', () => {
  describe('LocalLocationSchema', () => {
    it('accepts a valid local location', () => {
      const result = LocalLocationSchema.parse({
        type: 'local',
        path: 'C:/backup',
      });
      expect(result.type).toBe('local');
      expect(result.path).toBe('C:/backup');
    });

    it('rejects empty path', () => {
      expectFailure(LocalLocationSchema, { type: 'local', path: '' });
    });

    it('rejects missing path', () => {
      expectFailure(LocalLocationSchema, { type: 'local' });
    });

    it('rejects wrong type discriminator', () => {
      expectFailure(LocalLocationSchema, { type: 'ftp', path: '/data' });
    });
  });

  describe('FtpLocationSchema', () => {
    const validFtp = {
      type: 'ftp' as const,
      host: 'ftp.example.com',
      port: 21,
      username: 'user',
      password: 'pass',
      path: '/data',
      secure: false,
    };

    it('accepts a valid FTP location', () => {
      const result = FtpLocationSchema.parse(validFtp);
      expect(result.type).toBe('ftp');
      expect(result.host).toBe('ftp.example.com');
      expect(result.port).toBe(21);
      expect(result.secure).toBe(false);
    });

    it('rejects port of 0', () => {
      expectFailure(FtpLocationSchema, { ...validFtp, port: 0 });
    });

    it('rejects negative port', () => {
      expectFailure(FtpLocationSchema, { ...validFtp, port: -1 });
    });

    it('rejects non-integer port', () => {
      expectFailure(FtpLocationSchema, { ...validFtp, port: 21.5 });
    });

    it('rejects empty host', () => {
      expectFailure(FtpLocationSchema, { ...validFtp, host: '' });
    });

    it('rejects empty username', () => {
      expectFailure(FtpLocationSchema, { ...validFtp, username: '' });
    });

    it('allows empty password', () => {
      expectSuccess(FtpLocationSchema, { ...validFtp, password: '' });
    });

    it('rejects missing secure flag', () => {
      expectFailure(FtpLocationSchema, {
        type: 'ftp',
        host: 'ftp.example.com',
        port: 21,
        username: 'user',
        password: 'pass',
        path: '/data',
      });
    });
  });

  describe('SftpLocationSchema', () => {
    const validSftp = {
      type: 'sftp' as const,
      host: 'sftp.example.com',
      port: 22,
      username: 'admin',
      path: '/home/admin',
    };

    it('accepts a valid SFTP location without password or privateKey', () => {
      const result = SftpLocationSchema.parse(validSftp);
      expect(result.type).toBe('sftp');
      expect(result.password).toBeUndefined();
      expect(result.privateKey).toBeUndefined();
    });

    it('accepts SFTP location with password', () => {
      expectSuccess(SftpLocationSchema, { ...validSftp, password: 's3cret' });
    });

    it('accepts SFTP location with privateKey', () => {
      expectSuccess(SftpLocationSchema, {
        ...validSftp,
        privateKey: '-----BEGIN RSA PRIVATE KEY-----',
      });
    });

    it('accepts SFTP location with both password and privateKey', () => {
      expectSuccess(SftpLocationSchema, {
        ...validSftp,
        password: 'pass',
        privateKey: 'key-data',
      });
    });

    it('rejects missing username', () => {
      expectFailure(SftpLocationSchema, {
        type: 'sftp',
        host: 'sftp.example.com',
        port: 22,
        path: '/home/admin',
      });
    });

    it('rejects missing path', () => {
      expectFailure(SftpLocationSchema, {
        type: 'sftp',
        host: 'sftp.example.com',
        port: 22,
        username: 'admin',
      });
    });
  });

  describe('LocationSchema (discriminated union)', () => {
    it('parses local location correctly', () => {
      const result = LocationSchema.parse({ type: 'local', path: '/data' });
      expect(result.type).toBe('local');
    });

    it('parses ftp location correctly', () => {
      const result = LocationSchema.parse({
        type: 'ftp',
        host: 'h',
        port: 21,
        username: 'u',
        password: 'p',
        path: '/',
        secure: true,
      });
      expect(result.type).toBe('ftp');
    });

    it('parses sftp location correctly', () => {
      const result = LocationSchema.parse({
        type: 'sftp',
        host: 'h',
        port: 22,
        username: 'u',
        path: '/',
      });
      expect(result.type).toBe('sftp');
    });

    it('rejects unknown type discriminator', () => {
      expectFailure(LocationSchema, { type: 'webdav', path: '/' });
    });

    it('rejects missing type field', () => {
      expectFailure(LocationSchema, { path: '/' });
    });

    it('rejects null', () => {
      expectFailure(LocationSchema, null);
    });
  });
});

// ── Trigger Schema ─────────────────────────────────────────────────────────

describe('TriggerSchema', () => {
  it('accepts a manual trigger with only type', () => {
    const result = TriggerSchema.parse({ type: TriggerType.Manual });
    expect(result.type).toBe('manual');
  });

  it('accepts a schedule trigger with cron', () => {
    const result = TriggerSchema.parse({
      type: TriggerType.Schedule,
      cron: '0 */6 * * *',
    });
    if (result.type === TriggerType.Schedule) {
      expect(result.cron).toBe('0 */6 * * *');
    }
  });

  it('rejects a schedule trigger without cron', () => {
    expectFailure(TriggerSchema, { type: TriggerType.Schedule });
  });

  // Review 2026-11-12 #50: any non-empty string used to pass. The scheduler
  // then refused the expression when arming it, the save had long answered
  // 200, and the schedule on the card never fired.
  it.each([
    ['four fields', '0 2 * *'],
    ['an hour that does not exist', '0 25 * * *'],
    ['a cleared time field', 'NaN 0 * * *'],
    ['plain text', 'jeden Tag um 3'],
  ])('rejects a schedule the scheduler cannot arm: %s', (_label, cron) => {
    expectFailure(TriggerSchema, { type: TriggerType.Schedule, cron });
  });

  it.each(['0 2 * * *', '*/5 * * * *', '*/10 * * * * *', '30 18 * * 1-5'])(
    'accepts the schedule %s',
    (cron) => {
      expect(TriggerSchema.parse({ type: TriggerType.Schedule, cron })).toEqual({
        type: TriggerType.Schedule,
        cron,
      });
    },
  );

  it('accepts a file-watcher trigger with debounceMs', () => {
    const result = TriggerSchema.parse({
      type: TriggerType.FileWatcher,
      debounceMs: 500,
    });
    if (result.type === TriggerType.FileWatcher) {
      expect(result.debounceMs).toBe(500);
    }
  });

  it('accepts debounceMs of 0', () => {
    expectSuccess(TriggerSchema, { type: TriggerType.FileWatcher, debounceMs: 0 });
  });

  it('rejects negative debounceMs', () => {
    expectFailure(TriggerSchema, { type: TriggerType.FileWatcher, debounceMs: -100 });
  });

  it('rejects non-integer debounceMs', () => {
    expectFailure(TriggerSchema, { type: TriggerType.FileWatcher, debounceMs: 1.5 });
  });

  it('rejects invalid trigger type', () => {
    expectFailure(TriggerSchema, { type: 'invalid' });
  });

  // v0.2.3 — SystemShutdown + SystemStart trigger coverage
  it('accepts a system-start trigger', () => {
    const result = TriggerSchema.parse({ type: TriggerType.SystemStart });
    expect(result.type).toBe('system-start');
  });

  it('accepts a system-shutdown trigger', () => {
    const result = TriggerSchema.parse({ type: TriggerType.SystemShutdown });
    expect(result.type).toBe('system-shutdown');
  });

  // CORE-18: drive-connect was never wired to anything — a job that the
  // user believed ran on USB plug-in silently never ran. Removed.
  it('rejects the removed drive-connect trigger', () => {
    expect(TriggerSchema.safeParse({ type: 'drive-connect' }).success).toBe(false);
  });
});

// ── FileFilter Schema ──────────────────────────────────────────────────────

describe('FileFilterSchema', () => {
  it('accepts an empty object (all fields optional)', () => {
    const result = FileFilterSchema.parse({});
    expect(result).toEqual({});
  });

  it('accepts fully populated filter', () => {
    const result = FileFilterSchema.parse({
      include: ['*.txt', '*.md'],
      exclude: ['node_modules/**'],
      minSize: 0,
      maxSize: 1_000_000,
      includeHidden: true,
    });
    expect(result.include).toEqual(['*.txt', '*.md']);
    expect(result.exclude).toEqual(['node_modules/**']);
    expect(result.minSize).toBe(0);
    expect(result.maxSize).toBe(1_000_000);
    expect(result.includeHidden).toBe(true);
  });

  it('accepts empty arrays for include/exclude', () => {
    expectSuccess(FileFilterSchema, { include: [], exclude: [] });
  });

  it('rejects negative minSize', () => {
    expectFailure(FileFilterSchema, { minSize: -1 });
  });

  it('rejects negative maxSize', () => {
    expectFailure(FileFilterSchema, { maxSize: -1 });
  });

  it('rejects non-integer sizes', () => {
    expectFailure(FileFilterSchema, { minSize: 1.5 });
    expectFailure(FileFilterSchema, { maxSize: 2.5 });
  });
});

// ── JobOptions Schema ──────────────────────────────────────────────────────

describe('JobOptionsSchema', () => {
  const validOptions = {
    conflictStrategy: ConflictStrategy.NewerWins,
    deleteOrphans: false,
  };

  it('accepts valid options', () => {
    const result = JobOptionsSchema.parse(validOptions);
    expect(result.conflictStrategy).toBe('newer-wins');
    expect(result.deleteOrphans).toBe(false);
  });

  it('rejects invalid conflictStrategy', () => {
    expectFailure(JobOptionsSchema, { ...validOptions, conflictStrategy: 'always' });
  });

  it('rejects missing required fields', () => {
    expectFailure(JobOptionsSchema, { conflictStrategy: ConflictStrategy.NewerWins });
  });

  // The job-level retryCount / retryDelayMs / versionBackup options were
  // never read by the engine and have been removed. Rows and requests written
  // by older versions still carry them: they must keep validating, and the
  // dead keys must not survive the parse.
  it('accepts legacy options carrying the removed keys and drops them', () => {
    const result = JobOptionsSchema.parse({
      ...validOptions,
      retryCount: 3,
      retryDelayMs: 1000,
      versionBackup: true,
    });
    expect(result).toEqual({
      conflictStrategy: 'newer-wins',
      deleteOrphans: false,
      verifyIntegrity: false,
    });
    expect(result).not.toHaveProperty('retryCount');
    expect(result).not.toHaveProperty('retryDelayMs');
    expect(result).not.toHaveProperty('versionBackup');
  });
});

// ── Job Schema ─────────────────────────────────────────────────────────────

describe('JobSchema', () => {
  const validJob = {
    id: 'job-001',
    name: 'Daily Backup',
    description: 'Back up documents every day',
    type: JobType.Backup,
    source: { type: 'local' as const, path: 'C:/Documents' },
    destination: { type: 'local' as const, path: 'D:/Backup' },
    triggers: [{ type: TriggerType.Schedule, cron: '0 2 * * *' }],
    filters: { exclude: ['*.tmp'] },
    options: {
      conflictStrategy: ConflictStrategy.NewerWins,
      deleteOrphans: false,
    },
    enabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  it('accepts a fully valid job', () => {
    const result = JobSchema.parse(validJob);
    expect(result.id).toBe('job-001');
    expect(result.name).toBe('Daily Backup');
    expect(result.source.type).toBe('local');
    expect(result.triggers).toHaveLength(1);
  });

  it('accepts an empty triggers array', () => {
    expectSuccess(JobSchema, { ...validJob, triggers: [] });
  });

  it('accepts an empty description', () => {
    expectSuccess(JobSchema, { ...validJob, description: '' });
  });

  it('rejects empty id', () => {
    expectFailure(JobSchema, { ...validJob, id: '' });
  });

  it('rejects empty name', () => {
    expectFailure(JobSchema, { ...validJob, name: '' });
  });

  it('rejects invalid job type', () => {
    expectFailure(JobSchema, { ...validJob, type: 'mirror' });
  });

  it('accepts a job with FTP destination', () => {
    expectSuccess(JobSchema, {
      ...validJob,
      destination: {
        type: 'ftp',
        host: 'ftp.example.com',
        port: 21,
        username: 'user',
        password: 'pass',
        path: '/backup',
        secure: false,
      },
    });
  });

  it('rejects missing source', () => {
    expectFailure(JobSchema, {
      id: 'job-001',
      name: 'Daily Backup',
      description: 'Back up documents every day',
      type: JobType.Backup,
      destination: { type: 'local', path: 'D:/Backup' },
      triggers: [],
      filters: {},
      options: {
        conflictStrategy: ConflictStrategy.NewerWins,
        deleteOrphans: false,
      },
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  });
});

// ── Run Schema ─────────────────────────────────────────────────────────────

describe('RunSchema', () => {
  const validRun = {
    id: 'run-001',
    jobId: 'job-001',
    status: RunStatus.Running,
    startedAt: Date.now(),
    finishedAt: null,
    filesScanned: 0,
    filesCopied: 0,
    filesDeleted: 0,
    filesSkipped: 0,
    bytesTotal: 0,
    errorMessage: null,
  };

  it('accepts a valid running run', () => {
    const result = RunSchema.parse(validRun);
    expect(result.status).toBe('running');
    expect(result.finishedAt).toBeNull();
    expect(result.errorMessage).toBeNull();
  });

  it('accepts a completed run with finishedAt and counts', () => {
    expectSuccess(RunSchema, {
      ...validRun,
      status: RunStatus.Success,
      finishedAt: Date.now() + 5000,
      filesScanned: 100,
      filesCopied: 50,
      filesDeleted: 5,
      filesSkipped: 45,
      bytesTotal: 1_000_000,
    });
  });

  it('accepts a run with an error message', () => {
    expectSuccess(RunSchema, {
      ...validRun,
      status: RunStatus.Error,
      errorMessage: 'Disk full',
    });
  });

  it('rejects negative file counts', () => {
    expectFailure(RunSchema, { ...validRun, filesScanned: -1 });
    expectFailure(RunSchema, { ...validRun, filesCopied: -1 });
    expectFailure(RunSchema, { ...validRun, filesDeleted: -1 });
    expectFailure(RunSchema, { ...validRun, filesSkipped: -1 });
  });

  it('rejects negative bytesTotal', () => {
    expectFailure(RunSchema, { ...validRun, bytesTotal: -100 });
  });

  it('rejects non-integer file counts', () => {
    expectFailure(RunSchema, { ...validRun, filesScanned: 1.5 });
  });

  it('rejects empty id', () => {
    expectFailure(RunSchema, { ...validRun, id: '' });
  });

  it('rejects empty jobId', () => {
    expectFailure(RunSchema, { ...validRun, jobId: '' });
  });
});

// ── LogEntry Schema ────────────────────────────────────────────────────────

describe('LogEntrySchema', () => {
  const validEntry = {
    id: 1,
    runId: 'run-001',
    level: LogLevel.Info,
    message: 'Starting sync',
    filePath: null,
    timestamp: Date.now(),
  };

  it('accepts a valid log entry', () => {
    const result = LogEntrySchema.parse(validEntry);
    expect(result.level).toBe('info');
    expect(result.filePath).toBeNull();
  });

  it('accepts a log entry with file path', () => {
    expectSuccess(LogEntrySchema, { ...validEntry, filePath: '/path/to/file.txt' });
  });

  it('accepts all log levels', () => {
    for (const level of Object.values(LogLevel)) {
      expectSuccess(LogEntrySchema, { ...validEntry, level });
    }
  });

  it('accepts an empty message', () => {
    expectSuccess(LogEntrySchema, { ...validEntry, message: '' });
  });

  it('rejects empty runId', () => {
    expectFailure(LogEntrySchema, { ...validEntry, runId: '' });
  });

  it('rejects invalid log level', () => {
    expectFailure(LogEntrySchema, { ...validEntry, level: 'trace' });
  });

  it('accepts negative id (auto-increment IDs can be any integer)', () => {
    expectSuccess(LogEntrySchema, { ...validEntry, id: -1 });
  });
});

// ── UndoItem Schema ────────────────────────────────────────────────────────

describe('UndoItemSchema', () => {
  const validUndo = {
    id: 'undo-001',
    runId: 'run-001',
    originalPath: 'C:/Documents/file.txt',
    backupPath: 'D:/Undo/file.txt.bak',
    action: 'overwrite' as const,
    size: 1024,
    expiresAt: Date.now() + 86_400_000,
  };

  it('accepts a valid overwrite undo item', () => {
    const result = UndoItemSchema.parse(validUndo);
    expect(result.action).toBe('overwrite');
  });

  it('accepts a delete undo item', () => {
    expectSuccess(UndoItemSchema, { ...validUndo, action: 'delete' });
  });

  it('rejects invalid action', () => {
    expectFailure(UndoItemSchema, { ...validUndo, action: 'rename' });
  });

  it('rejects negative size', () => {
    expectFailure(UndoItemSchema, { ...validUndo, size: -1 });
  });

  it('accepts size of 0', () => {
    expectSuccess(UndoItemSchema, { ...validUndo, size: 0 });
  });

  it('rejects empty id', () => {
    expectFailure(UndoItemSchema, { ...validUndo, id: '' });
  });

  it('rejects empty originalPath', () => {
    expectFailure(UndoItemSchema, { ...validUndo, originalPath: '' });
  });

  it('rejects empty backupPath', () => {
    expectFailure(UndoItemSchema, { ...validUndo, backupPath: '' });
  });
});

// ── FileInfo Schema ────────────────────────────────────────────────────────

describe('FileInfoSchema', () => {
  const validInfo = {
    relativePath: 'docs/readme.md',
    size: 4096,
    mtime: 1700000000000,
  };

  it('accepts valid file info', () => {
    const result = FileInfoSchema.parse(validInfo);
    expect(result.relativePath).toBe('docs/readme.md');
    expect(result.hash).toBeUndefined();
  });

  it('accepts file info with hash', () => {
    const result = FileInfoSchema.parse({ ...validInfo, hash: 'abc123' });
    expect(result.hash).toBe('abc123');
  });

  it('rejects empty relativePath', () => {
    expectFailure(FileInfoSchema, { ...validInfo, relativePath: '' });
  });

  it('rejects negative size', () => {
    expectFailure(FileInfoSchema, { ...validInfo, size: -1 });
  });

  it('accepts size of 0 (empty files)', () => {
    expectSuccess(FileInfoSchema, { ...validInfo, size: 0 });
  });

  it('accepts negative mtime (edge case)', () => {
    expectSuccess(FileInfoSchema, { ...validInfo, mtime: -1 });
  });
});

// ── SyncAction Schema ──────────────────────────────────────────────────────

describe('SyncActionSchema', () => {
  const baseFileInfo = { relativePath: 'a.txt', size: 100, mtime: 1000 };

  it('accepts a copy action', () => {
    const result = SyncActionSchema.parse({
      type: 'copy',
      sourcePath: '/src/a.txt',
      destPath: '/dst/a.txt',
      fileInfo: baseFileInfo,
    });
    expect(result.type).toBe('copy');
  });

  it('accepts a delete action', () => {
    expectSuccess(SyncActionSchema, {
      type: 'delete',
      destPath: '/dst/a.txt',
      fileInfo: baseFileInfo,
    });
  });

  it('accepts a conflict action with conflictInfo', () => {
    const result = SyncActionSchema.parse({
      type: 'conflict',
      fileInfo: baseFileInfo,
      conflictInfo: {
        sourceInfo: { relativePath: 'a.txt', size: 100, mtime: 2000 },
        destInfo: { relativePath: 'a.txt', size: 200, mtime: 1500 },
      },
    });
    expect(result.conflictInfo).toBeDefined();
  });

  it('rejects invalid action type', () => {
    expectFailure(SyncActionSchema, {
      type: 'move',
      fileInfo: baseFileInfo,
    });
  });

  it('rejects missing fileInfo', () => {
    expectFailure(SyncActionSchema, { type: 'copy' });
  });
});

// ── SyncPlan Schema ────────────────────────────────────────────────────────

describe('SyncPlanSchema', () => {
  const action = {
    type: 'copy' as const,
    fileInfo: { relativePath: 'a.txt', size: 100, mtime: 1000 },
  };

  it('accepts a valid plan with all empty arrays', () => {
    const result = SyncPlanSchema.parse({
      toCopy: [],
      toDelete: [],
      toSkip: [],
      conflicts: [],
    });
    expect(result.toCopy).toEqual([]);
  });

  it('accepts a plan with populated arrays', () => {
    expectSuccess(SyncPlanSchema, {
      toCopy: [action],
      toDelete: [{ ...action, type: 'delete' }],
      toSkip: [action],
      conflicts: [{ ...action, type: 'conflict' }],
    });
  });

  it('rejects missing arrays', () => {
    expectFailure(SyncPlanSchema, { toCopy: [] });
  });
});

// ── SyncResult Schema ──────────────────────────────────────────────────────

describe('SyncResultSchema', () => {
  const validResult = {
    runId: 'run-001',
    filesScanned: 100,
    filesCopied: 50,
    filesDeleted: 5,
    filesSkipped: 45,
    errors: [],
    bytesTotal: 1_000_000,
    startedAt: 1700000000000,
    finishedAt: 1700000060000,
  };

  it('accepts a valid result', () => {
    const result = SyncResultSchema.parse(validResult);
    expect(result.runId).toBe('run-001');
    expect(result.errors).toEqual([]);
  });

  it('accepts a result with errors', () => {
    expectSuccess(SyncResultSchema, {
      ...validResult,
      errors: [
        { path: '/a/b.txt', error: 'Permission denied' },
        { path: '/c/d.txt', error: 'Disk full' },
      ],
    });
  });

  it('rejects negative filesCopied', () => {
    expectFailure(SyncResultSchema, { ...validResult, filesCopied: -1 });
  });

  it('rejects empty runId', () => {
    expectFailure(SyncResultSchema, { ...validResult, runId: '' });
  });
});

// ── SyncProgress Schema ────────────────────────────────────────────────────

describe('SyncProgressSchema', () => {
  const validProgress = {
    runId: 'run-001',
    currentFile: 'docs/readme.md',
    filesTotal: 100,
    filesCopied: 42,
    bytesTotal: 5_000_000,
    bytesCopied: 2_100_000,
  };

  it('accepts valid progress', () => {
    const result = SyncProgressSchema.parse(validProgress);
    expect(result.currentFile).toBe('docs/readme.md');
  });

  it('accepts empty currentFile', () => {
    expectSuccess(SyncProgressSchema, { ...validProgress, currentFile: '' });
  });

  it('rejects negative filesTotal', () => {
    expectFailure(SyncProgressSchema, { ...validProgress, filesTotal: -1 });
  });

  it('rejects negative bytesCopied', () => {
    expectFailure(SyncProgressSchema, { ...validProgress, bytesCopied: -1 });
  });

  it('rejects empty runId', () => {
    expectFailure(SyncProgressSchema, { ...validProgress, runId: '' });
  });
});

// ── Error Classes ──────────────────────────────────────────────────────────

describe('Error Classes', () => {
  describe('SyncVaultError', () => {
    it('sets message, code, and name', () => {
      const err = new SyncVaultError('something failed', 'SOME_CODE');
      expect(err.message).toBe('something failed');
      expect(err.code).toBe('SOME_CODE');
      expect(err.name).toBe('SyncVaultError');
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(SyncVaultError);
    });

    it('includes optional context', () => {
      const err = new SyncVaultError('fail', 'CODE', { key: 'value' });
      expect(err.context).toEqual({ key: 'value' });
    });

    it('has undefined context when not provided', () => {
      const err = new SyncVaultError('fail', 'CODE');
      expect(err.context).toBeUndefined();
    });
  });

  describe('InvalidPathError', () => {
    it('formats message with path', () => {
      const err = new InvalidPathError('/bad/path');
      expect(err.message).toBe('Invalid path: "/bad/path"');
      expect(err.code).toBe('INVALID_PATH');
      expect(err.name).toBe('InvalidPathError');
      expect(err.context).toEqual({ path: '/bad/path' });
    });

    it('formats message with path and reason', () => {
      const err = new InvalidPathError('/bad/path', 'does not exist');
      expect(err.message).toBe('Invalid path "/bad/path": does not exist');
    });

    it('is an instance of SyncVaultError and Error', () => {
      const err = new InvalidPathError('/x');
      expect(err).toBeInstanceOf(SyncVaultError);
      expect(err).toBeInstanceOf(Error);
    });
  });

  describe('JobNotFoundError', () => {
    it('formats message with jobId', () => {
      const err = new JobNotFoundError('job-999');
      expect(err.message).toBe('Job not found: "job-999"');
      expect(err.code).toBe('JOB_NOT_FOUND');
      expect(err.name).toBe('JobNotFoundError');
      expect(err.context).toEqual({ jobId: 'job-999' });
    });
  });

  describe('FtpConnectionError', () => {
    it('formats message with host only', () => {
      const err = new FtpConnectionError('ftp.example.com');
      expect(err.message).toBe('FTP connection to "ftp.example.com" failed');
      expect(err.code).toBe('FTP_CONNECTION_ERROR');
      expect(err.name).toBe('FtpConnectionError');
    });

    it('formats message with host and reason', () => {
      const err = new FtpConnectionError('ftp.example.com', 'timeout');
      expect(err.message).toBe('FTP connection to "ftp.example.com" failed: timeout');
    });
  });

  describe('SyncAbortedError', () => {
    it('formats message with runId only', () => {
      const err = new SyncAbortedError('run-123');
      expect(err.message).toBe('Sync run "run-123" aborted');
      expect(err.code).toBe('SYNC_ABORTED');
      expect(err.name).toBe('SyncAbortedError');
    });

    it('formats message with runId and reason', () => {
      const err = new SyncAbortedError('run-123', 'user cancelled');
      expect(err.message).toBe('Sync run "run-123" aborted: user cancelled');
    });
  });

  describe('DatabaseError', () => {
    it('formats message with operation only', () => {
      const err = new DatabaseError('INSERT');
      expect(err.message).toBe('Database error during INSERT');
      expect(err.code).toBe('DATABASE_ERROR');
      expect(err.name).toBe('DatabaseError');
    });

    it('formats message with operation and reason', () => {
      const err = new DatabaseError('INSERT', 'table locked');
      expect(err.message).toBe('Database error during INSERT: table locked');
    });
  });
});
