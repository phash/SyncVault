// ---------------------------------------------------------------------------
// SyncVault — language and theme at start (Review 2026-11-12 #25, #102, #1)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import {
  applyRememberedSettings,
  loadStartupSettings,
  loadStartupSettingsWithRetry,
  rememberUiSettings,
  type StartupSettingsDeps,
} from './startup-settings.js';

function memoryStorage(initial: Record<string, string> = {}): {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function okResponse(settings: Record<string, string>): Response {
  return new Response(JSON.stringify({ data: settings }), { status: 200 });
}

function makeDeps(overrides: Partial<StartupSettingsDeps> = {}): {
  deps: StartupSettingsDeps;
  language: () => string;
  applyTheme: ReturnType<typeof vi.fn>;
  changeLanguage: ReturnType<typeof vi.fn>;
} {
  let language = 'de';
  const applyTheme = vi.fn();
  const changeLanguage = vi.fn(async (lang: string) => {
    language = lang;
  });
  const deps: StartupSettingsDeps = {
    getToken: async () => 'tok',
    fetchImpl: vi.fn(async () => okResponse({})),
    applyTheme,
    changeLanguage,
    currentLanguage: () => language,
    systemLocale: () => 'de-DE',
    storage: memoryStorage(),
    delay: async () => undefined,
    ...overrides,
  };
  return { deps, language: () => language, applyTheme, changeLanguage };
}

describe('loadStartupSettings', () => {
  it('applies the stored language and theme', async () => {
    const fetchImpl = vi.fn(async () => okResponse({ language: 'en', theme: 'light' }));
    const { deps, applyTheme, changeLanguage } = makeDeps({ fetchImpl });

    await expect(loadStartupSettings(deps)).resolves.toBe(true);

    expect(changeLanguage).toHaveBeenCalledExactlyOnceWith('en');
    expect(applyTheme).toHaveBeenCalledWith('light');
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:7432/api/settings',
      expect.objectContaining({ headers: { Authorization: 'Bearer tok' } }),
    );
  });

  it('reports a refused connection and a 401 as "not loaded" and applies nothing stored', async () => {
    const refused = makeDeps({ fetchImpl: vi.fn(async () => Promise.reject(new TypeError('x'))) });
    await expect(loadStartupSettings(refused.deps)).resolves.toBe(false);
    expect(refused.applyTheme).not.toHaveBeenCalled();

    const denied = makeDeps({ fetchImpl: vi.fn(async () => new Response('', { status: 401 })) });
    await expect(loadStartupSettings(denied.deps)).resolves.toBe(false);
    expect(denied.applyTheme).not.toHaveBeenCalled();
    expect(denied.changeLanguage).not.toHaveBeenCalled();
  });

  it('falls back to the system theme for an unknown theme value', async () => {
    const { deps, applyTheme } = makeDeps({
      fetchImpl: vi.fn(async () => okResponse({ theme: 'neon' })),
    });
    await loadStartupSettings(deps);
    expect(applyTheme).toHaveBeenCalledWith('system');
  });

  it('does not switch to the language that is already active', async () => {
    const { deps, changeLanguage } = makeDeps({
      fetchImpl: vi.fn(async () => okResponse({ language: 'de' })),
    });
    await loadStartupSettings(deps);
    expect(changeLanguage).not.toHaveBeenCalled();
  });

  // #102: a profile without a stored language follows the display language
  // of the system — like tray and dialogs already do.
  it('uses the system language when none is stored', async () => {
    const { deps, language } = makeDeps({ systemLocale: () => 'it-IT' });
    await loadStartupSettings(deps);
    expect(language()).toBe('it');
  });

  it('an explicit choice wins over the system language', async () => {
    const { deps, language, changeLanguage } = makeDeps({
      systemLocale: () => 'it-IT',
      fetchImpl: vi.fn(async () => okResponse({ language: 'de' })),
    });
    await loadStartupSettings(deps);
    expect(language()).toBe('de');
    expect(changeLanguage).not.toHaveBeenCalled();
  });

  it('ignores an unsupported stored language and an unsupported system language', async () => {
    const stored = makeDeps({
      systemLocale: () => 'es-ES',
      fetchImpl: vi.fn(async () => okResponse({ language: 'xx' })),
    });
    await loadStartupSettings(stored.deps);
    expect(stored.language()).toBe('es');

    const system = makeDeps({ systemLocale: () => 'pl-PL' });
    await loadStartupSettings(system.deps);
    expect(system.language()).toBe('de');
  });

  it('never writes the detected language to the service', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => okResponse({}));
    const { deps } = makeDeps({ systemLocale: () => 'fr-FR', fetchImpl });
    await loadStartupSettings(deps);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[1]?.method ?? 'GET').toBe('GET');
  });

  it('remembers what it applied for the next start', async () => {
    const storage = memoryStorage();
    const { deps } = makeDeps({
      storage,
      fetchImpl: vi.fn(async () => okResponse({ language: 'fr', theme: 'light' })),
    });
    await loadStartupSettings(deps);
    expect(storage.data.get('syncvault.ui.language')).toBe('fr');
    expect(storage.data.get('syncvault.ui.theme')).toBe('light');
  });
});

describe('loadStartupSettingsWithRetry', () => {
  // #25: the one-shot fetch lost the race against the service start and the
  // whole session stayed German / dark.
  it('tries again with a fresh token when the service was not ready', async () => {
    const getToken = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce('tok');
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('connection refused'))
      .mockResolvedValueOnce(okResponse({ language: 'en', theme: 'light' }));
    const delay = vi.fn(async () => undefined);
    const { deps, changeLanguage, applyTheme } = makeDeps({ getToken, fetchImpl, delay });

    await expect(loadStartupSettingsWithRetry(deps)).resolves.toBe(true);

    expect(changeLanguage).toHaveBeenCalledExactlyOnceWith('en');
    expect(applyTheme).toHaveBeenCalledWith('light');
    expect(fetchImpl.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ headers: {} }));
    expect(fetchImpl.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({ headers: { Authorization: 'Bearer tok' } }),
    );
    expect(delay).toHaveBeenCalledTimes(1);
  });

  it('tries again after a 401', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(okResponse({ language: 'es' }));
    const { deps, language } = makeDeps({ fetchImpl });
    await expect(loadStartupSettingsWithRetry(deps)).resolves.toBe(true);
    expect(language()).toBe('es');
  });

  it('gives up after the last attempt, says so, and does not throw', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetchImpl = vi.fn(async () => Promise.reject(new TypeError('refused')));
    const { deps, applyTheme } = makeDeps({ fetchImpl });

    await expect(loadStartupSettingsWithRetry(deps, 3)).resolves.toBe(false);

    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(applyTheme).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe('applyRememberedSettings', () => {
  it('applies the remembered language and theme without asking the service', () => {
    const fetchImpl = vi.fn();
    const { deps, applyTheme, changeLanguage } = makeDeps({
      fetchImpl,
      systemLocale: () => 'it-IT',
      storage: memoryStorage({
        'syncvault.ui.language': 'en',
        'syncvault.ui.theme': 'light',
      }),
    });

    applyRememberedSettings(deps);

    expect(applyTheme).toHaveBeenCalledWith('light');
    expect(changeLanguage).toHaveBeenCalledExactlyOnceWith('en');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('starts in the system language on a fresh profile and leaves the theme alone', () => {
    const { deps, applyTheme, changeLanguage } = makeDeps({ systemLocale: () => 'fr-CA' });
    applyRememberedSettings(deps);
    expect(changeLanguage).toHaveBeenCalledExactlyOnceWith('fr');
    expect(applyTheme).not.toHaveBeenCalled();
  });

  it('works without storage (blocked or missing)', () => {
    const throwing = {
      getItem: (): string | null => {
        throw new Error('denied');
      },
      setItem: (): void => {
        throw new Error('denied');
      },
    };
    const { deps, changeLanguage } = makeDeps({ storage: throwing, systemLocale: () => 'en-US' });
    expect(() => applyRememberedSettings(deps)).not.toThrow();
    expect(changeLanguage).toHaveBeenCalledWith('en');
    expect(() => rememberUiSettings(throwing, { language: 'en', theme: 'dark' })).not.toThrow();
    expect(() => rememberUiSettings(null, { language: 'en' })).not.toThrow();
  });

  it('the service value overwrites what was remembered', async () => {
    const storage = memoryStorage({ 'syncvault.ui.language': 'en' });
    const { deps, language } = makeDeps({
      storage,
      fetchImpl: vi.fn(async () => okResponse({ language: 'it' })),
    });
    applyRememberedSettings(deps);
    await loadStartupSettings(deps);
    expect(language()).toBe('it');
    expect(storage.data.get('syncvault.ui.language')).toBe('it');
  });
});

// Review: step 1's switch is not awaited, and i18next updates its language
// only once the locale chunk has loaded. A fast service answer compared its
// stored language against the still-German `currentLanguage()`, skipped the
// switch — and step 1 then finished and won.
describe('a step-1 switch still loading when the service answers', () => {
  it('the service value wins', async () => {
    let language = 'de';
    let release: (() => void) | undefined;
    const changeLanguage = vi.fn(
      (lang: string) =>
        new Promise<void>((resolve) => {
          const done = (): void => {
            language = lang;
            resolve();
          };
          // Step 1's chunk is slow; any later switch is immediate.
          if (release === undefined) release = done;
          else done();
        }),
    );
    const storage = memoryStorage();
    const { deps } = makeDeps({
      storage,
      changeLanguage,
      currentLanguage: () => language,
      systemLocale: () => 'en-US',
      fetchImpl: vi.fn(async () => okResponse({ language: 'de' })),
    });

    applyRememberedSettings(deps);
    const loading = loadStartupSettings(deps);
    await new Promise((r) => setTimeout(r, 0));
    release?.();
    await loading;

    expect(language).toBe('de');
    expect(storage.data.get('syncvault.ui.language')).toBe('de');
  });
});

// Review 2026-11-12 #54 (owner decision): linked to the Windows service, the
// language and the theme are per user — the service DB is shared by every
// paired user, and one user's choice switched every other one.
describe('loadStartupSettings in service mode (per user)', () => {
  it("keeps this user's remembered language and theme, ignoring the service", async () => {
    const storage = memoryStorage({ 'syncvault.ui.language': 'de', 'syncvault.ui.theme': 'light' });
    const fetchImpl = vi.fn(async () => okResponse({ language: 'en', theme: 'dark' }));
    const reportLanguage = vi.fn();
    const { deps, applyTheme, changeLanguage } = makeDeps({
      storage,
      fetchImpl,
      perUser: async () => true,
      reportLanguage,
    });
    await expect(loadStartupSettings(deps)).resolves.toBe(true);
    expect(changeLanguage).not.toHaveBeenCalledWith('en');
    expect(applyTheme).not.toHaveBeenCalledWith('dark');
    expect(applyTheme).toHaveBeenCalledWith('light');
    expect(storage.data.get('syncvault.ui.language')).toBe('de');
    expect(storage.data.get('syncvault.ui.theme')).toBe('light');
    expect(reportLanguage).toHaveBeenCalledWith('de');
  });

  it('in embedded mode the service still wins, and main hears the language', async () => {
    const reportLanguage = vi.fn();
    const { deps, changeLanguage } = makeDeps({
      fetchImpl: vi.fn(async () => okResponse({ language: 'en', theme: 'dark' })),
      perUser: async () => false,
      reportLanguage,
    });
    await loadStartupSettings(deps);
    expect(changeLanguage).toHaveBeenCalledWith('en');
    expect(reportLanguage).toHaveBeenCalledWith('en');
  });
});
