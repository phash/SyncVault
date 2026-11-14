import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import * as core from './index.js';
import { CORE_VERSION } from './index.js';

describe('@syncvault/core', () => {
  it('should export a version string', () => {
    expect(CORE_VERSION).toBe('0.1.0');
  });

  // Review 2026-11-12 #85: the multi-sync SyncConfigManager defined a second,
  // incompatible portable-config format beside the CLI's export envelope and
  // nothing used it. It stays out of the barrel and out of the package.
  it('does not ship the removed multi-sync config module', () => {
    expect(Object.keys(core)).not.toContain('SyncConfigManager');
    expect(Object.keys(core)).not.toContain('SyncConfigError');
    expect(existsSync(fileURLToPath(new URL('./multi-sync', import.meta.url)))).toBe(false);
  });
});
