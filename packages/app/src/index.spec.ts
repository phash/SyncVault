import { describe, it, expect } from 'vitest';
import { APP_VERSION } from './index.js';

describe('@syncvault/app', () => {
  it('should export a version string', () => {
    expect(APP_VERSION).toBe('0.1.0');
  });
});
