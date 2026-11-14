import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { SERVICE_VERSION, createServer, SyncEngineService } from './index.js';

describe('@syncvault/service', () => {
  it('should export a version string', () => {
    // Review 2026-11-12 #164: the package's own version, not a stale literal.
    const pkg = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'),
    ) as { version: string };
    expect(SERVICE_VERSION).toBe(pkg.version);
  });

  it('should export createServer function', () => {
    expect(typeof createServer).toBe('function');
  });

  it('should export SyncEngineService class', () => {
    expect(SyncEngineService).toBeDefined();
  });
});
