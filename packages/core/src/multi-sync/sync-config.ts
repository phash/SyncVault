// ---------------------------------------------------------------------------
// SyncVault — SyncConfigManager (multi-computer config sharing)
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { hostname, userInfo } from 'node:os';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Job } from '../models/types.js';
import { SyncVaultError } from '../models/errors.js';

// ── Config format version ───────────────────────────────────────────────────

const CONFIG_FORMAT_VERSION = 1;

// ── Path variables ──────────────────────────────────────────────────────────

/**
 * Known path variables that are resolved differently on each machine.
 */
const PATH_VARIABLES: Record<string, () => string> = {
  '{HOME}': () => homedir(),
  '{DOCUMENTS}': () => join(homedir(), 'Documents'),
  '{DESKTOP}': () => join(homedir(), 'Desktop'),
  '{PICTURES}': () => join(homedir(), 'Pictures'),
  '{DOWNLOADS}': () => join(homedir(), 'Downloads'),
  '{APPDATA}': () => process.env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming'),
  '{TEMP}': () => process.env['TEMP'] ?? process.env['TMPDIR'] ?? '/tmp',
};

// ── Exported types ──────────────────────────────────────────────────────────

export interface PortableJobConfig {
  name: string;
  description: string;
  type: string;
  source: Record<string, unknown>;
  destination: Record<string, unknown>;
  triggers: unknown[];
  filters: Record<string, unknown>;
  options: Record<string, unknown>;
  enabled: boolean;
}

export interface ExportedConfig {
  formatVersion: number;
  exportedAt: number;
  machineFingerprint: string;
  machineName: string;
  jobs: PortableJobConfig[];
}

export interface ImportConflict {
  jobName: string;
  existingJobId: string;
}

export interface ImportResult {
  imported: PortableJobConfig[];
  conflicts: ImportConflict[];
  skipped: string[];
}

/**
 * Thrown when a sync config import/export operation fails.
 */
export class SyncConfigError extends SyncVaultError {
  constructor(operation: string, reason?: string) {
    super(
      reason
        ? `Sync config error during ${operation}: ${reason}`
        : `Sync config error during ${operation}`,
      'SYNC_CONFIG_ERROR',
      { operation },
    );
    this.name = 'SyncConfigError';
  }
}

// ── SyncConfigManager ───────────────────────────────────────────────────────

/**
 * Manages exporting, importing, and resolving portable job configurations
 * for multi-computer sync scenarios.
 */
export class SyncConfigManager {
  /**
   * Export jobs to a portable, machine-independent JSON format.
   *
   * Local paths are replaced with variables like `{HOME}`, `{DOCUMENTS}`, etc.
   */
  exportConfig(jobs: Job[]): ExportedConfig {
    const portableJobs = jobs.map((job) => this.jobToPortable(job));

    return {
      formatVersion: CONFIG_FORMAT_VERSION,
      exportedAt: Date.now(),
      machineFingerprint: this.generateFingerprint(),
      machineName: hostname(),
      jobs: portableJobs,
    };
  }

  /**
   * Serialize an exported config to a JSON string.
   */
  serialize(config: ExportedConfig): string {
    return JSON.stringify(config, null, 2);
  }

  /**
   * Deserialize a JSON string into an ExportedConfig.
   *
   * @throws {SyncConfigError} if the JSON is invalid or the format version
   * is unsupported.
   */
  deserialize(json: string): ExportedConfig {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      throw new SyncConfigError('deserialize', 'Invalid JSON');
    }

    if (!parsed || typeof parsed !== 'object') {
      throw new SyncConfigError('deserialize', 'Expected a JSON object');
    }

    const obj = parsed as Record<string, unknown>;

    if (typeof obj['formatVersion'] !== 'number') {
      throw new SyncConfigError('deserialize', 'Missing or invalid formatVersion');
    }

    if (obj['formatVersion'] > CONFIG_FORMAT_VERSION) {
      throw new SyncConfigError(
        'deserialize',
        `Unsupported format version: ${obj['formatVersion']} (max supported: ${CONFIG_FORMAT_VERSION})`,
      );
    }

    return parsed as ExportedConfig;
  }

  /**
   * Import jobs from an exported config, resolving path variables to local
   * machine paths.
   *
   * @param config The exported config to import.
   * @param existingJobs Current jobs on this machine, used for conflict detection.
   * @returns An ImportResult describing what was imported, conflicted, or skipped.
   */
  importConfig(config: ExportedConfig, existingJobs: Job[]): ImportResult {
    const existingByName = new Map(existingJobs.map((j) => [j.name, j]));
    const imported: PortableJobConfig[] = [];
    const conflicts: ImportConflict[] = [];
    const skipped: string[] = [];

    for (const portableJob of config.jobs) {
      const existing = existingByName.get(portableJob.name);

      if (existing) {
        conflicts.push({
          jobName: portableJob.name,
          existingJobId: existing.id,
        });
        continue;
      }

      // Resolve path variables for this machine.
      const resolved = this.resolveVariables(portableJob);
      imported.push(resolved);
    }

    return { imported, conflicts, skipped };
  }

  /**
   * Generate a deterministic fingerprint for the current machine based on
   * hostname and username.
   */
  generateFingerprint(): string {
    let username: string;
    try {
      username = userInfo().username;
    } catch {
      username = process.env['USER'] ?? process.env['USERNAME'] ?? 'unknown';
    }
    const raw = `${hostname()}:${username}`;
    return createHash('sha256').update(raw).digest('hex').slice(0, 16);
  }

  /**
   * Detect conflicts between a set of portable jobs and existing jobs.
   */
  detectConflicts(portableJobs: PortableJobConfig[], existingJobs: Job[]): ImportConflict[] {
    const existingByName = new Map(existingJobs.map((j) => [j.name, j]));
    const conflicts: ImportConflict[] = [];

    for (const pj of portableJobs) {
      const existing = existingByName.get(pj.name);
      if (existing) {
        conflicts.push({
          jobName: pj.name,
          existingJobId: existing.id,
        });
      }
    }

    return conflicts;
  }

  // ── Path variable substitution ────────────────────────────────────────────

  /**
   * Replace absolute paths with portable variables in a string value.
   */
  replacePathsWithVariables(value: string): string {
    // Compare on forward-slash-normalised paths so the boundary check is
    // separator-agnostic across Windows and POSIX.
    const normalizedValue = value.replace(/\\/g, '/');

    // Sort by resolved path length (longest first) so the most specific
    // variable wins (e.g. {DOCUMENTS} before {HOME}).
    const entries = Object.entries(PATH_VARIABLES)
      .map(([variable, resolver]) => ({ variable, resolved: resolver().replace(/\\/g, '/') }))
      .sort((a, b) => b.resolved.length - a.resolved.length);

    for (const { variable, resolved } of entries) {
      // FUNC-M-06: only substitute on a FULL path-segment boundary. A bare
      // `startsWith` rewrote a sibling that merely shared a prefix — with
      // HOME=/home/bob, the path /home/bobby/Docs became "{HOME}by/Docs",
      // which re-expands to the wrong directory on another machine. Require
      // an exact match OR a trailing-separator boundary.
      //
      // The boundary check runs on the normalised paths, but the remainder is
      // sliced from the ORIGINAL `value` so the caller's separator style is
      // preserved (the round-trip with `resolveVariablesToPaths` depends on
      // this on Windows, where `resolved` uses native back-slashes).
      if (normalizedValue === resolved) {
        return variable;
      }
      if (normalizedValue.startsWith(resolved + '/')) {
        return variable + value.slice(resolved.length);
      }
    }

    return value;
  }

  /**
   * Resolve portable variables to local absolute paths in a string value.
   */
  resolveVariablesToPaths(value: string): string {
    let result = value;

    for (const [variable, resolver] of Object.entries(PATH_VARIABLES)) {
      if (result.includes(variable)) {
        result = result.replace(variable, resolver());
      }
    }

    return result;
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  private jobToPortable(job: Job): PortableJobConfig {
    return {
      name: job.name,
      description: job.description,
      type: job.type,
      source: this.replacePathsInLocation(job.source as unknown as Record<string, unknown>),
      destination: this.replacePathsInLocation(
        job.destination as unknown as Record<string, unknown>,
      ),
      triggers: job.triggers,
      filters: job.filters as unknown as Record<string, unknown>,
      options: job.options as unknown as Record<string, unknown>,
      enabled: job.enabled,
    };
  }

  private replacePathsInLocation(location: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = { ...location };

    if (typeof result['path'] === 'string') {
      result['path'] = this.replacePathsWithVariables(result['path']);
    }

    return result;
  }

  private resolveVariables(portableJob: PortableJobConfig): PortableJobConfig {
    return {
      ...portableJob,
      source: this.resolvePathsInLocation(portableJob.source),
      destination: this.resolvePathsInLocation(portableJob.destination),
    };
  }

  private resolvePathsInLocation(location: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = { ...location };

    if (typeof result['path'] === 'string') {
      result['path'] = this.resolveVariablesToPaths(result['path']);
    }

    return result;
  }
}
