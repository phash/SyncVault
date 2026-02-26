import { describe, it, expect } from 'vitest';
import { SERVICE_VERSION, createServer, SyncEngineService } from './index.js';

describe('@syncvault/service', () => {
  it('should export a version string', () => {
    expect(SERVICE_VERSION).toBe('0.1.0');
  });

  it('should export createServer function', () => {
    expect(typeof createServer).toBe('function');
  });

  it('should export SyncEngineService class', () => {
    expect(SyncEngineService).toBeDefined();
  });
});
