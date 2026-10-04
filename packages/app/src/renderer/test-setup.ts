// ---------------------------------------------------------------------------
// localStorage polyfill for Node 25+
// ---------------------------------------------------------------------------
// Node 25 ships an experimental native `localStorage` global that is only
// functional when `--localstorage-file=<path>` is set. Without that flag
// (which is our case — vitest does not set it) the global is a broken stub
// missing `.clear()`, `.setItem()`, etc. Node 25 installs it onto globalThis
// *before* jsdom's own Storage reaches it, so tests that touch localStorage
// (usePipelineSettings, useNodeFrequency) crash with
// `localStorage.clear is not a function`.
//
// Fix: install a simple in-memory polyfill matching the Storage interface
// on both globalThis and (when present) the jsdom window, overwriting the
// broken Node global. This runs before any test file is imported because
// vitest loads setupFiles before spec files.
// ---------------------------------------------------------------------------

function createStoragePolyfill(): Storage {
  const store = new Map<string, string>();
  // Real Storage.prototype coerces both key and value to strings for every
  // method call (see WHATWG Storage spec §5). Mirror that behaviour so a
  // test passing a non-string key (e.g. `localStorage.setItem(42, 'x')`
  // via any-cast) sees the same rounding the real API would give.
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string): string | null {
      return store.get(String(key)) ?? null;
    },
    key(index: number): string | null {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string): void {
      store.delete(String(key));
    },
    setItem(key: string, value: string): void {
      store.set(String(key), String(value));
    },
  };
}

function installStoragePolyfill(): void {
  const existing = (globalThis as { localStorage?: Storage }).localStorage;
  if (existing && typeof existing.clear === 'function' && typeof existing.setItem === 'function') {
    return; // something already installed a working Storage — leave it alone
  }
  const polyfill = createStoragePolyfill();
  Object.defineProperty(globalThis, 'localStorage', {
    value: polyfill,
    writable: true,
    configurable: true,
  });
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', {
      value: polyfill,
      writable: true,
      configurable: true,
    });
  }
}

installStoragePolyfill();

// ---------------------------------------------------------------------------
// WebSocket stub — keep unit tests off the network
// ---------------------------------------------------------------------------
// Renderer hooks (useWebSocket) open `ws://127.0.0.1:7432` on mount. Under
// jsdom the global `WebSocket` resolves to Node's undici implementation, which
// makes a REAL connection. When a SyncVault service is listening on :7432
// (e.g. the installed app running during local dev), the connection succeeds
// and undici's `onConnectionEstablished` trips a Node event-target bug
// (`TypeError: The "event" argument must be an instance of Event`) that surfaces
// as an unhandled error and fails the whole vitest run — non-deterministically,
// depending only on whether the app happens to be running. A unit suite must
// never touch the network. Install an inert stub that never connects or fires
// events. Specs that actually exercise the socket (useWebSocket.spec,
// DashboardPage.spec, …) call `vi.stubGlobal('WebSocket', …)` themselves, which
// transparently overrides this default for the duration of those tests.
class InertWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly url: string;
  readyState = InertWebSocket.CONNECTING;
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(): void {}
  removeEventListener(): void {}
  send(): void {}
  close(): void {
    this.readyState = InertWebSocket.CLOSED;
  }
}

Object.defineProperty(globalThis, 'WebSocket', {
  value: InertWebSocket,
  writable: true,
  configurable: true,
});

import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, expect } from 'vitest';
import { toHaveNoViolations } from 'jest-axe';

// Initialize i18n so all components get translated strings in tests
import './i18n/index.js';

expect.extend(toHaveNoViolations);

afterEach(() => {
  cleanup();
});
