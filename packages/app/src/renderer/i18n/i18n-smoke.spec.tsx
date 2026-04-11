// ---------------------------------------------------------------------------
// SyncVault — jsdom-based locale smoke test (Welle D Block 2 fallback)
// ---------------------------------------------------------------------------
// The original Block 2 plan was a Playwright+Electron run across all 5
// locales. On Linux dev boxes the Electron e2e chain is currently blocked
// by the @syncvault/core `exports` field (see the header comment in
// e2e/tests/05-performance.spec.ts). Until that infra bug is fixed, this
// spec provides the same signal using React Testing Library under jsdom:
//
//   - Render each major page component in each of de/en/it/fr/es
//   - Catch render-time errors (null-deref, missing i18n interpolation arg,
//     React throw during mount)
//   - Detect i18n "key-leak" strings — react-i18next surfaces missing keys
//     as the key itself, e.g. "settings.missing.key". A single rendered
//     key-leak is a bug that ships to users. This test asserts ZERO such
//     leaks across every (page × locale) matrix cell.
//
// This does NOT replace the eventual Electron e2e locale runs — jsdom can't
// validate pixel-perfect layout or actual service interaction. But it does
// catch the two most common multi-locale bugs (missing keys, render crashes)
// at unit-test speed, which is the right trade-off until Linux e2e is back.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n, { SUPPORTED_LANGUAGES, type SupportedLanguage } from './index.js';
import { NavigationProvider } from '../context/NavigationContext.js';

// Pages to render under each locale. Not every page in the repo — only
// the ones a typical user touches on day one plus Settings (highest i18n
// density).
import { DashboardPage } from '../pages/DashboardPage.js';
import { JobsPage } from '../pages/JobsPage.js';
import { LogsPage } from '../pages/LogsPage.js';
import { SettingsPage } from '../pages/SettingsPage.js';
import { UndoPage } from '../pages/UndoPage.js';
import { HelpPage } from '../pages/HelpPage.js';
import { PhotoSyncPage } from '../pages/PhotoSyncPage.js';

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

// Window.syncvault stub with every IPC surface the pages touch during mount
function installWindowSyncvaultStub(): void {
  Object.defineProperty(window, 'syncvault', {
    value: {
      service: {
        getStatus: vi.fn().mockResolvedValue('running'),
        getAuthToken: vi.fn().mockResolvedValue('test-token'),
        waitReady: vi.fn().mockResolvedValue({ success: true }),
      },
      window: {
        minimize: vi.fn(),
        maximize: vi.fn(),
        close: vi.fn(),
        isMaximized: vi.fn().mockResolvedValue(false),
      },
      app: {
        getVersion: vi.fn().mockResolvedValue('0.2.3'),
        getDocsPath: vi.fn().mockResolvedValue('/tmp/docs'),
        openDocs: vi.fn().mockResolvedValue({ success: true }),
      },
      update: {
        getStatus: vi.fn().mockResolvedValue({ kind: 'idle' }),
        checkForUpdates: vi.fn(),
        downloadUpdate: vi.fn(),
        installAndRestart: vi.fn(),
      },
      shell: {
        openExternal: vi.fn().mockResolvedValue(undefined),
      },
      dialog: {
        openDirectory: vi.fn().mockResolvedValue(null),
      },
      on: vi.fn(),
      removeAllListeners: vi.fn(),
    },
    writable: true,
    configurable: true,
  });
}

function Wrapper({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <I18nextProvider i18n={i18n}>
      <NavigationProvider>{children}</NavigationProvider>
    </I18nextProvider>
  );
}

/** Scan a rendered DOM subtree for react-i18next missing-key leakage. */
function findI18nKeyLeaks(container: HTMLElement): string[] {
  const text = container.textContent ?? '';
  // react-i18next surfaces missing keys as the literal key string. A key
  // is recognisable as 2+ dot-separated lowercase words with letters only.
  // Examples we want to catch: "settings.missing", "dashboard.foo.bar".
  // Examples we do NOT want to flag: version numbers like "0.2.0", IP
  // addresses, URLs, file paths, i18n-escaped interpolations like
  // "{{count}}" (which matchall for the placeholder test elsewhere).
  //
  // Heuristic: [a-z][a-z0-9]* (\. [a-z][a-z0-9]*)+  with at least 2 parts,
  // must start with a lowercase letter, must not be preceded by alnum (so
  // "v0.2.0" is fine but a bare "settings.foo" is flagged).
  const re = /(^|[^\w.])([a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*){1,})/g;
  const leaks = new Set<string>();
  for (const match of text.matchAll(re)) {
    const candidate = match[2];
    if (candidate === undefined) continue;
    // Exclude well-known domain suffixes, URL fragments, etc.
    if (/^(v?\d)/.test(candidate)) continue;
    // Exclude two-part strings that are recognisable English/German words
    // with a common suffix — e.g. "file.txt", "syncvault.app", "a.m.". We
    // keep candidates only if they look like dotted identifiers (>= 4
    // chars in each part is a heuristic for i18n keys which tend to be
    // longer than file extensions).
    const parts = candidate.split('.');
    if (parts.length < 2) continue;
    if (parts.some((p) => p.length < 3)) continue;
    // i18n keys almost never contain obviously English words like "the",
    // "and", "is", "of" — if present, it's probably prose.
    if (/\b(the|and|for|with|from|into|your)\b/.test(candidate)) continue;
    leaks.add(candidate);
  }
  return Array.from(leaks).sort();
}

// Suppress noisy network-fetch errors from components that poll on mount.
// We replace global fetch with a deny-all stub so tests don't hit real
// endpoints, and silence the unhandled-rejection warnings that result.
function installFetchDenyAll(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({}),
      text: () => Promise.resolve(''),
    }),
  );
}

function installMatchMedia(): void {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

// ---------------------------------------------------------------------------
// Pages under test
// ---------------------------------------------------------------------------

const PAGES: Array<{ name: string; Component: () => React.JSX.Element }> = [
  { name: 'DashboardPage', Component: DashboardPage },
  { name: 'JobsPage', Component: JobsPage },
  { name: 'LogsPage', Component: LogsPage },
  { name: 'SettingsPage', Component: SettingsPage },
  { name: 'UndoPage', Component: UndoPage },
  { name: 'HelpPage', Component: HelpPage },
  { name: 'PhotoSyncPage', Component: PhotoSyncPage },
];

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('i18n locale smoke (7 pages × 5 locales = 35 cells)', () => {
  const originalLanguage = i18n.language;

  beforeEach(() => {
    installMatchMedia();
    installFetchDenyAll();
    installWindowSyncvaultStub();
  });

  afterEach(async () => {
    cleanup();
    vi.unstubAllGlobals();
    // Restore the default language so other test files see a pristine state
    await i18n.changeLanguage(originalLanguage);
  });

  for (const lang of SUPPORTED_LANGUAGES) {
    describe(`locale: ${lang}`, () => {
      for (const { name, Component } of PAGES) {
        it(`${name} renders without crashing`, async () => {
          await i18n.changeLanguage(lang);
          // render() throws if the component throws during mount — that
          // IS the pass/fail signal for "no crash under this locale".
          const { container, unmount } = render(<Component />, { wrapper: Wrapper });
          expect(container).toBeInTheDocument();
          unmount();
        });

        it(`${name} has no i18n key leaks`, async () => {
          await i18n.changeLanguage(lang);
          const { container, unmount } = render(<Component />, { wrapper: Wrapper });
          const leaks = findI18nKeyLeaks(container);
          // We explicitly allow the brand key "syncvault.app" because it's
          // the literal website URL, not an i18n key. Same for "localhost"
          // patterns that show up as demo URLs in the Help page.
          const filtered = leaks.filter(
            (k) => !k.startsWith('syncvault.') && !k.includes('localhost') && !k.includes('127.'),
          );
          if (filtered.length > 0) {
            throw new Error(
              `${name} in ${lang} has ${filtered.length} i18n key leak(s): ${filtered.join(', ')}`,
            );
          }
          expect(filtered).toEqual([]);
          unmount();
        });
      }
    });
  }
});
