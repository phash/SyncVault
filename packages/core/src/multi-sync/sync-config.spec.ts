// ---------------------------------------------------------------------------
// SyncVault — SyncConfigManager tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SyncConfigManager, SyncConfigError } from './sync-config.js';
import { JobType, ConflictStrategy } from '../models/types.js';
import type { Job } from '../models/types.js';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';

// ── Helpers ─────────────────────────────────────────────────────────────────

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job-1',
    name: 'Test Backup',
    description: 'A test backup job',
    type: JobType.Backup,
    source: {
      type: 'local' as const,
      path: join(homedir(), 'Documents', 'projects'),
    },
    destination: {
      type: 'local' as const,
      path: 'D:/backups/projects',
    },
    triggers: [{ type: 'manual' as const }],
    filters: { exclude: ['node_modules'] },
    options: {
      conflictStrategy: ConflictStrategy.NewerWins,
      retryCount: 3,
      retryDelayMs: 1000,
      versionBackup: true,
      deleteOrphans: false,
    },
    enabled: true,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    ...overrides,
  };
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('SyncConfigManager', () => {
  const manager = new SyncConfigManager();

  // ── exportConfig() ──────────────────────────────────────────────────────

  describe('exportConfig()', () => {
    it('should export jobs with format version and machine info', () => {
      const jobs = [makeJob()];
      const config = manager.exportConfig(jobs);

      expect(config.formatVersion).toBe(1);
      expect(config.exportedAt).toBeGreaterThan(0);
      expect(typeof config.machineFingerprint).toBe('string');
      expect(config.machineFingerprint.length).toBe(16);
      expect(config.machineName).toBe(hostname());
      expect(config.jobs).toHaveLength(1);
    });

    it('should replace local paths with {DOCUMENTS} variable', () => {
      const jobs = [makeJob()];
      const config = manager.exportConfig(jobs);
      const exported = config.jobs[0]!;

      expect(exported.source['path']).toContain('{DOCUMENTS}');
      expect(exported.source['path']).not.toContain(homedir());
    });

    it('should preserve non-local paths as-is', () => {
      const job = makeJob({
        source: {
          type: 'ftp' as const,
          host: 'ftp.example.com',
          port: 21,
          username: 'user',
          password: 'pass',
          path: '/remote/data',
          secure: false,
        },
      });
      const config = manager.exportConfig([job]);
      const exported = config.jobs[0]!;

      expect(exported.source['path']).toBe('/remote/data');
    });

    it('should export multiple jobs', () => {
      const jobs = [
        makeJob({ id: 'job-1', name: 'Backup A' }),
        makeJob({ id: 'job-2', name: 'Backup B' }),
      ];
      const config = manager.exportConfig(jobs);

      expect(config.jobs).toHaveLength(2);
      expect(config.jobs[0]!.name).toBe('Backup A');
      expect(config.jobs[1]!.name).toBe('Backup B');
    });

    it('should preserve job metadata', () => {
      const job = makeJob();
      const config = manager.exportConfig([job]);
      const exported = config.jobs[0]!;

      expect(exported.name).toBe('Test Backup');
      expect(exported.description).toBe('A test backup job');
      expect(exported.type).toBe(JobType.Backup);
      expect(exported.enabled).toBe(true);
    });
  });

  // ── serialize() / deserialize() ─────────────────────────────────────────

  describe('serialize + deserialize round-trip', () => {
    it('should produce valid JSON that deserializes back', () => {
      const config = manager.exportConfig([makeJob()]);
      const json = manager.serialize(config);
      const restored = manager.deserialize(json);

      expect(restored.formatVersion).toBe(config.formatVersion);
      expect(restored.jobs).toHaveLength(1);
      expect(restored.jobs[0]!.name).toBe('Test Backup');
    });

    it('should throw SyncConfigError for invalid JSON', () => {
      expect(() => manager.deserialize('not json')).toThrow(SyncConfigError);
    });

    it('should throw SyncConfigError for missing formatVersion', () => {
      expect(() => manager.deserialize(JSON.stringify({ jobs: [] }))).toThrow(SyncConfigError);
    });

    it('should throw SyncConfigError for unsupported format version', () => {
      const data = {
        formatVersion: 999,
        exportedAt: 0,
        machineFingerprint: '',
        machineName: '',
        jobs: [],
      };
      expect(() => manager.deserialize(JSON.stringify(data))).toThrow(SyncConfigError);
    });

    it('should throw SyncConfigError for non-object JSON', () => {
      expect(() => manager.deserialize('"just a string"')).toThrow(SyncConfigError);
    });
  });

  // ── importConfig() ──────────────────────────────────────────────────────

  describe('importConfig()', () => {
    it('should import jobs and resolve path variables', () => {
      const config = manager.exportConfig([makeJob()]);
      const result = manager.importConfig(config, []);

      expect(result.imported).toHaveLength(1);
      expect(result.conflicts).toHaveLength(0);
      expect(result.skipped).toHaveLength(0);

      const imported = result.imported[0]!;
      expect(imported.source['path']).toContain(homedir().replace(/\\/g, '/').split('/').pop());
    });

    it('should detect conflicts with existing jobs by name', () => {
      const existingJob = makeJob({ id: 'existing-1', name: 'Test Backup' });
      const config = manager.exportConfig([makeJob()]);

      const result = manager.importConfig(config, [existingJob]);

      expect(result.imported).toHaveLength(0);
      expect(result.conflicts).toHaveLength(1);
      expect(result.conflicts[0]!.jobName).toBe('Test Backup');
      expect(result.conflicts[0]!.existingJobId).toBe('existing-1');
    });

    it('should import non-conflicting jobs and report conflicting ones', () => {
      const existingJob = makeJob({ id: 'existing-1', name: 'Backup A' });
      const config = manager.exportConfig([
        makeJob({ id: 'job-1', name: 'Backup A' }),
        makeJob({ id: 'job-2', name: 'Backup B' }),
      ]);

      const result = manager.importConfig(config, [existingJob]);

      expect(result.imported).toHaveLength(1);
      expect(result.imported[0]!.name).toBe('Backup B');
      expect(result.conflicts).toHaveLength(1);
      expect(result.conflicts[0]!.jobName).toBe('Backup A');
    });
  });

  // ── Path variable substitution ────────────────────────────────────────

  describe('replacePathsWithVariables()', () => {
    it('should replace home directory with {HOME}', () => {
      const home = homedir();
      const result = manager.replacePathsWithVariables(join(home, 'some', 'path'));

      expect(result).toContain('{HOME}');
      expect(result).not.toContain(home.replace(/\\/g, '/'));
    });

    it('should replace Documents path with {DOCUMENTS}', () => {
      const docsPath = join(homedir(), 'Documents', 'mydata');
      const result = manager.replacePathsWithVariables(docsPath);

      expect(result).toContain('{DOCUMENTS}');
    });

    it('should leave non-matching paths unchanged', () => {
      const path = 'D:/custom/path';
      const result = manager.replacePathsWithVariables(path);

      expect(result).toBe(path);
    });

    // ── FUNC-M-06: prefix match must respect a path-segment boundary ─────────
    it('does NOT substitute a sibling path that merely shares a prefix', () => {
      // e.g. HOME = /home/bob ; a sibling /home/bobby must NOT be rewritten to
      // "{HOME}by", which would corrupt to /home/aliceby on another machine.
      const home = homedir();
      const sibling = home + 'by'; // e.g. "/home/bobby" when home is "/home/bob"
      const result = manager.replacePathsWithVariables(join(sibling, 'Docs'));

      // The sibling must be left untouched (no {HOME} substitution).
      expect(result).not.toContain('{HOME}');
      // Normalised, the path is unchanged.
      expect(result.replace(/\\/g, '/')).toBe(join(sibling, 'Docs').replace(/\\/g, '/'));
    });

    it('still substitutes the exact directory itself (boundary == end of string)', () => {
      const home = homedir();
      const result = manager.replacePathsWithVariables(home);
      expect(result).toBe('{HOME}');
    });

    it('still substitutes a true child path of a variable', () => {
      const home = homedir();
      const result = manager.replacePathsWithVariables(join(home, 'child'));
      expect(result).toContain('{HOME}');
      // Must include the separator + child segment after the variable.
      expect(result.replace(/\\/g, '/')).toBe('{HOME}/child');
    });
  });

  describe('resolveVariablesToPaths()', () => {
    it('should resolve {HOME} to the actual home directory', () => {
      const result = manager.resolveVariablesToPaths('{HOME}/projects');

      // The variable is replaced with the OS-specific home path; the
      // trailing `/projects` separator comes from the input string.
      expect(result).toBe(homedir() + '/projects');
    });

    it('should resolve {DOCUMENTS} to the actual documents directory', () => {
      const result = manager.resolveVariablesToPaths('{DOCUMENTS}/data');

      expect(result).toBe(join(homedir(), 'Documents') + '/data');
    });

    it('should leave paths without variables unchanged', () => {
      const path = 'D:/static/path';
      const result = manager.resolveVariablesToPaths(path);

      expect(result).toBe(path);
    });
  });

  // ── Variable round-trip ─────────────────────────────────────────────────

  describe('path variable round-trip', () => {
    it('should round-trip a Documents path through variables', () => {
      const original = join(homedir(), 'Documents', 'myproject');
      const withVars = manager.replacePathsWithVariables(original);
      const resolved = manager.resolveVariablesToPaths(withVars);

      expect(resolved).toBe(original);
    });
  });

  // ── generateFingerprint() ───────────────────────────────────────────────

  describe('generateFingerprint()', () => {
    it('should return a 16-character hex string', () => {
      const fp = manager.generateFingerprint();

      expect(typeof fp).toBe('string');
      expect(fp).toMatch(/^[a-f0-9]{16}$/);
    });

    it('should be deterministic for the same machine', () => {
      const fp1 = manager.generateFingerprint();
      const fp2 = manager.generateFingerprint();

      expect(fp1).toBe(fp2);
    });
  });

  // ── detectConflicts() ───────────────────────────────────────────────────

  describe('detectConflicts()', () => {
    it('should return empty array when there are no conflicts', () => {
      const portableJobs = [{ name: 'New Job' }] as never[];
      const existingJobs = [makeJob({ name: 'Existing Job' })];

      const conflicts = manager.detectConflicts(portableJobs, existingJobs);
      expect(conflicts).toHaveLength(0);
    });

    it('should detect conflicting job names', () => {
      const portableJobs = [{ name: 'Same Name' }] as never[];
      const existingJobs = [makeJob({ id: 'abc', name: 'Same Name' })];

      const conflicts = manager.detectConflicts(portableJobs, existingJobs);
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]!.jobName).toBe('Same Name');
      expect(conflicts[0]!.existingJobId).toBe('abc');
    });

    it('should detect multiple conflicts', () => {
      const portableJobs = [{ name: 'Job A' }, { name: 'Job B' }, { name: 'Job C' }] as never[];
      const existingJobs = [
        makeJob({ id: 'a', name: 'Job A' }),
        makeJob({ id: 'c', name: 'Job C' }),
      ];

      const conflicts = manager.detectConflicts(portableJobs, existingJobs);
      expect(conflicts).toHaveLength(2);
      expect(conflicts.map((c) => c.jobName)).toEqual(['Job A', 'Job C']);
    });
  });

  // ── Full export → import round-trip ─────────────────────────────────────

  describe('full export → serialize → deserialize → import round-trip', () => {
    it('should preserve job configuration through the full cycle', () => {
      const originalJob = makeJob();
      const exported = manager.exportConfig([originalJob]);
      const json = manager.serialize(exported);
      const deserialized = manager.deserialize(json);
      const result = manager.importConfig(deserialized, []);

      expect(result.imported).toHaveLength(1);
      const imported = result.imported[0]!;
      expect(imported.name).toBe(originalJob.name);
      expect(imported.description).toBe(originalJob.description);
      expect(imported.type).toBe(originalJob.type);
      expect(imported.enabled).toBe(originalJob.enabled);
    });
  });
});
