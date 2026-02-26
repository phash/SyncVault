// ---------------------------------------------------------------------------
// SyncVault — SyncEngineService Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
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
      expect(() => syncEngine.runJob(job.id)).toThrow('already running');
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
