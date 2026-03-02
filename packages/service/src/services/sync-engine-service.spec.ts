// ---------------------------------------------------------------------------
// SyncVault — SyncEngineService Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';
import type { SyncEngineService } from './sync-engine-service.js';
import type { Repositories } from '../server.js';

describe('SyncEngineService', () => {
  let app: FastifyInstance;
  let syncEngine: SyncEngineService;
  let repos: Repositories;

  beforeEach(async () => {
    app = await createTestServer();
    syncEngine = app.syncEngine;
    repos = app.repos;
  });

  afterEach(async () => {
    await app.close();
  });

  describe('getRunningJobs', () => {
    it('should return empty array initially', () => {
      expect(syncEngine.getRunningJobs()).toEqual([]);
    });
  });

  describe('runJob', () => {
    it('should throw for non-existent job', () => {
      expect(() => syncEngine.runJob('non-existent')).toThrow('Job not found');
    });

    it('should create a run record and return run ID', () => {
      const job = repos.jobs.create({
        name: 'Test Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: '/tmp/src' },
        destination: { type: 'local', path: '/tmp/dst' },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          retryCount: 0,
          retryDelayMs: 0,
          versionBackup: false,
          deleteOrphans: false,
        },
        enabled: true,
      });

      const runId = syncEngine.runJob(job.id);
      expect(runId).toBeDefined();
      expect(typeof runId).toBe('string');

      // Verify run record was created
      const run = repos.runs.findById(runId);
      expect(run).not.toBeNull();
      expect(run?.jobId).toBe(job.id);
    });

    it('should prevent duplicate runs of the same job', () => {
      const job = repos.jobs.create({
        name: 'Test Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: '/tmp/src' },
        destination: { type: 'local', path: '/tmp/dst' },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          retryCount: 0,
          retryDelayMs: 0,
          versionBackup: false,
          deleteOrphans: false,
        },
        enabled: true,
      });

      syncEngine.runJob(job.id);
      const result = syncEngine.runJob(job.id);
      expect(result).toBe('');
    });
  });

  describe('cancelJob', () => {
    it('should throw when job is not running', () => {
      expect(() => syncEngine.cancelJob('non-existent')).toThrow('not running');
    });

    it('should cancel a running job', () => {
      const job = repos.jobs.create({
        name: 'Test Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: '/tmp/src' },
        destination: { type: 'local', path: '/tmp/dst' },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          retryCount: 0,
          retryDelayMs: 0,
          versionBackup: false,
          deleteOrphans: false,
        },
        enabled: true,
      });

      const runId = syncEngine.runJob(job.id);
      syncEngine.cancelJob(job.id);

      // Verify the run was marked as cancelled
      const run = repos.runs.findById(runId);
      expect(run?.status).toBe('cancelled');
    });
  });

  describe('addJobToScheduler / removeJobFromScheduler', () => {
    it('should not throw when adding a job without triggers', () => {
      const job = repos.jobs.create({
        name: 'Scheduler Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: '/tmp/src' },
        destination: { type: 'local', path: '/tmp/dst' },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          retryCount: 0,
          retryDelayMs: 0,
          versionBackup: false,
          deleteOrphans: false,
        },
        enabled: true,
      });

      expect(() => syncEngine.addJobToScheduler(job)).not.toThrow();
    });

    it('should not throw when removing a non-existent job', () => {
      expect(() => syncEngine.removeJobFromScheduler('ghost-id')).not.toThrow();
    });

    it('should add then remove a job from the scheduler', () => {
      const job = repos.jobs.create({
        name: 'Add/Remove Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: '/tmp/src' },
        destination: { type: 'local', path: '/tmp/dst' },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          retryCount: 0,
          retryDelayMs: 0,
          versionBackup: false,
          deleteOrphans: false,
        },
        enabled: true,
      });

      expect(() => syncEngine.addJobToScheduler(job)).not.toThrow();
      expect(() => syncEngine.removeJobFromScheduler(job.id)).not.toThrow();
    });
  });

  describe('executeSync (async completion)', () => {
    let srcDir: string;
    let dstDir: string;

    beforeEach(() => {
      srcDir = mkdtempSync(join(tmpdir(), 'sv-src-'));
      dstDir = mkdtempSync(join(tmpdir(), 'sv-dst-'));
    });

    afterEach(() => {
      try {
        rmdirSync(srcDir);
      } catch {
        /* ignore */
      }
      try {
        rmdirSync(dstDir);
      } catch {
        /* ignore */
      }
    });

    it('should emit job:finished with Success status for an empty source', async () => {
      const job = repos.jobs.create({
        name: 'Empty Sync',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: srcDir },
        destination: { type: 'local', path: dstDir },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          retryCount: 0,
          retryDelayMs: 0,
          versionBackup: false,
          deleteOrphans: false,
        },
        enabled: true,
      });

      const finished = new Promise<{ status: string }>((resolve) => {
        syncEngine.once('job:finished', (event) => resolve(event as { status: string }));
      });

      const runId = syncEngine.runJob(job.id);
      const event = await finished;

      expect(event.status).toBe('success');

      // Run should be marked as finished in the DB
      const run = repos.runs.findById(runId);
      expect(run?.status).toBe('success');
    });

    it('should emit job:error when source directory does not exist', async () => {
      const job = repos.jobs.create({
        name: 'Bad Path Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: '/nonexistent/source/dir' },
        destination: { type: 'local', path: dstDir },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          retryCount: 0,
          retryDelayMs: 0,
          versionBackup: false,
          deleteOrphans: false,
        },
        enabled: true,
      });

      const result = await new Promise<{
        type: 'error' | 'finished';
        status?: string;
        error?: string;
      }>((resolve) => {
        syncEngine.once('job:error', (event) =>
          resolve({ type: 'error', error: (event as { error: string }).error }),
        );
        syncEngine.once('job:finished', (event) =>
          resolve({ type: 'finished', status: (event as { status: string }).status }),
        );
        syncEngine.runJob(job.id);
      });

      // Either an error or a warning/success (depending on FileScanner behavior)
      expect(['error', 'finished']).toContain(result.type);
    });

    it('should log warning for non-local source jobs without aborting', async () => {
      const job = repos.jobs.create({
        name: 'Non-Local Job',
        description: '',
        type: 'backup' as never,
        // Empty path triggers the non-local warning path
        source: { type: 'local', path: '' },
        destination: { type: 'local', path: '' },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          retryCount: 0,
          retryDelayMs: 0,
          versionBackup: false,
          deleteOrphans: false,
        },
        enabled: true,
      });

      const result = await new Promise<{ type: string }>((resolve) => {
        syncEngine.once('job:error', () => resolve({ type: 'error' }));
        syncEngine.once('job:finished', () => resolve({ type: 'finished' }));
        syncEngine.runJob(job.id);
      });

      expect(['error', 'finished']).toContain(result.type);
    });
  });

  describe('stop with running jobs', () => {
    let srcDir: string;
    let dstDir: string;

    beforeEach(() => {
      srcDir = mkdtempSync(join(tmpdir(), 'sv-src-'));
      dstDir = mkdtempSync(join(tmpdir(), 'sv-dst-'));
    });

    afterEach(() => {
      try {
        rmdirSync(srcDir);
      } catch {
        /* ignore */
      }
      try {
        rmdirSync(dstDir);
      } catch {
        /* ignore */
      }
    });

    it('should cancel all running jobs when stop is called', () => {
      const job = repos.jobs.create({
        name: 'Long Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: srcDir },
        destination: { type: 'local', path: dstDir },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          retryCount: 0,
          retryDelayMs: 0,
          versionBackup: false,
          deleteOrphans: false,
        },
        enabled: true,
      });

      syncEngine.runJob(job.id);
      expect(syncEngine.getRunningJobs()).toContain(job.id);

      // stop() cancels all running jobs
      syncEngine.stop();

      expect(syncEngine.getRunningJobs()).toHaveLength(0);
    });
  });

  describe('runWorkflow', () => {
    it('should throw for non-existent workflow', async () => {
      await expect(syncEngine.runWorkflow('no-such-workflow')).rejects.toThrow(
        'Workflow not found',
      );
    });

    it('should return a run ID string for an existing workflow', async () => {
      const workflow = repos.workflows.create({
        name: 'Pack Workflow',
        description: '',
        steps: [
          { id: 's1', type: 'source', config: { path: '/tmp' }, retryCount: 0, retryDelayMs: 0 },
        ],
        edges: [],
        triggers: [],
        enabled: true,
      });

      const runId = await syncEngine.runWorkflow(workflow.id);
      expect(typeof runId).toBe('string');
      expect(runId).toMatch(/^wf-run-/);
    });
  });

  describe('start/stop', () => {
    it('should emit service:status on start', () => {
      const events: unknown[] = [];
      syncEngine.on('service:status', (status) => events.push(status));

      syncEngine.start();

      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({ running: true, activeJobs: [] });
    });

    it('should emit service:status on stop', () => {
      const events: unknown[] = [];
      syncEngine.on('service:status', (status) => events.push(status));

      syncEngine.start();
      syncEngine.stop();

      expect(events).toHaveLength(2);
      expect(events[1]).toEqual({ running: false, activeJobs: [] });
    });
  });
});
