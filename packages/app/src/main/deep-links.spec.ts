import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock electron
vi.mock('electron', () => ({
  app: {
    setAsDefaultProtocolClient: vi.fn(),
    isDefaultProtocolClient: vi.fn().mockReturnValue(false),
  },
}));

describe('deep-links', () => {
  describe('setupDeepLinks', () => {
    beforeEach(() => {
      vi.resetModules();
    });

    it('registers as default protocol client without arguments in packaged mode', async () => {
      // Simulate packaged app (process.defaultApp is falsy)
      Object.defineProperty(process, 'defaultApp', { value: undefined, configurable: true });
      const { app } = await import('electron');
      const { setupDeepLinks } = await import('./deep-links.js');
      setupDeepLinks();
      expect(vi.mocked(app.setAsDefaultProtocolClient)).toHaveBeenCalledWith('syncvault');
    });

    // Review 2026-11-12 #126: the portable exe runs from a temp folder that
    // is deleted on exit — every syncvault:// link failed afterwards.
    it('leaves the protocol alone in the portable build', async () => {
      Object.defineProperty(process, 'defaultApp', { value: undefined, configurable: true });
      process.env['PORTABLE_EXECUTABLE_DIR'] = 'C:\\Users\\u\\Desktop';
      const platform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        const { app } = await import('electron');
        vi.mocked(app.setAsDefaultProtocolClient).mockClear();
        const { setupDeepLinks } = await import('./deep-links.js');
        setupDeepLinks();
        expect(vi.mocked(app.setAsDefaultProtocolClient)).not.toHaveBeenCalled();
      } finally {
        delete process.env['PORTABLE_EXECUTABLE_DIR'];
        Object.defineProperty(process, 'platform', { value: platform });
      }
    });

    it('does not rewrite a registration that is already ours', async () => {
      Object.defineProperty(process, 'defaultApp', { value: undefined, configurable: true });
      const { app } = await import('electron');
      vi.mocked(app.setAsDefaultProtocolClient).mockClear();
      vi.mocked(app.isDefaultProtocolClient).mockReturnValueOnce(true);
      const { setupDeepLinks } = await import('./deep-links.js');
      setupDeepLinks();
      expect(vi.mocked(app.setAsDefaultProtocolClient)).not.toHaveBeenCalled();
    });

    it('electron-main registers only in the instance that holds the lock', () => {
      const main = readFileSync(path.join(__dirname, 'electron-main.ts'), 'utf8');
      const lockedBranch = main.slice(main.indexOf('if (!gotLock) {'));
      expect(main.indexOf('setupDeepLinks();')).toBeGreaterThan(main.indexOf('if (!gotLock) {'));
      expect(lockedBranch).toMatch(/\} else \{[\s\S]*setupDeepLinks\(\);[\s\S]*app\.whenReady/);
    });
  });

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

  // Review 2026-11-12 #92: a link that started the app was pushed once on
  // did-finish-load — before React had attached its listener — and was lost.
  describe('pending deep link', () => {
    it('hands a stored link over exactly once', async () => {
      const { setPendingDeepLink, consumePendingDeepLink } = await import('./deep-links.js');
      setPendingDeepLink({ action: 'open/job', params: { id: 'j1' } });
      expect(consumePendingDeepLink()).toEqual({ action: 'open/job', params: { id: 'j1' } });
      expect(consumePendingDeepLink()).toBeNull();
    });

    it('a later link replaces one nobody fetched', async () => {
      const { setPendingDeepLink, consumePendingDeepLink } = await import('./deep-links.js');
      setPendingDeepLink({ action: 'open/job', params: { id: 'j1' } });
      setPendingDeepLink({ action: 'open/jobs', params: {} });
      expect(consumePendingDeepLink()).toEqual({ action: 'open/jobs', params: {} });
    });

    it('toDeepLinkPayload turns a URL into the payload the renderer gets', async () => {
      const { toDeepLinkPayload } = await import('./deep-links.js');
      expect(toDeepLinkPayload('syncvault://open/job?id=123')).toEqual({
        action: 'open/job',
        params: { id: '123' },
      });
      expect(toDeepLinkPayload('https://example.com/')).toBeNull();
    });
  });
});
