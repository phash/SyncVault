import { describe, it, expect, vi } from 'vitest';

// Mock electron
vi.mock('electron', () => ({
  app: {
    setAsDefaultProtocolClient: vi.fn(),
  },
}));

describe('deep-links', () => {
  describe('handleDeepLink', () => {
    it('should parse a valid syncvault:// URL', async () => {
      const { handleDeepLink } = await import('./deep-links.js');
      const result = handleDeepLink('syncvault://open/job?id=123');

      expect(result).not.toBeNull();
      expect(result?.action).toBe('open/job');
      expect(result?.params.get('id')).toBe('123');
    });

    it('should return null for non-syncvault protocols', async () => {
      const { handleDeepLink } = await import('./deep-links.js');
      const result = handleDeepLink('https://example.com');

      expect(result).toBeNull();
    });

    it('should return null for invalid URLs', async () => {
      const { handleDeepLink } = await import('./deep-links.js');
      const result = handleDeepLink('not a url at all');

      expect(result).toBeNull();
    });

    it('should handle syncvault:// URL with no params', async () => {
      const { handleDeepLink } = await import('./deep-links.js');
      const result = handleDeepLink('syncvault://dashboard');

      expect(result).not.toBeNull();
      expect(result?.action).toBe('dashboard');
    });
  });
});
