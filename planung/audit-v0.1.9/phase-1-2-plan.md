# SyncVault v0.1.9 Audit — Phase 1 & 2 Implementation Plan

> ✅ **Status (as of v0.2.3, 2026-04-11):** All 21 Phase 1 + Phase 2 tasks
> below were closed in v0.2.0 (tag `ae3103c`, released 2026-04-10). The
> plan is preserved for historical paper trail. Deferred items from the
> final intensive review live in
> [`phase-3-backlog.md`](phase-3-backlog.md); new findings surfaced
> after the tag are in
> [`../audit-v0.2.1/review-findings.md`](../audit-v0.2.1/review-findings.md)
> and the forward baseline in
> [`../audit-v0.2.3/review-findings.md`](../audit-v0.2.3/review-findings.md).

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the critical security, correctness and performance findings from the 2026-04-10 audit (see `code-review.md`, `security-audit.md`, `performance-review.md` in this folder) so that v0.2.0 can ship with authenticated API, a 250 MB smaller installer, 1–2 s faster cold start, and without the known-broken pause/resume path.

**Architecture:**

- **Phase 1 (Emergency):** remove the `enableAuth: false` backdoor, strip the 470 MB `node-llama-cpp` prebuilts from the installer, re-enable ASAR packing, stop blocking window creation on the embedded service, fix the `resumeJob` DB query bug, upgrade vulnerable dependencies. These are either user-visible perf wins or exploitable today.
- **Phase 2 (Hardening):** defense-in-depth layer — a file-path allowlist policy, discriminated-union workflow schemas, URL-scheme allowlist for `shell.openExternal`, SFTP host-key verification (TOFU), DPAPI/keytar for AI API keys, Fastify rate limiting, logger redaction, renderer code-splitting, and the missing pause/resume UI.

**Tech Stack:** Node 20, TypeScript 5 strict, Fastify 5, Electron 40, React 19 + Vite 7, better-sqlite3 12, Zod 4, Vitest 4, electron-builder 26. No new frameworks are introduced. Two new npm dependencies: `@fastify/rate-limit`, `keytar`.

**Before you start each task:**

1. Read the audit files in this folder if you want the full context for a finding.
2. Run `npm run build && npm test` on a clean checkout and make sure everything is green. If not, stop and fix first.
3. Each task is independently committable. Follow SDD (`planung/code-quality.md`): write the failing test, run it, implement, run it, commit.

---

## Phase 1 — Emergency fixes

Total estimate: ~1 day of focused work. **Do these in order** — some later tasks depend on earlier ones (Task 1.3 depends on Task 1.1, and Task 1.6 depends on Task 1.5).

### Task 1.1 — Enable auth in the embedded service and wire the token through IPC

**Background:** `packages/app/src/main/electron-main.ts:35` passes `enableAuth: false`. Every `/api/*` route is unauthenticated. Any local process or local HTML file opened in a browser can create jobs, run them, read the settings, etc. The fix is three things:

1. Turn auth on in the server factory.
2. Expose the generated token from the embedded server to the Electron main process → renderer via the **already existing** IPC channel `service:authToken` (defined in `preload.ts:32` and `ipc-handlers.ts:55`, but currently backed by the broken `service-manager.getAuthToken()` which POSTs to a non-existent endpoint).
3. Make `useServiceApi.request()` attach `Authorization: Bearer <token>` to every REST call, and the WebSocket client append `?token=<token>` to the WS URL (the `ws-routes.ts:92` plugin already reads this query param).

**Dev mode considerations:** `startEmbeddedService()` returns early in development (line 30). In dev, the external service started by `npm run dev -w packages/service` generates its own token in a different DB. We handle this by having the dev service write its token to a sidecar file that `ipc-handlers.ts` reads as a fallback.

**Files:**

- Modify: `packages/app/src/main/electron-main.ts:35` (flip the flag, keep a reference to token)
- Modify: `packages/app/src/main/electron-main.ts` (add `authToken` variable + export for ipc handler)
- Modify: `packages/app/src/main/service-manager.ts:34-54` (replace broken `getAuthToken()`)
- Modify: `packages/app/src/main/ipc-handlers.ts:55-57` (read from `embeddedServer.repos.settings` or sidecar file)
- Modify: `packages/app/src/renderer/hooks/useServiceApi.ts:73-114` (attach auth header)
- Modify: `packages/app/src/renderer/hooks/useWebSocket.ts` (append `?token=` query param)
- Modify: `packages/service/src/start.ts` (write token sidecar file in dev)
- Test: `packages/service/src/routes/job-routes.spec.ts` (add auth enforcement test — currently none of the route specs set `enableAuth: true`, which is itself a gap)
- Test: `packages/app/src/renderer/hooks/useServiceApi.spec.ts` (new — verify auth header is attached)

- [ ] **Step 1.1.1: Write a failing integration test that verifies the embedded server rejects unauthenticated requests**

Add to `packages/service/src/routes/job-routes.spec.ts`:

```ts
describe('auth enforcement', () => {
  it('returns 401 on /api/jobs when auth is enabled and no token is sent', async () => {
    const server = await createServer({ dbPath: ':memory:', enableAuth: true, logger: false });
    const response = await server.inject({ method: 'GET', url: '/api/jobs' });
    expect(response.statusCode).toBe(401);
    await server.close();
  });

  it('returns 200 on /api/jobs when a valid Bearer token is provided', async () => {
    const server = await createServer({ dbPath: ':memory:', enableAuth: true, logger: false });
    const token = server.repos.settings.get('auth_token');
    expect(token).toBeTruthy();
    const response = await server.inject({
      method: 'GET',
      url: '/api/jobs',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);
    await server.close();
  });
});
```

- [ ] **Step 1.1.2: Run the new tests to verify they fail**

Run: `npm run test:service -- --run job-routes.spec.ts`

Expected: the first test passes (auth already rejects missing header) but the second currently fails because `repos` is private → cast through `as any` if needed, or add a public getter. Document the failure mode before moving on.

- [ ] **Step 1.1.3: Flip `enableAuth: false` → remove the flag so the default (`true`) is used**

Edit `packages/app/src/main/electron-main.ts:35`:

```ts
// before
embeddedServer = await createServer({ dbPath, enableAuth: false, logger: false, logDir });

// after
embeddedServer = await createServer({ dbPath, logger: false, logDir });
```

- [ ] **Step 1.1.4: Add a module-level `authToken` cache in electron-main.ts and populate it from the embedded server**

Edit `packages/app/src/main/electron-main.ts` near the other module-level vars at the top:

```ts
let embeddedServer: any = null;
let embeddedAuthToken: string | null = null;

export function getEmbeddedAuthToken(): string | null {
  return embeddedAuthToken;
}
```

And in `startEmbeddedService()` right after `embeddedServer.listen(...)`:

```ts
// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment
embeddedAuthToken = embeddedServer.repos.settings.get('auth_token') ?? null;
if (!embeddedAuthToken) {
  throw new Error('Embedded service did not generate an auth token');
}
```

- [ ] **Step 1.1.5: Update the IPC handler to return the cached token**

Edit `packages/app/src/main/ipc-handlers.ts:55-57`:

```ts
// before
ipcMain.handle('service:authToken', () => {
  return serviceManager.getAuthToken();
});

// after
import { getEmbeddedAuthToken } from './electron-main.js';
import { readFileSync } from 'node:fs';

ipcMain.handle('service:authToken', () => {
  // Production: embedded server
  const embedded = getEmbeddedAuthToken();
  if (embedded) return embedded;

  // Development: read sidecar file written by the external dev service
  if (process.env['NODE_ENV'] === 'development') {
    try {
      const tokenPath = path.join(app.getPath('userData'), 'dev-auth-token');
      return readFileSync(tokenPath, 'utf8').trim();
    } catch {
      return null;
    }
  }
  return null;
});
```

Delete the broken `ServiceManager.getAuthToken()` method entirely (the `authToken` field too) — it is now dead code. This avoids the forbidden cast and removes the POST to a non-existent endpoint.

- [ ] **Step 1.1.6: Make the dev service write its token to a sidecar file**

Edit `packages/service/src/start.ts`. After the server is listening:

```ts
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// ... after server.listen() ...

if (process.env['NODE_ENV'] === 'development') {
  const userData = path.join(os.homedir(), 'AppData', 'Roaming', '@syncvault', 'app');
  try {
    mkdirSync(userData, { recursive: true });
    const token = server.repos.settings.get('auth_token');
    if (token) {
      writeFileSync(path.join(userData, 'dev-auth-token'), token, { mode: 0o600 });
    }
  } catch (err) {
    console.warn('Could not write dev auth token sidecar:', err);
  }
}
```

Note: the file is chmod 600 on POSIX; Windows inherits the user's ACL. Add `dev-auth-token` to `.gitignore` in the repo root.

- [ ] **Step 1.1.7: Write a failing renderer test: `request()` must attach the Authorization header**

Create `packages/app/src/renderer/hooks/useServiceApi.spec.ts` (or add to the existing spec if present):

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useServiceApi } from './useServiceApi.js';

describe('useServiceApi auth', () => {
  beforeEach(() => {
    (globalThis as any).window = {
      syncvault: {
        service: { getAuthToken: vi.fn().mockResolvedValue('test-token-abc') },
      },
    };
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ data: [] }),
    }) as any;
  });

  it('attaches Authorization: Bearer header to GET /api/jobs', async () => {
    const { result } = renderHook(() => useServiceApi());
    await result.current.fetchJobs();
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/jobs'),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-token-abc' }),
      }),
    );
  });
});
```

Run: `npm run test:app -- --run useServiceApi.spec.ts`

Expected: FAIL — `request()` does not currently read the token.

- [ ] **Step 1.1.8: Make `request()` attach the Authorization header**

Edit `packages/app/src/renderer/hooks/useServiceApi.ts:85-114`:

```ts
async function getAuthHeader(): Promise<Record<string, string>> {
  try {
    const token = await window.syncvault?.service?.getAuthToken?.();
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const url = `${BASE_URL}${path}`;
  const authHeaders = await getAuthHeader();
  const headers: Record<string, string> = {
    ...authHeaders,
    ...(init?.headers as Record<string, string>),
  };
  if (init?.body) {
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetch(url, { ...init, headers });

  if (!response.ok) {
    const text = await response.text().catch(() => 'Unknown error');
    throw new ServiceApiError(text, response.status);
  }
  if (response.status === 204) return undefined as T;
  const json = (await response.json()) as Record<string, unknown>;
  if (json && typeof json === 'object' && 'data' in json && !('kind' in json)) {
    return json.data as T;
  }
  return json as T;
}
```

Re-run the tests. Expected: all PASS.

- [ ] **Step 1.1.9: Append the token to the WebSocket URL**

Edit `packages/app/src/renderer/hooks/useWebSocket.ts` — find the line that constructs the WS URL and change it:

```ts
// before
const wsUrl = `ws://localhost:7432/ws`;

// after
const token = await window.syncvault?.service?.getAuthToken?.();
const wsUrl = `ws://localhost:7432/ws${token ? `?token=${encodeURIComponent(token)}` : ''}`;
```

You may need to make `connect` async — verify the existing hook structure and adapt. Add a spec test that verifies the URL contains the token when one is returned from the IPC mock.

- [ ] **Step 1.1.10: Fix `service-manager.ts` — make WebSocket also append the token**

`service-manager.ts` runs in the Electron main process and connects a second WS for the tray icon's live status. It must also auth:

```ts
// In connectWebSocket(), before `new WebSocket(this.wsUrl)`:
const token = this.tokenProvider();
const wsUrl = token ? `${this.wsUrl}?token=${encodeURIComponent(token)}` : this.wsUrl;
this.ws = new WebSocket(wsUrl);
```

Prefer constructor injection over importing from electron-main.ts to avoid a cycle:

```ts
export class ServiceManager {
  constructor(
    baseUrl = 'http://localhost:7432',
    private readonly tokenProvider: () => string | null = () => null,
  ) { ... }
}

// in electron-main.ts:
const serviceManager = new ServiceManager(undefined, () => embeddedAuthToken);
```

- [ ] **Step 1.1.11: Run the full test suite**

Run: `npm test`

Expected: all 1489+ tests pass. If anything is red it's a spec that forgot to use `enableAuth: false` — grep for `createServer({` under `packages/service/src/**/*.spec.ts` and fix each.

- [ ] **Step 1.1.12: Manual smoke test in dev mode**

Run: `npm run dev`

Expected: app opens, dashboard loads jobs, running a job works, WebSocket shows live progress. If 401s appear in the console, the sidecar token file is missing or the renderer is calling the API before `getAuthToken()` resolves — add a one-time bootstrap wait.

- [ ] **Step 1.1.13: Commit**

```bash
git add packages/app/src/main/electron-main.ts \
        packages/app/src/main/ipc-handlers.ts \
        packages/app/src/main/service-manager.ts \
        packages/app/src/renderer/hooks/useServiceApi.ts \
        packages/app/src/renderer/hooks/useWebSocket.ts \
        packages/service/src/start.ts \
        packages/service/src/routes/job-routes.spec.ts \
        packages/app/src/renderer/hooks/useServiceApi.spec.ts \
        .gitignore

git commit -m "fix(app,service): enforce bearer-token auth on embedded service (SEC-1)"
```

Detailed message body (multi-line): "Removes enableAuth: false from the production Electron build. The embedded Fastify server now generates a token on first start and the Electron main process caches it and exposes it via the existing service:authToken IPC channel. The renderer's useServiceApi hook and WebSocket client attach the token to every request. In dev mode the external service writes a sidecar file that main reads as a fallback. Closes audit finding SEC-1 (CRITICAL - unauthenticated REST API)."

---

### Task 1.2 — Exclude `node-llama-cpp` prebuilts from the installer

**Background:** `npm audit`'s `@node-llama-cpp/*` submodules account for 497 MB of the 799 MB unpacked install — 62 %. Removing them shrinks the installer from 389 MB to ~140 MB. The AI-chat feature already does `await import('node-llama-cpp')` lazily in `llm-service.ts:82` and the default backend is the Anthropic REST API, so no runtime behavior changes for 99 % of users.

**Files:**

- Modify: `packages/app/electron-builder.yml:26-32` (add file excludes)
- Modify: `packages/service/package.json:37-39` (consider removing `optionalDependencies` entirely)

- [ ] **Step 1.2.1: Measure the current installer size**

Run (PowerShell-style; adapt to bash if needed):

- `ls -lh packages/app/dist/installer/`
- If no build exists, build first: `cd packages/app && npm run dist && cd ../..`
- `du -sh packages/app/dist/installer/win-unpacked/resources/app/node_modules/@node-llama-cpp/`
- `ls -lh packages/app/dist/installer/SyncVault\ Setup\ 0.1.9.exe`

Record the numbers. Expected: `@node-llama-cpp` is ~497 MB, installer is ~389 MB.

- [ ] **Step 1.2.2: Add excludes to electron-builder.yml**

Edit `packages/app/electron-builder.yml:26-32`:

```yaml
files:
  - dist/**/*
  - '!dist/installer/**'
  - assets/**/*
  - node_modules/**/*
  - '!node_modules/@node-llama-cpp/**'
  - '!node_modules/node-llama-cpp/**'
  - package.json
  - docs/**/*
```

**⚠ Do NOT exclude `@fastify/swagger` or `@fastify/swagger-ui` in this task.** `server.ts` imports them statically at module load (lines 8-9) and registers them unconditionally. Excluding them from the installer will crash the packaged embedded service with `ERR_MODULE_NOT_FOUND`. The swagger excludes are deferred to Task 2.13 (Step 2.13.3) where the conditional registration lands atomically with the excludes.

- [ ] **Step 1.2.3: Rebuild and verify the install shrank**

Run in order:

- `taskkill //F //IM electron.exe` (ignore errors if not running)
- `cd packages/app && npm run dist && cd ../..`
- `du -sh packages/app/dist/installer/win-unpacked/resources/app/node_modules/@node-llama-cpp/` (expected: "cannot access" or 0 bytes)
- `ls -lh packages/app/dist/installer/SyncVault\ Setup\ 0.1.9.exe` (expected: ~140 MB, down from 389 MB)

- [ ] **Step 1.2.4: Manual smoke test that the installer works without llama-cpp**

Install the new NSIS installer on a clean folder or rename the old one first. Launch SyncVault. Go to Settings → AI and confirm:

- The chat page opens without error.
- Selecting the Anthropic backend and sending a message works.
- Selecting the "Local LLM" backend shows a helpful error ("node-llama-cpp is not installed") rather than crashing.

If the local-LLM selection hard-crashes, catch the import error in `llm-service.ts`:

```ts
// in llm-service.ts:82 area
try {
  const mod = await import('node-llama-cpp');
  // ... existing code
} catch (err) {
  throw new Error(
    'Local LLM backend is not installed. Please select Anthropic or a custom provider.',
  );
}
```

- [ ] **Step 1.2.5: Commit**

```bash
git add packages/app/electron-builder.yml packages/service/src/services/llm-service.ts
git commit -m "build(app): exclude node-llama-cpp prebuilts from installer (PERF)"
```

---

### Task 1.3 — Re-enable ASAR packing

**Background:** `asar: false` in `electron-builder.yml:17` is documented as needed for workspace symlinks, but `copy-workspace-deps.mjs` has made that reason obsolete — all workspace deps are physically copied before packing. ASAR on bundles 8,860 files in `resources/app` into one archive file, dramatically speeding up NTFS stat cost at startup AND reducing the per-file extraction pain during install (especially under Windows Defender real-time scan).

**Files:**

- Modify: `packages/app/electron-builder.yml:17` (flip `asar: false` → `asar: true` + add `asarUnpack`)
- Verify: native modules still load (better-sqlite3, cpu-features)

- [ ] **Step 1.3.1: Set `asar: true` and declare asarUnpack entries**

Edit `packages/app/electron-builder.yml`:

```yaml
# before
asar: false

# after
asar: true
asarUnpack:
  - 'node_modules/better-sqlite3/build/Release/*.node'
  - 'node_modules/cpu-features/build/Release/*.node'
  - 'node_modules/@syncvault/core/dist/**/*.node'
  - 'docs/manual/**/*'
```

The `.node` files must be unpacked because Node's `dlopen` cannot load from inside an ASAR. The `docs/manual` unpack is because `shell.openExternal(file://.../docs/manual/index.html)` needs a real filesystem path.

- [ ] **Step 1.3.2: Build and verify that the ASAR was produced**

Run:

- `taskkill //F //IM electron.exe`
- `cd packages/app && npm run dist && cd ../..`
- `ls packages/app/dist/installer/win-unpacked/resources/` — expected: `app.asar` file + `app.asar.unpacked` directory
- `ls packages/app/dist/installer/win-unpacked/resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/` — expected: `better_sqlite3.node`

- [ ] **Step 1.3.3: Smoke test that the app still launches and the DB works**

Install the NSIS installer. Launch SyncVault. Verify:

- Dashboard loads (DB read works → better-sqlite3 loaded from asar.unpacked)
- Create a test job (DB write works)
- Help page → click "Benutzerhandbuch öffnen" (opens `file://.../docs/manual/index.html` → works because `docs/manual/**` is unpacked)

If the DB fails to open with `Error: Cannot find module 'better_sqlite3.node'`, use Glob to verify the actual native module path:

`find packages/app/dist/installer/win-unpacked/resources -name "*.node"` (or equivalent Glob)

- [ ] **Step 1.3.4: Measure the install speed improvement**

Run (PowerShell):

```
Measure-Command { & "packages/app/dist/installer/SyncVault Setup 0.1.9.exe" /S /D=$env:TEMP/svtest }
```

Record the TotalSeconds. Expected: 20-60% faster than the pre-asar baseline.

- [ ] **Step 1.3.5: Commit**

```bash
git add packages/app/electron-builder.yml
git commit -m "build(app): re-enable asar packing (PERF)"
```

---

### Task 1.4 — Start embedded service in parallel with window creation

**Background:** `electron-main.ts:160` does `await startEmbeddedService()` before `createWindow()`. The service registers 13 Fastify plugins, opens the DB, runs migrations, starts the sync engine scheduler, and binds port 7432 — 0.8-2.0 s on a cold start. The window could render the splash screen immediately and the service could come up in parallel; the renderer already polls `/health` via `ServiceManager.checkStatus()` so the wiring is half there.

**Files:**

- Modify: `packages/app/src/main/electron-main.ts:159-177` (don't await)
- Modify: `packages/app/src/main/ipc-handlers.ts` (expose a `service:waitReady` channel the renderer can await before the first API call)
- Modify: `packages/app/src/main/preload.ts` (expose `service.waitReady()`)
- Modify: `packages/app/src/renderer/main.tsx` or `App.tsx` (await readiness before mounting data-fetching components)

- [ ] **Step 1.4.1: Refactor `startEmbeddedService()` to expose a ready-promise**

Edit `packages/app/src/main/electron-main.ts`:

```ts
let embeddedServer: any = null;
let embeddedAuthToken: string | null = null;
let serviceReadyPromise: Promise<{ success: boolean; error?: string }> | null = null;

function startEmbeddedServiceAsync(): Promise<{ success: boolean; error?: string }> {
  if (serviceReadyPromise) return serviceReadyPromise;
  serviceReadyPromise = startEmbeddedService();
  return serviceReadyPromise;
}

export function waitForService(): Promise<{ success: boolean; error?: string }> {
  return serviceReadyPromise ?? Promise.resolve({ success: false, error: 'not started' });
}
```

(`startEmbeddedService` itself stays the same; we just wrap it.)

- [ ] **Step 1.4.2: Do not await the service before opening the window**

Edit the `app.whenReady()` block at line 159-177:

```ts
void app.whenReady().then(() => {
  // Start service in parallel — no await.
  void startEmbeddedServiceAsync().then((result) => {
    if (!result.success) {
      // Don't block window creation, but inform the user asynchronously.
      dialog.showErrorBox(
        'SyncVault — Service-Fehler',
        `Der eingebettete Service konnte nicht gestartet werden.\n\n${result.error ?? 'Unbekannter Fehler'}\n\nDetails: ${app.getPath('userData')}\\service-error.log`,
      );
    } else if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('service:ready');
    }
  });

  // Open the window immediately — splash is shown by the inline HTML.
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
```

- [ ] **Step 1.4.3: Add `service:waitReady` IPC handler**

Edit `packages/app/src/main/ipc-handlers.ts`. Add to `CHANNELS`:

```ts
'service:waitReady',
```

And the handler:

```ts
import { waitForService } from './electron-main.js';

ipcMain.handle('service:waitReady', async () => {
  return waitForService();
});
```

- [ ] **Step 1.4.4: Expose `service.waitReady()` in the preload**

Edit `packages/app/src/main/preload.ts` service block:

```ts
service: {
  getStatus: (): Promise<'running' | 'stopped' | 'error'> => ipcRenderer.invoke('service:status'),
  getAuthToken: (): Promise<string | null> => ipcRenderer.invoke('service:authToken'),
  waitReady: (): Promise<{ success: boolean; error?: string }> => ipcRenderer.invoke('service:waitReady'),
},
```

Also add `'service:ready'` to `VALID_CHANNELS` so the renderer can listen for the completion event.

- [ ] **Step 1.4.5: Update the renderer to await service readiness before fetching data**

Edit `packages/app/src/renderer/main.tsx` (or wherever the React app mounts). At the earliest possible point:

```tsx
// Before mounting the full app, wait for the service to be ready.
// This keeps the splash screen visible until the embedded service is reachable,
// but does not delay the Electron window from opening.

async function bootstrap() {
  const result = await window.syncvault?.service?.waitReady?.();
  if (!result?.success) {
    // Service failed — show a minimal error UI instead of the full app.
    document.body.innerHTML =
      '<div class="sv-boot-error">Service konnte nicht gestartet werden.</div>';
    return;
  }
  // Proceed with normal React render.
  ReactDOM.createRoot(document.getElementById('root')!).render(<App />);
  // Remove splash — existing logic in main.tsx.
}

bootstrap();
```

Check the current main.tsx to see how splash removal is done today — that logic should remain, wrapped in the bootstrap path.

- [ ] **Step 1.4.6: Verify cold-start timing with an instrumentation log**

Temporarily add timing logs in `electron-main.ts`:

```ts
const t0 = Date.now();
void app.whenReady().then(() => {
  console.log('[timing] whenReady:', Date.now() - t0, 'ms');
  const tSvc = Date.now();
  void startEmbeddedServiceAsync().then(() => {
    console.log('[timing] service-ready:', Date.now() - tSvc, 'ms (parallel with window)');
  });
  createWindow();
  mainWindow?.webContents.once('did-finish-load', () => {
    console.log('[timing] window did-finish-load:', Date.now() - t0, 'ms');
  });
});
```

Build and run `packages/app/dist/installer/win-unpacked/SyncVault.exe`. Record timings. Expected: `did-finish-load` should now be significantly lower than `service-ready`, proving parallelism works.

Revert the console.log lines before committing — they were diagnostic only.

- [ ] **Step 1.4.7: Commit**

```bash
git add packages/app/src/main/electron-main.ts \
        packages/app/src/main/ipc-handlers.ts \
        packages/app/src/main/preload.ts \
        packages/app/src/renderer/main.tsx

git commit -m "perf(app): start embedded service in parallel with window (PERF-1)"
```

---

### Task 1.5 — Upgrade vulnerable dependencies

**Background:** `npm audit --workspaces` reports 9 HIGH-severity CVEs. The worst: `basic-ftp@5.2.0` CRLF injection (CVSS 8.6) and `electron@40.6.1` contextIsolation bypass (CVSS 8.4, GHSA-jfqg-hf23-qpw2). The Electron bypass is especially bad because contextIsolation is our primary renderer sandbox.

**Files:**

- Modify: `package-lock.json` (via `npm audit fix`)
- Modify: `packages/app/package.json` (electron version)
- Modify: `packages/app/electron-builder.yml:15` (electronVersion string)

- [ ] **Step 1.5.1: Record the current vulnerability baseline**

Run: `npm audit --workspaces --audit-level=high > planung/audit-v0.1.9/npm-audit-before.txt`

Then read the first 40 lines of that file to confirm the content.

- [ ] **Step 1.5.2: Run `npm audit fix` for non-breaking upgrades**

Run: `npm audit fix --workspaces`

Expected output: several packages upgraded (basic-ftp, nodemailer, tar, undici, picomatch, yaml, @xmldom/xmldom, brace-expansion, vite). Does not touch Electron (major-version bumps excluded from audit fix).

- [ ] **Step 1.5.3: Bump Electron to the latest patch in the 40.x line**

Check the current latest version: `npm view electron@40 version`

Assume this returns something like `40.8.4`. Update `packages/app/package.json`:

```json
"electron": "^40.8.4"
```

And `packages/app/electron-builder.yml:15`:

```yaml
electronVersion: '40.8.4'
```

Then reinstall: `npm install`

- [ ] **Step 1.5.4: Run the full test suite**

Run: `npm test`

Expected: all tests pass. If tests fail, a breaking API change in a dep is the likely cause — most commonly `basic-ftp` (the FTP adapter tests may need to be adapted if the new version tightened path validation).

- [ ] **Step 1.5.5: Run `npm audit` again and verify HIGH findings are gone**

Run: `npm audit --workspaces --audit-level=high`

Expected: 0 HIGH findings. MODERATE may remain; fix or accept-document each one in a follow-up task.

Save the new baseline: `npm audit --workspaces > planung/audit-v0.1.9/npm-audit-after.txt`

- [ ] **Step 1.5.6: Full build smoke test**

Run in order:

- `taskkill //F //IM electron.exe` (ignore errors)
- `node packages/app/scripts/prep-wincodesign.mjs`
- `npm run build --workspaces --if-present`
- `cd packages/app && CSC_IDENTITY_AUTO_DISCOVERY=false npm run dist && cd ../..`

Install the resulting NSIS installer and verify the app still works: dashboard, job run, FTP test connection (if configured), WebSocket live updates, tray icon.

- [ ] **Step 1.5.7: Commit**

```bash
git add package.json package-lock.json \
        packages/app/package.json \
        packages/app/electron-builder.yml \
        planung/audit-v0.1.9/npm-audit-before.txt \
        planung/audit-v0.1.9/npm-audit-after.txt

git commit -m "chore(deps): fix 9 HIGH-severity CVEs + electron 40.8.4 (SEC-C4)"
```

---

### Task 1.6 — Disable `autoDownload` until code signing is in place

**Background:** `auto-updater.ts:35` sets `autoDownload = true`, and `electron-builder.yml:146-151` shows the code signing block is commented out. If the GitHub account is ever compromised, every user silently installs a malicious update. Setting `autoDownload = false` adds a manual confirmation step — users see the release notes and the URL before consenting. This is temporary until Task 2.3 (code signing) lands.

**Files:**

- Modify: `packages/app/src/main/auto-updater.ts` (`autoDownload = false`)
- Modify: the renderer's update UI (wherever `update:available` is handled) to show an explicit "Download and install" button

- [ ] **Step 1.6.1: Locate and read the current auto-updater setup**

Read `packages/app/src/main/auto-updater.ts` and the renderer component that handles update events. Note the current flow.

- [ ] **Step 1.6.2: Set `autoDownload = false`**

Edit `packages/app/src/main/auto-updater.ts` at the line (~35) that sets `autoUpdater.autoDownload`:

```ts
// before
autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true;

// after
autoUpdater.autoDownload = false; // SEC-C7: require explicit user consent until code signing (Task 2.3)
autoUpdater.autoInstallOnAppQuit = true; // OK — user already consented to download
```

- [ ] **Step 1.6.3: Add an IPC channel `update:download` that the renderer calls after user consent**

Edit `ipc-handlers.ts`:

```ts
// Add 'update:download' to CHANNELS

ipcMain.handle('update:download', async () => {
  await autoUpdater.downloadUpdate();
});
```

Expose in `preload.ts`:

```ts
update: {
  getStatus: () => ipcRenderer.invoke('update:getStatus'),
  checkForUpdates: (): Promise<void> => ipcRenderer.invoke('update:check'),
  downloadUpdate: (): Promise<void> => ipcRenderer.invoke('update:download'),
  installAndRestart: (): Promise<void> => ipcRenderer.invoke('update:install'),
},
```

- [ ] **Step 1.6.4: Update the renderer update dialog to show a Download button**

Find the component that listens for `update:available` and renders the update notification. It currently probably says "Update is downloading…" — change it to:

```tsx
{
  updateState === 'available' && (
    <div className="sv-update-banner" role="status">
      <h3>{t('update.available.title')}</h3>
      <p>{t('update.available.version', { version: updateInfo.version })}</p>
      <a
        href={updateInfo.releaseNotesUrl}
        onClick={(e) => {
          e.preventDefault();
          window.syncvault?.shell?.openExternal(updateInfo.releaseNotesUrl);
        }}
      >
        {t('update.available.releaseNotes')}
      </a>
      <button onClick={() => window.syncvault?.update?.downloadUpdate()}>
        {t('update.available.downloadButton')}
      </button>
      <button onClick={() => setDismissed(true)}>{t('update.available.later')}</button>
    </div>
  );
}
```

Add the i18n keys in `packages/app/src/renderer/i18n/locales/{de,en}/translation.json` (use the existing style — search for other `update.*` keys).

- [ ] **Step 1.6.5: Smoke test**

Run `npm run dev` and trigger a fake update availability (either by mocking or by publishing a test tag to a test repo). Verify:

- The update banner shows
- Clicking "Release Notes" opens the browser
- Clicking "Download" starts the download
- Install-on-quit still works

- [ ] **Step 1.6.6: Commit**

```bash
git commit -m "security(app): require user consent for auto-updates (SEC-C7)"
```

---

### Task 1.7 — Fix the `resumeJob` lookup bug

**Background:** `sync-engine-service.ts:202-205` uses `findByJobId(jobId, { limit: 1 })` to find the paused run, then filters for `status === Paused`. Because #55 now silently creates `skipped` runs when cron fires during a pause, the paused run is no longer `runs[0]` and resume returns 409 "No paused run found" forever. See CODE-H1 in `code-review.md`.

**Files:**

- Modify: `packages/core/src/db/run-repository.ts` (add `findLatestByJobIdAndStatus`)
- Modify: `packages/service/src/services/sync-engine-service.ts:202-205` (use new method)
- Test: `packages/core/src/db/run-repository.spec.ts` (new method coverage)
- Test: `packages/service/src/services/sync-engine-service.spec.ts` (regression — pause, create skipped, resume still works)

- [ ] **Step 1.7.1: Write a failing regression test in run-repository.spec.ts**

```ts
describe('findLatestByJobIdAndStatus', () => {
  it('returns the most recent run with the given status, ignoring later runs of other statuses', () => {
    const repo = new RunRepository(db);
    const jobId = 'job-1';

    repo.create({ jobId, status: RunStatus.Paused, startedAt: 1000 /* ... */ });
    repo.create({ jobId, status: RunStatus.Skipped, startedAt: 2000 /* ... */ });
    repo.create({ jobId, status: RunStatus.Running, startedAt: 3000 /* ... */ });

    const paused = repo.findLatestByJobIdAndStatus(jobId, RunStatus.Paused);
    expect(paused).not.toBeNull();
    expect(paused?.startedAt).toBe(1000);
  });

  it('returns null when no run with the given status exists', () => {
    const repo = new RunRepository(db);
    expect(repo.findLatestByJobIdAndStatus('job-1', RunStatus.Paused)).toBeNull();
  });
});
```

Run: `npm run test:core -- --run run-repository.spec.ts`

Expected: FAIL — `findLatestByJobIdAndStatus is not a function`.

- [ ] **Step 1.7.2: Implement the new repository method**

Add to `packages/core/src/db/run-repository.ts`:

```ts
findLatestByJobIdAndStatus(jobId: string, status: RunStatus): Run | null {
  const row = this.db
    .prepare(
      'SELECT * FROM runs WHERE job_id = ? AND status = ? ORDER BY started_at DESC LIMIT 1',
    )
    .get(jobId, status) as RunRow | undefined;
  return row ? rowToRun(row) : null;
}
```

Re-run the test — expected PASS.

- [ ] **Step 1.7.3: Write a failing regression test in sync-engine-service.spec.ts**

```ts
describe('resumeJob regression — CODE-H1', () => {
  it('resumes the paused run even when a skipped run was created afterwards', async () => {
    // 1. Create a job that pauses halfway through (use a mocked adapter with 2 files, pause after file 1)
    const job = createTestJob();
    repos.jobs.create(job);

    // 2. Start the job, pause it
    const runId = service.runJob(job.id);
    await service.pauseJob(job.id);
    const pausedRun = repos.runs.findById(runId);
    expect(pausedRun?.status).toBe(RunStatus.Paused);
    expect(pausedRun?.remainingPlan).toBeTruthy();

    // 3. Simulate #55: a cron trigger creates a skipped run after the pause
    repos.runs.createSkipped(job.id);
    const allRuns = repos.runs.findByJobId(job.id, { limit: 10 });
    expect(allRuns[0]?.status).toBe(RunStatus.Skipped); // newest first

    // 4. Resume should still work
    await expect(service.resumeJob(job.id)).resolves.not.toThrow();
    const resumedRun = repos.runs.findById(runId);
    expect(resumedRun?.status).toBe(RunStatus.Running);
  });
});
```

Run: `npm run test:service -- --run sync-engine-service.spec.ts`

Expected: FAIL with `No paused run found for job "..."`.

- [ ] **Step 1.7.4: Fix `resumeJob` to use the new query**

Edit `packages/service/src/services/sync-engine-service.ts:202-205`:

```ts
// before
const runs = this.repos.runs.findByJobId(jobId, { limit: 1 });
const pausedRun = runs.find((r) => r.status === RunStatus.Paused);
if (!pausedRun || !pausedRun.remainingPlan) {
  throw new Error(`No paused run found for job "${jobId}"`);
}

// after
const pausedRun = this.repos.runs.findLatestByJobIdAndStatus(jobId, RunStatus.Paused);
if (!pausedRun?.remainingPlan) {
  throw new Error(`No paused run found for job "${jobId}"`);
}
```

Re-run the test — expected PASS.

- [ ] **Step 1.7.5: Also fix the cumulative-counts bug in the `job:finished` payload (CODE-H4)**

Edit `sync-engine-service.ts:880-885` — the resume path emits `result` with counts from only the resumed portion:

```ts
// Build a cumulative payload so the WS contract is honoured
const cumulative: SyncResult = {
  ...result,
  filesCopied: prevCopied + result.filesCopied,
  filesDeleted: prevDeleted + result.filesDeleted,
  filesSkipped: prevSkipped + result.filesSkipped,
  bytesTotal: prevBytes + result.bytesTotal,
  errors: [...(prevErrors ?? []), ...result.errors],
};
this.emit('job:finished', {
  jobId: job.id,
  runId: run.id,
  status: finalStatus,
  result: cumulative,
});
```

Requires having `prevCopied`/`prevDeleted`/etc. captured from the loaded paused run above in the same function — they should already be defined at lines 826-830 where the DB update happens; reuse those variables.

Add a test assertion:

```ts
it('emits job:finished with cumulative counts after resume', async () => {
  const events: any[] = [];
  service.on('job:finished', (e) => events.push(e));

  // Run first half (2 files), pause
  await setupJobWithNFiles(4);
  const runId = service.runJob(job.id);
  await pauseAfterNFiles(2);

  // Resume — executes the remaining 2 files
  await service.resumeJob(job.id);

  expect(events).toHaveLength(1);
  expect(events[0].result.filesCopied).toBe(4); // cumulative, not just the 2 resumed
});
```

- [ ] **Step 1.7.6: Run all sync-engine tests**

Run `npm run test:core -- --run run-repository.spec.ts` then `npm run test:service -- --run sync-engine-service.spec.ts` then `npm test`. Expected: all green.

- [ ] **Step 1.7.7: Commit**

```bash
git add packages/core/src/db/run-repository.ts \
        packages/core/src/db/run-repository.spec.ts \
        packages/service/src/services/sync-engine-service.ts \
        packages/service/src/services/sync-engine-service.spec.ts

git commit -m "fix(core,service): resumeJob lookup and cumulative WS counts (CODE-H1, CODE-H4)"
```

---

### Task 1.8 — Drop `file://` from CORS allowlist

**Background:** `packages/service/src/server.ts:103` whitelists `file://` in the CORS origin list. This allows any HTML file opened locally (e.g., phishing email attachment) to CSRF the API. Combined with Task 1.1 this becomes lower severity (attacker needs to know the token) but is still unnecessary — the Electron renderer loads from `file://` internally, but that request never goes through CORS (same-origin, handled by Chromium). Removing `file://` is safe.

**Files:**

- Modify: `packages/service/src/server.ts:102-104`
- Test: add assertion that CORS preflight from `Origin: file://` is rejected

- [ ] **Step 1.8.1: Write a failing test**

Add to a CORS-focused spec (`packages/service/src/server.spec.ts`):

```ts
it('rejects CORS preflight from file:// origin', async () => {
  const server = await createServer({ dbPath: ':memory:', enableAuth: false, logger: false });
  const response = await server.inject({
    method: 'OPTIONS',
    url: '/api/jobs',
    headers: {
      origin: 'file://',
      'access-control-request-method': 'POST',
    },
  });
  // CORS rejects → no Access-Control-Allow-Origin header, or an error status
  expect(response.headers['access-control-allow-origin']).toBeUndefined();
  await server.close();
});
```

Run — expected FAIL (currently returns `access-control-allow-origin: file://`).

- [ ] **Step 1.8.2: Remove `file://` from the origin list**

Edit `packages/service/src/server.ts:102-104`:

```ts
// before
await app.register(cors, {
  origin: ['http://localhost:7432', 'http://127.0.0.1:7432', 'file://'],
});

// after
await app.register(cors, {
  origin: ['http://localhost:7432', 'http://127.0.0.1:7432'],
});
```

Re-run the test — expected PASS.

- [ ] **Step 1.8.3: Verify the Electron renderer still works**

Run `npm run dev`, click around the app, trigger a few API calls. The Electron renderer loads the React bundle via `file://` but its API calls go to `http://localhost:7432`; those should still be treated as cross-origin (different protocol) and pass CORS because `http://localhost:7432` is in the allowlist. If the API calls fail with CORS errors, the renderer is accidentally sending `Origin: file://` — check the fetch config.

Package and install the built app and repeat the smoke test: `cd packages/app && npm run dist && cd ../..`

- [ ] **Step 1.8.4: Commit**

```bash
git add packages/service/src/server.ts packages/service/src/server.spec.ts
git commit -m "security(service): drop file:// from CORS origin allowlist (SEC-H6)"
```

---

**Phase 1 done. Checkpoint:**

- Run full test suite: `npm test` → all pass
- `npm audit --audit-level=high` → 0 findings
- Package a release build: `cd packages/app && npm run dist` → installer should be ~140 MB
- Smoke test install + launch + run a job + pause/resume

If all checkpoints pass, tag:

```bash
git tag -a v0.1.9-phase1 -m "Phase 1 emergency audit fixes complete"
```

---

## Phase 2 — Hardening

Total estimate: ~2-3 days. These tasks are independent of each other (with one exception: Task 2.3 code signing is called from Task 1.6's commit message). Work through them in order but feel free to parallelise across multiple sessions.

### Task 2.1 — Introduce a `FilePathPolicy` to prevent path traversal

**Background:** `LocationSchema` accepts any non-empty string. `LocalFsAdapter` hands it straight to `fs/promises`. The workflow executor does `fs.unlink(p)` on arbitrary config paths. See SEC-C2 in `security-audit.md`. This is the single biggest attack surface after Task 1.1.

**Design:** a single module `packages/core/src/models/file-path-policy.ts` that exports:

- `resolveSafePath(input: string, options?: { allowedRoots?: string[] }): string` — canonicalises, rejects UNC/device/traversal paths, verifies containment within the allowlist, returns the resolved absolute path.
- `getDefaultAllowedRoots(): string[]` — reads from Settings DB; defaults to `%USERPROFILE%\Documents`, `%USERPROFILE%\Pictures`, `%USERPROFILE%\Music`, `%USERPROFILE%\Videos`, plus any mounted removable drives.
- `updateAllowedRoots(newRoots: string[], repos: Repositories): void` — persists via SettingsRepository key `file_path_allowed_roots` (JSON array).

**Files:**

- Create: `packages/core/src/models/file-path-policy.ts`
- Create: `packages/core/src/models/file-path-policy.spec.ts`
- Modify: `packages/core/src/models/schemas.ts:24-27` (Zod `.refine()` on `LocalLocationSchema.path`)
- Modify: `packages/core/src/adapters/local-fs-adapter.ts` (defense-in-depth)
- Modify: `packages/core/src/workflow/workflow-executor.ts:352-385` (apply policy to delete step)
- Create: `packages/service/src/routes/path-policy-routes.ts` (GET/PUT `/api/settings/allowed-roots`)
- Modify: `packages/app/src/renderer/pages/SettingsPage.tsx` (UI for managing allowlist)

- [ ] **Step 2.1.1: Write the spec for `resolveSafePath`**

Create `packages/core/src/models/file-path-policy.spec.ts`:

```ts
import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { resolveSafePath, PathTraversalError, PathNotAllowedError } from './file-path-policy.js';

const ALLOWED = ['C:\\Users\\test\\Documents'];

describe('resolveSafePath', () => {
  it('accepts a path inside an allowed root', () => {
    expect(resolveSafePath('C:\\Users\\test\\Documents\\file.txt', { allowedRoots: ALLOWED })).toBe(
      'C:\\Users\\test\\Documents\\file.txt',
    );
  });

  it('accepts a subdirectory inside an allowed root', () => {
    expect(
      resolveSafePath('C:\\Users\\test\\Documents\\sub\\dir\\file.txt', { allowedRoots: ALLOWED }),
    ).toBe('C:\\Users\\test\\Documents\\sub\\dir\\file.txt');
  });

  it('rejects a sibling directory outside the allowed root', () => {
    expect(() =>
      resolveSafePath('C:\\Users\\test\\Desktop\\file.txt', { allowedRoots: ALLOWED }),
    ).toThrow(PathNotAllowedError);
  });

  it('rejects a traversal sequence (..)', () => {
    expect(() =>
      resolveSafePath('C:\\Users\\test\\Documents\\..\\Desktop\\file.txt', {
        allowedRoots: ALLOWED,
      }),
    ).toThrow(PathNotAllowedError);
  });

  it('rejects UNC paths', () => {
    expect(() => resolveSafePath('\\\\server\\share\\file.txt', { allowedRoots: ALLOWED })).toThrow(
      PathTraversalError,
    );
  });

  it('rejects device paths', () => {
    expect(() => resolveSafePath('\\\\?\\C:\\evil', { allowedRoots: ALLOWED })).toThrow(
      PathTraversalError,
    );
    expect(() => resolveSafePath('\\\\.\\PHYSICALDRIVE0', { allowedRoots: ALLOWED })).toThrow(
      PathTraversalError,
    );
  });

  it('rejects empty input', () => {
    expect(() => resolveSafePath('', { allowedRoots: ALLOWED })).toThrow();
  });

  it('rejects null bytes', () => {
    expect(() =>
      resolveSafePath('C:\\Users\\test\\Documents\\a\0b.txt', { allowedRoots: ALLOWED }),
    ).toThrow();
  });

  it('rejects the app data dir explicitly', () => {
    const APP_DATA = path.join(process.env['APPDATA'] ?? '', '@syncvault', 'app');
    expect(() =>
      resolveSafePath(path.join(APP_DATA, 'syncvault.db'), { allowedRoots: [APP_DATA] }),
    ).toThrow(PathNotAllowedError); // always denied regardless of allowlist
  });
});
```

Run: `npm run test:core -- --run file-path-policy.spec.ts`

Expected: FAIL — module does not exist.

- [ ] **Step 2.1.2: Implement `file-path-policy.ts`**

Create `packages/core/src/models/file-path-policy.ts`:

```ts
import path from 'node:path';
import { SyncVaultError } from './errors.js';

export class PathTraversalError extends SyncVaultError {
  constructor(message: string) {
    super(message, 'PATH_TRAVERSAL');
  }
}

export class PathNotAllowedError extends SyncVaultError {
  constructor(message: string) {
    super(message, 'PATH_NOT_ALLOWED');
  }
}

export interface PathPolicyOptions {
  allowedRoots?: string[];
}

// OS-critical paths that are always denied, even if user adds them to allowlist.
function getAlwaysDeniedPaths(): string[] {
  const denied = ['C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData'];
  if (process.env['APPDATA']) {
    denied.push(path.join(process.env['APPDATA'], '@syncvault'));
  }
  if (process.env['USERPROFILE']) {
    denied.push(path.join(process.env['USERPROFILE'], '.ssh'));
    denied.push(path.join(process.env['USERPROFILE'], 'AppData', 'Roaming', 'Microsoft', 'Crypto'));
  }
  return denied.map((p) => path.normalize(p).toLowerCase());
}

function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function resolveSafePath(input: string, options: PathPolicyOptions = {}): string {
  if (!input || typeof input !== 'string') {
    throw new PathTraversalError('Path must be a non-empty string');
  }
  if (input.includes('\0')) {
    throw new PathTraversalError('Path contains null byte');
  }

  // Reject UNC and device paths on Windows
  if (input.startsWith('\\\\') || input.startsWith('//')) {
    throw new PathTraversalError(`UNC/device paths are not allowed: ${input}`);
  }

  // Canonicalise
  const resolved = path.resolve(input);
  const resolvedLower = resolved.toLowerCase();

  // Always-denied check
  for (const denied of getAlwaysDeniedPaths()) {
    if (resolvedLower === denied || isWithin(resolvedLower, denied)) {
      throw new PathNotAllowedError(`Path is in a protected system location: ${resolved}`);
    }
  }

  // Allowlist check (if provided)
  const allowedRoots = options.allowedRoots ?? [];
  if (allowedRoots.length > 0) {
    const allowed = allowedRoots.some((root) => {
      const rootResolved = path.resolve(root);
      return resolved === rootResolved || isWithin(resolved, rootResolved);
    });
    if (!allowed) {
      throw new PathNotAllowedError(`Path is not within any allowed root: ${resolved}`);
    }
  }

  return resolved;
}

export function getDefaultAllowedRoots(): string[] {
  const roots: string[] = [];
  const home = process.env['USERPROFILE'];
  if (home) {
    roots.push(
      path.join(home, 'Documents'),
      path.join(home, 'Pictures'),
      path.join(home, 'Music'),
      path.join(home, 'Videos'),
      path.join(home, 'Desktop'),
    );
  }
  return roots;
}
```

Export from `packages/core/src/models/index.ts` barrel.

Run the tests — expected PASS.

- [ ] **Step 2.1.3: Wire the policy into `LocalLocationSchema`**

Edit `packages/core/src/models/schemas.ts:24-27`:

```ts
import { resolveSafePath } from './file-path-policy.js';

export const LocalLocationSchema = z.object({
  type: z.literal('local'),
  path: z
    .string()
    .min(1)
    .refine(
      (p) => {
        try {
          resolveSafePath(p);
          return true;
        } catch {
          return false;
        }
      },
      { message: 'Path failed safety policy (traversal, UNC, or protected system path)' },
    ),
});
```

Note: the schema refine does NOT check the allowlist (that's runtime-configurable). Only the structural traversal checks. The allowlist is enforced again at call-time in the adapter.

- [ ] **Step 2.1.4: Add defense-in-depth in `LocalFsAdapter`**

Edit `packages/core/src/adapters/local-fs-adapter.ts`. At the top of each method that takes a path (read, write, delete, mkdir, stat, list), call:

```ts
import { resolveSafePath, getDefaultAllowedRoots } from '../models/file-path-policy.js';

private checkPath(p: string): string {
  const roots = this.allowedRoots ?? getDefaultAllowedRoots();
  return resolveSafePath(p, { allowedRoots: roots });
}

async read(p: string): Promise<Buffer> {
  const safe = this.checkPath(p);
  return fs.readFile(safe);
}
// ... same for write, delete, mkdir, etc.
```

The constructor gains an optional `allowedRoots` param:

```ts
constructor(private readonly allowedRoots?: string[]) {}
```

Call sites in `sync-engine-service.ts` create the adapter with allowedRoots from settings:

```ts
const allowedRoots =
  JSON.parse(repos.settings.get('file_path_allowed_roots') ?? 'null') ?? getDefaultAllowedRoots();
const adapter = new LocalFsAdapter(allowedRoots);
```

- [ ] **Step 2.1.5: Apply the policy in the workflow executor**

Edit `packages/core/src/workflow/workflow-executor.ts` around lines 352-385. For every step that uses `config.path` or similar, validate via `resolveSafePath()` before passing to `fs`.

Example for the delete step (line ~375):

```ts
case 'delete':
  for (const p of inputPaths) {
    const safe = resolveSafePath(p, { allowedRoots: this.allowedRoots });
    await fs.unlink(safe);
  }
  break;
```

Same for `copy`, `move`, `source`, `pack`. Add the `allowedRoots` field to the `WorkflowExecutor` constructor and thread it through.

- [ ] **Step 2.1.6: Add settings routes for managing the allowlist**

Create `packages/service/src/routes/path-policy-routes.ts`:

```ts
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { z } from 'zod';
import { getDefaultAllowedRoots } from '@syncvault/core';

const UpdateAllowedRootsSchema = z.object({
  roots: z.array(z.string().min(1)).max(32),
});

async function pathPolicyRoutes(app: FastifyInstance): Promise<void> {
  app.get('/settings/allowed-roots', async () => {
    const stored = app.repos.settings.get('file_path_allowed_roots');
    const roots = stored ? (JSON.parse(stored) as string[]) : getDefaultAllowedRoots();
    return { data: roots };
  });

  app.put('/settings/allowed-roots', async (req, reply) => {
    const { roots } = UpdateAllowedRootsSchema.parse(req.body);
    app.repos.settings.set('file_path_allowed_roots', JSON.stringify(roots));
    return reply.status(204).send();
  });
}

export default fp(pathPolicyRoutes);
```

Register in `server.ts`:

```ts
await app.register(pathPolicyRoutes, { prefix: '/api' });
```

- [ ] **Step 2.1.7: Add UI for managing the allowlist in SettingsPage**

Add a new section "Erlaubte Pfade / Allowed Paths" in `SettingsPage.tsx`. Users can add/remove root directories via a directory picker and see a list. Save button calls `PUT /api/settings/allowed-roots`.

This is a substantial UI change — consider breaking it into its own commit after the core policy is in place. Tests for the new section follow the existing settings test patterns.

- [ ] **Step 2.1.8: Run the full test suite**

Run: `npm test`

Many existing tests may fail because they use absolute paths like `C:\temp\test-dir` that are not in the default allowlist. Fix each test by constructing the adapter with an explicit `allowedRoots` that includes the test directory:

```ts
// in tests
const testRoot = path.join(os.tmpdir(), 'syncvault-test');
const adapter = new LocalFsAdapter([testRoot]);
```

- [ ] **Step 2.1.9: Commit**

```bash
git add packages/core/src/models/file-path-policy.ts \
        packages/core/src/models/file-path-policy.spec.ts \
        packages/core/src/models/schemas.ts \
        packages/core/src/adapters/local-fs-adapter.ts \
        packages/core/src/workflow/workflow-executor.ts \
        packages/service/src/routes/path-policy-routes.ts \
        packages/service/src/server.ts \
        packages/app/src/renderer/pages/SettingsPage.tsx \
        packages/app/src/renderer/i18n/locales/de/translation.json \
        packages/app/src/renderer/i18n/locales/en/translation.json

git commit -m "security(core): introduce FilePathPolicy for path traversal prevention (SEC-C2)"
```

---

### Task 2.2 — Replace workflow `config: z.record(...)` with per-step discriminated schemas

**Background:** `WorkflowStepSchema.config` is `z.record(z.string(), z.unknown())` — no validation. Combined with Task 2.1 this is less dangerous, but `delete-condition.ts:31` also does `new RegExp(options.nameRegex)` with zero length limit → ReDoS. See SEC-C6.

**Files:**

- Create: `packages/core/src/models/workflow-schemas.ts` (per-step schemas)
- Modify: `packages/core/src/models/workflow.ts` (use discriminated union)
- Modify: `packages/core/src/workflow/operations/delete-condition.ts` (safe regex)
- Modify: `packages/service/src/routes/workflow-routes.ts:15-33` (use new schemas)
- Tests everywhere

- [ ] **Step 2.2.1: Write a failing schema spec**

Create `packages/core/src/models/workflow-schemas.spec.ts`:

```ts
describe('WorkflowStepSchema', () => {
  it('rejects a nameRegex longer than 100 characters (ReDoS prevention)', () => {
    const step = {
      id: 's1',
      type: 'delete-condition',
      config: { nameRegex: 'a'.repeat(101) },
      retryCount: 0,
      retryDelayMs: 0,
    };
    expect(() => WorkflowStepSchema.parse(step)).toThrow();
  });

  it('rejects a waitMinutes greater than 1440 (24 h)', () => {
    const step = {
      id: 's1',
      type: 'wait',
      config: { waitMinutes: 99999 },
      retryCount: 0,
      retryDelayMs: 0,
    };
    expect(() => WorkflowStepSchema.parse(step)).toThrow();
  });

  it('accepts a valid delete-condition step', () => {
    const step = {
      id: 's1',
      type: 'delete-condition',
      config: { nameRegex: '^tmp_.*\\.log$' },
      retryCount: 0,
      retryDelayMs: 0,
    };
    expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
  });
});
```

- [ ] **Step 2.2.2: Implement per-step Zod schemas**

Create `packages/core/src/models/workflow-schemas.ts`:

```ts
import { z } from 'zod';
import { resolveSafePath } from './file-path-policy.js';

const pathValidator = z
  .string()
  .min(1)
  .refine(
    (p) => {
      try {
        resolveSafePath(p);
        return true;
      } catch {
        return false;
      }
    },
    { message: 'Path failed safety policy' },
  );

const SourceConfigSchema = z.object({ path: pathValidator });
const CopyConfigSchema = z.object({ destDir: pathValidator });
const MoveConfigSchema = z.object({ destDir: pathValidator });
const DeleteConfigSchema = z.object({});
const DeleteConditionConfigSchema = z.object({
  nameRegex: z.string().max(100), // ReDoS prevention
  minSizeBytes: z.number().int().min(0).optional(),
  maxSizeBytes: z.number().int().min(0).optional(),
  olderThanDays: z.number().int().min(0).optional(),
});
const PackConfigSchema = z.object({
  destDir: pathValidator,
  archiveName: z.string().min(1).max(255),
  compression: z.enum(['none', 'gzip', 'brotli']).optional(),
});
const WaitConfigSchema = z.object({
  waitMinutes: z.number().int().min(0).max(1440), // max 24 h
});
const NotifyConfigSchema = z.object({
  message: z.string().min(1).max(1024),
  severity: z.enum(['info', 'warning', 'error']).optional(),
});

const stepBase = {
  id: z.string(),
  retryCount: z.number().int().min(0).max(10),
  retryDelayMs: z.number().int().min(0),
};

export const WorkflowStepSchema = z.discriminatedUnion('type', [
  z.object({ ...stepBase, type: z.literal('source'), config: SourceConfigSchema }),
  z.object({ ...stepBase, type: z.literal('copy'), config: CopyConfigSchema }),
  z.object({ ...stepBase, type: z.literal('move'), config: MoveConfigSchema }),
  z.object({ ...stepBase, type: z.literal('delete'), config: DeleteConfigSchema }),
  z.object({
    ...stepBase,
    type: z.literal('delete-condition'),
    config: DeleteConditionConfigSchema,
  }),
  z.object({ ...stepBase, type: z.literal('pack'), config: PackConfigSchema }),
  z.object({ ...stepBase, type: z.literal('wait'), config: WaitConfigSchema }),
  z.object({ ...stepBase, type: z.literal('notify'), config: NotifyConfigSchema }),
]);

export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;
```

- [ ] **Step 2.2.3: Use `safe-regex2` for the nameRegex compile step**

Install: `npm install -w @syncvault/core safe-regex2`

Edit `packages/core/src/workflow/operations/delete-condition.ts:31`:

```ts
import safeRegex from 'safe-regex2';

// ...
if (!safeRegex(options.nameRegex)) {
  throw new SyncVaultError('Unsafe regex pattern (possible ReDoS)', 'UNSAFE_REGEX');
}
const regex = new RegExp(options.nameRegex);
```

- [ ] **Step 2.2.4: Update workflow-routes.ts to use the new schema**

Edit `packages/service/src/routes/workflow-routes.ts:15-33`:

```ts
import { WorkflowStepSchema } from '@syncvault/core';

const CreateWorkflowSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  steps: z.array(WorkflowStepSchema),
  edges: z.array(EdgeSchema),
  triggers: z.array(TriggerSchema),
  enabled: z.boolean().optional(),
});
```

- [ ] **Step 2.2.5: Run tests, fix broken workflow tests**

Run: `npm test`

Expected: several workflow tests fail because they used the permissive schema. Fix by providing valid configs.

- [ ] **Step 2.2.6: Commit**

```bash
git add packages/core/src/models/workflow-schemas.ts \
        packages/core/src/models/workflow-schemas.spec.ts \
        packages/core/src/models/workflow.ts \
        packages/core/src/workflow/operations/delete-condition.ts \
        packages/service/src/routes/workflow-routes.ts \
        package.json package-lock.json

git commit -m "security(core,service): discriminated workflow step schemas + safe-regex (SEC-C6)"
```

---

### Task 2.3 — Code signing setup

**Background:** See SEC-C7 — Phase 1 Task 1.6 disabled `autoDownload` as a stop-gap. This task re-enables it with proper signing.

**Scope:** This task cannot be completed without a code-signing certificate. For production use, acquire an EV Code Signing certificate from DigiCert/Sectigo/GlobalSign. For development/test use, the existing `packages/app/scripts/create-test-cert.ps1` produces a self-signed PFX.

**Files:**

- Verify: `packages/app/scripts/sign.ts` wiring (the repo already has a placeholder)
- Modify: `packages/app/electron-builder.yml:146-151` (uncomment the signing block)
- Modify: `packages/app/src/main/auto-updater.ts` (re-enable autoDownload)

- [ ] **Step 2.3.1: Acquire (or generate test) certificate**

For dev/test: `pwsh packages/app/scripts/create-test-cert.ps1`. For production: buy an EV Code Signing certificate and document the procedure in `planung/release-process.md`.

- [ ] **Step 2.3.2: Configure signing in `electron-builder.yml`**

The simplest approach is to use electron-builder's **built-in** signing — no custom `sign.ts` needed. Set environment variables `WIN_CSC_LINK` (path to .pfx) and `WIN_CSC_KEY_PASSWORD`, then uncomment the block at lines 146-151:

```yaml
win:
  signingHashAlgorithms:
    - sha256
  publisherName: 'SyncVault' # must match certificate CN
  verifyUpdateCodeSignature: true
  target:
    - target: nsis
      arch: [x64]
    - target: portable
      arch: [x64]
```

electron-builder picks up `WIN_CSC_LINK` / `WIN_CSC_KEY_PASSWORD` automatically and uses the OS signtool.

If you need a custom signing tool (e.g., Azure Key Vault, hardware token), implement `packages/app/scripts/sign.ts` following the electron-builder docs at https://www.electron.build/code-signing.html#using-a-custom-sign-tool (the signature is `(configuration: CustomWindowsSignTaskConfiguration) => Promise<void>`). Then set `sign: ./scripts/sign.ts` in the yml.

- [ ] **Step 2.3.3: Test a signed build with the self-signed cert**

In PowerShell:

```
$env:WIN_CSC_LINK = "path\to\test-cert.pfx"
$env:WIN_CSC_KEY_PASSWORD = "SyncVaultTest2026"
cd packages/app
npm run dist
cd ../..
```

Verify: right-click `SyncVault Setup 0.1.9.exe` in Explorer → Properties → Digital Signatures tab should list a signature.

- [ ] **Step 2.3.4: Re-enable `autoDownload = true`**

Revert the `auto-updater.ts` change from Task 1.6:

```ts
autoUpdater.autoDownload = true; // re-enabled after code signing (Task 2.3)
```

Keep the Download button in the UI as a defense-in-depth opt-out.

- [ ] **Step 2.3.5: Commit**

```bash
git commit -m "security(app): enable code signing + re-enable autoDownload (SEC-C7)"
```

---

### Task 2.4 — SFTP host key verification (TOFU)

**Background:** `sftp-adapter.ts:34-58` accepts any host key. An attacker on the network path can MITM the connection, stealing credentials and tampering backups. See SEC-H1.

**Files:**

- Create: `packages/core/src/db/known-hosts-repository.ts`
- Modify: `packages/core/src/db/database.ts` (add V6 migration for `known_hosts` table)
- Modify: `packages/core/src/adapters/sftp-adapter.ts` (add `hostVerifier` callback)
- Create: `packages/service/src/routes/known-hosts-routes.ts` (approve / list / delete)
- Modify: the renderer to show a TOFU prompt dialog

- [ ] **Step 2.4.1: Write a DB migration spec**

```ts
it('V6 migration creates known_hosts table', () => {
  const db = createDatabase(':memory:');
  const stmt = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='known_hosts'",
  );
  expect(stmt.get()).toBeDefined();
});
```

- [ ] **Step 2.4.2: Add the V6 migration**

In `packages/core/src/db/database.ts`, add after V5:

```ts
if (currentVersion < 6) {
  db.exec(`
    CREATE TABLE known_hosts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      host TEXT NOT NULL,
      port INTEGER NOT NULL,
      fingerprint TEXT NOT NULL,
      key_type TEXT NOT NULL,
      approved_at INTEGER NOT NULL,
      UNIQUE(host, port)
    );
    INSERT INTO schema_version (version) VALUES (6);
  `);
}
```

- [ ] **Step 2.4.3: Implement the repository**

Create `packages/core/src/db/known-hosts-repository.ts` with `find(host, port)`, `approve(host, port, fingerprint, keyType)`, `remove(host, port)`, `findAll()` methods following the existing repository patterns. Add a spec file with CRUD coverage.

- [ ] **Step 2.4.4: Wire the hostVerifier into the SFTP adapter**

```ts
// sftp-adapter.ts
import { createHash } from 'node:crypto';

const hostVerifier = (keyHash: Buffer, callback: (ok: boolean) => void) => {
  const fingerprint = createHash('sha256').update(keyHash).digest('hex');
  const known = this.knownHosts?.find(this.config.host, this.config.port);
  if (!known) {
    // Emit event for UI approval
    this.emit('host-key-unknown', { host: this.config.host, fingerprint });
    callback(false); // reject until approved
    return;
  }
  if (known.fingerprint !== fingerprint) {
    this.emit('host-key-changed', {
      host: this.config.host,
      expected: known.fingerprint,
      actual: fingerprint,
    });
    callback(false);
    return;
  }
  callback(true);
};

this.client.connect({
  // ... existing config
  hostVerifier,
});
```

- [ ] **Step 2.4.5: Renderer TOFU dialog**

When an SFTP connection fails with `host-key-unknown`, the UI shows a dialog:

- Host + port
- SHA256 fingerprint
- "Do you trust this host?" [Yes, always] [No]

On Yes → call `POST /api/known-hosts` with the fingerprint, then retry the connection.

- [ ] **Step 2.4.6: Tests + commit**

```bash
git commit -m "security(core): SFTP host key verification with TOFU (SEC-H1)"
```

---

### Task 2.5 — `shell.openExternal` URL scheme allowlist

**Background:** SEC-H2. Simple fix, big safety improvement against any future renderer compromise.

**Files:**

- Modify: `packages/app/src/main/ipc-handlers.ts:75-77`
- Test: add a spec that verifies `file://` and other schemes are rejected

- [ ] **Step 2.5.1: Write a failing test**

Create/add to `packages/app/src/main/ipc-handlers.spec.ts`:

```ts
describe('shell:openExternal', () => {
  it('allows https URLs', async () => {
    const spy = vi.spyOn(shell, 'openExternal').mockResolvedValue();
    await handler('shell:openExternal', 'https://github.com/phash/SyncVault');
    expect(spy).toHaveBeenCalled();
  });

  it('rejects file:// URLs', async () => {
    const spy = vi.spyOn(shell, 'openExternal').mockResolvedValue();
    await handler('shell:openExternal', 'file:///C:/Users/victim/evil.exe');
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects javascript: URLs', async () => {
    const spy = vi.spyOn(shell, 'openExternal').mockResolvedValue();
    await handler('shell:openExternal', 'javascript:alert(1)');
    expect(spy).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2.5.2: Implement the allowlist**

Edit `packages/app/src/main/ipc-handlers.ts:75`:

```ts
const ALLOWED_EXTERNAL_SCHEMES = new Set(['https:', 'http:', 'mailto:']);

ipcMain.handle('shell:openExternal', async (_event, url: string) => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (!ALLOWED_EXTERNAL_SCHEMES.has(parsed.protocol)) {
    console.warn(`Blocked shell.openExternal with unsafe scheme: ${parsed.protocol}`);
    return;
  }
  await shell.openExternal(parsed.toString());
});
```

- [ ] **Step 2.5.3: Commit**

```bash
git commit -m "security(app): allowlist URL schemes in shell.openExternal (SEC-H2)"
```

---

### Task 2.6 — Use `keytar` for AI API key storage

**Background:** SEC-H3. Current "encryption" derives the key from `COMPUTERNAME` — trivially reversible. Use `keytar` for OS-managed secret storage (DPAPI on Windows).

**Files:**

- Install: `keytar`
- Modify: `packages/service/src/routes/ai-routes.ts:142-171` (replace scrypt-based crypto)
- Add a migration: read old scrypt-encrypted keys on first start, move to keytar, delete from DB

- [ ] **Step 2.6.1: Install keytar**

Run: `npm install -w @syncvault/service keytar`

- [ ] **Step 2.6.2: Replace the crypto module with keytar calls**

Edit `ai-routes.ts:142-171`:

```ts
import keytar from 'keytar';

const KEYTAR_SERVICE = 'SyncVault';
const KEYTAR_ACCOUNT_PREFIX = 'ai-key-';

async function storeApiKey(provider: string, key: string): Promise<void> {
  await keytar.setPassword(KEYTAR_SERVICE, KEYTAR_ACCOUNT_PREFIX + provider, key);
}

async function loadApiKey(provider: string): Promise<string | null> {
  return keytar.getPassword(KEYTAR_SERVICE, KEYTAR_ACCOUNT_PREFIX + provider);
}

async function deleteApiKey(provider: string): Promise<void> {
  await keytar.deletePassword(KEYTAR_SERVICE, KEYTAR_ACCOUNT_PREFIX + provider);
}
```

Replace all call sites of `encryptApiKey` / `decryptApiKey` with `storeApiKey` / `loadApiKey`. Remove the `scryptSync`, `_ENC_SALT`, `_ENC_PASSWORD`, `_ENC_KEY` module-level variables (this also resolves PERF F6).

- [ ] **Step 2.6.3: Write a one-shot migration for existing installs**

On first start after upgrade, check if `ai_anthropic_key` / `ai_openai_key` / etc. exist in the DB. If so, decrypt with the old scheme, store in keytar, delete from DB. Keep a `oldDecryptApiKey` helper temporarily so the migration can still read old rows.

```ts
async function migrateAiKeysToKeytar(repos: Repositories): Promise<void> {
  const providers = ['anthropic', 'openai', 'gemini', 'custom'];
  for (const p of providers) {
    const stored = repos.settings.get(`ai_${p}_key`);
    if (!stored || stored === '***') continue;
    try {
      const decrypted = oldDecryptApiKey(stored);
      await keytar.setPassword(KEYTAR_SERVICE, KEYTAR_ACCOUNT_PREFIX + p, decrypted);
      repos.settings.set(`ai_${p}_key`, '***');
    } catch {
      // leave as-is; user will have to re-enter
    }
  }
}
```

Call once from `server.ts` init. Remove `oldDecryptApiKey` in the next release.

- [ ] **Step 2.6.4: Rebuild native keytar for Electron**

keytar has a native binding. Add to the native rebuild list in `packages/app/scripts/copy-workspace-deps.mjs` OR use `electron-builder`'s `nodeGypRebuild: true` for keytar. Test in a packaged build that AI chat still works after entering a key.

- [ ] **Step 2.6.5: Commit**

```bash
git commit -m "security(service): store AI API keys in OS keyring via keytar (SEC-H3)"
```

---

### Task 2.7 — Fastify rate limiting

**Background:** SEC-H7. `@fastify/rate-limit` plugin.

**Files:**

- Install: `@fastify/rate-limit`
- Modify: `packages/service/src/server.ts`

- [ ] **Step 2.7.1: Install**

Run: `npm install -w @syncvault/service @fastify/rate-limit`

- [ ] **Step 2.7.2: Register with tiered limits**

In `server.ts`:

```ts
import rateLimit from '@fastify/rate-limit';

await app.register(rateLimit, {
  global: true,
  max: 100,
  timeWindow: '1 minute',
  keyGenerator: (req) => req.ip,
});
```

Stricter per-route limits in `ai-routes.ts`, `settings-routes.ts`:

```ts
app.post('/ai/provider/test', {
  config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  handler: async (req, reply) => {
    /* ... */
  },
});
```

- [ ] **Step 2.7.3: Clamp pagination**

In every route that takes `limit` / `offset`:

```ts
const limit = Math.min(Number(req.query['limit']) || 50, 200);
```

- [ ] **Step 2.7.4: Tests + commit**

```bash
git commit -m "security(service): add rate limiting + pagination clamps (SEC-H7)"
```

---

### Task 2.8 — Fastify logger redaction

**Background:** SEC-H8. `start.ts` has `logger: true` which logs request bodies including SMTP/FTP/API credentials.

**Files:**

- Modify: `packages/service/src/start.ts`

- [ ] **Step 2.8.1: Add redaction config**

```ts
// start.ts
const server = await createServer({
  dbPath: DB_PATH,
  logger: {
    level: 'info',
    redact: {
      paths: [
        'req.body.password',
        'req.body.smtp_pass',
        'req.body.apiKey',
        'req.body.anthropicKey',
        'req.body.openaiKey',
        'req.body.geminiKey',
        'req.body.privateKey',
        'req.headers.authorization',
        'req.query.token',
      ],
      censor: '[REDACTED]',
    },
  },
});
```

- [ ] **Step 2.8.2: Commit**

```bash
git commit -m "security(service): redact credentials in Fastify request logs (SEC-H8)"
```

---

### Task 2.9 — Pause/Resume UI

**Background:** CODE-H3. The feature is implemented end-to-end but no button exists. Add the buttons.

**Files:**

- Modify: `packages/app/src/renderer/components/JobCard.tsx` (add Pause/Resume button)
- Modify: `packages/app/src/renderer/pages/DashboardPage.tsx` (add in "Running Jobs" section)
- Modify: i18n files

- [ ] **Step 2.9.1: Write a failing test**

```tsx
// JobCard.spec.tsx
it('shows a Pause button when the job is running', () => {
  const runningJob = { ...mockJob, lastRun: { status: RunStatus.Running } };
  render(<JobCard job={runningJob} onPause={vi.fn()} />);
  expect(screen.getByRole('button', { name: /pause/i })).toBeInTheDocument();
});

it('shows a Resume button when the latest run is paused', () => {
  const pausedJob = { ...mockJob, lastRun: { status: RunStatus.Paused } };
  render(<JobCard job={pausedJob} onResume={vi.fn()} />);
  expect(screen.getByRole('button', { name: /fortsetzen|resume/i })).toBeInTheDocument();
});
```

- [ ] **Step 2.9.2: Implement the buttons in JobCard**

```tsx
// JobCard.tsx
{
  isRunning && (
    <button onClick={() => onPause?.(job.id)} aria-label={t('job.pause')}>
      <PauseIcon />
    </button>
  );
}
{
  isPaused && (
    <button onClick={() => onResume?.(job.id)} aria-label={t('job.resume')}>
      <PlayIcon />
    </button>
  );
}
```

- [ ] **Step 2.9.3: Wire the handlers in DashboardPage / JobsPage**

```tsx
const handlePause = useCallback(
  async (id: string) => {
    await api.pauseJob(id);
    refetch();
  },
  [api, refetch],
);

// pass to <JobCard onPause={handlePause} onResume={handleResume} />
```

- [ ] **Step 2.9.4: Add i18n keys + commit**

```bash
git commit -m "feat(app): expose pause/resume buttons in JobCard (CODE-H3)"
```

---

### Task 2.10 — Lazy adapter factory

**Background:** PERF F3. `@aws-sdk/client-s3` + `ssh2` + `basic-ftp` are statically imported via the adapter barrel. 200-600 ms of cold-start CPU wasted for most users.

**Files:**

- Modify: `packages/core/src/adapters/index.ts` (type-only re-exports + dynamic factory)
- Modify: all call sites that instantiate adapters

- [ ] **Step 2.10.1: Refactor the barrel**

```ts
// packages/core/src/adapters/index.ts
export type { FileSystemAdapter, FileEntry, FileStat } from './file-system-adapter.js';
export { LocalFsAdapter } from './local-fs-adapter.js'; // keep eager — small and universally used

export async function createAdapter(
  type: 's3' | 'sftp' | 'ftp' | 'onedrive',
  config: unknown,
): Promise<FileSystemAdapter> {
  switch (type) {
    case 's3': {
      const { S3FileSystemAdapter } = await import('./s3-adapter.js');
      return new S3FileSystemAdapter(config as never);
    }
    case 'sftp': {
      const { SftpAdapter } = await import('./sftp-adapter.js');
      return new SftpAdapter(config as never);
    }
    case 'ftp': {
      const { FtpAdapter } = await import('./ftp-adapter.js');
      return new FtpAdapter(config as never);
    }
    case 'onedrive': {
      const { OneDriveFileSystemAdapter } = await import('./onedrive-adapter.js');
      return new OneDriveFileSystemAdapter(config as never);
    }
  }
}
```

- [ ] **Step 2.10.2: Update all call sites**

Grep for `new S3FileSystemAdapter`, `new SftpAdapter`, `new FtpAdapter`, `new OneDriveFileSystemAdapter` and replace with `await createAdapter('s3', config)` etc. Most call sites are in `sync-engine-service.ts` and the adapter factory in the sync engine.

- [ ] **Step 2.10.3: Update `packages/core/src/index.ts` barrel**

Remove the named exports of adapter classes (they're now lazy). Keep only `createAdapter` + `LocalFsAdapter` + types.

- [ ] **Step 2.10.4: Tests — verify no regression**

Run: `npm test`

- [ ] **Step 2.10.5: Measure startup impact**

Use the instrumentation from Task 1.4.6 again. Expect 200-600 ms faster cold start.

- [ ] **Step 2.10.6: Commit**

```bash
git commit -m "perf(core): lazy adapter factory eliminates eager AWS SDK / ssh2 / basic-ftp imports (PERF-F3)"
```

---

### Task 2.11 — Vite code splitting + React.lazy

**Background:** PERF F9. Renderer is a single 814 KB chunk. Pipeline editor + xyflow + AI chat are loaded for users who never click those pages.

**Files:**

- Modify: `packages/app/vite.config.ts` (manualChunks)
- Modify: `packages/app/src/renderer/App.tsx` (React.lazy for PipelineEditorPage, AiJobChatPanel)

- [ ] **Step 2.11.1: Add manualChunks to vite.config.ts**

```ts
// vite.config.ts
build: {
  outDir: 'dist/renderer',
  emptyOutDir: true,
  rollupOptions: {
    output: {
      manualChunks: {
        react: ['react', 'react-dom'],
        xyflow: ['@xyflow/react', '@dagrejs/dagre'],
        i18n: ['i18next', 'react-i18next'],
      },
    },
  },
},
```

- [ ] **Step 2.11.2: Convert heavy pages to React.lazy**

```tsx
// App.tsx
import { lazy, Suspense } from 'react';
const PipelineEditorPage = lazy(() => import('./pages/PipelineEditorPage.js'));
const AiJobChatPanel = lazy(() => import('./components/AiJobChat/AiJobChatPanel.js'));

// In the router switch:
<Suspense fallback={<PageSkeleton />}>
  {currentPage === 'pipeline' && <PipelineEditorPage />}
  {currentPage === 'ai-chat' && <AiJobChatPanel />}
</Suspense>;
```

Create a simple `PageSkeleton` component if one doesn't exist.

- [ ] **Step 2.11.3: Build and verify chunk output**

Run: `cd packages/app && npm run build && cd ../..`
Then: `ls -lh packages/app/dist/renderer/assets/`

Expected: multiple chunks — `index-*.js` (main), `xyflow-*.js`, `react-*.js`, `i18n-*.js`, `PipelineEditorPage-*.js`, `AiJobChatPanel-*.js`. Main chunk should be significantly smaller.

- [ ] **Step 2.11.4: Smoke test in dev and packaged builds**

Navigate to every page. Verify lazy chunks load on demand (check network tab).

- [ ] **Step 2.11.5: Commit**

```bash
git commit -m "perf(app): code-split renderer with React.lazy + Vite manualChunks (PERF-F9)"
```

---

### Task 2.12 — Tighten `Trigger` discriminated union

**Background:** CODE-M2. `(tr as { cron?: string })` cast pattern is sprinkled across 8+ sites. `Trigger` should be a proper discriminated union so TypeScript narrows it correctly.

**Files:**

- Modify: `packages/core/src/models/types.ts`
- Create: `packages/app/src/renderer/utils/trigger-utils.ts` (helper)
- Modify: `packages/app/src/renderer/pages/JobsPage.tsx` (remove casts)
- Modify: `packages/app/src/renderer/pages/DashboardPage.tsx` (remove casts)

- [ ] **Step 2.12.1: Define proper variants**

```ts
// packages/core/src/models/types.ts
export interface ScheduleTrigger {
  type: TriggerType.Schedule;
  cron: string;
  debounceMs?: number;
}

export interface FileWatcherTrigger {
  type: TriggerType.FileWatcher;
  debounceMs?: number;
}

export interface ManualTrigger {
  type: TriggerType.Manual;
}

export type Trigger = ScheduleTrigger | FileWatcherTrigger | ManualTrigger;
```

- [ ] **Step 2.12.2: Add helper**

```ts
// packages/app/src/renderer/utils/trigger-utils.ts
import type { Trigger, ScheduleTrigger } from '@syncvault/core';
import { TriggerType } from '@syncvault/core';

export function getScheduleCron(trigger: Trigger): string | null {
  return trigger.type === TriggerType.Schedule ? trigger.cron : null;
}

export function findScheduleTrigger(triggers: Trigger[]): ScheduleTrigger | null {
  return triggers.find((t): t is ScheduleTrigger => t.type === TriggerType.Schedule) ?? null;
}
```

- [ ] **Step 2.12.3: Replace all casts**

Grep for `as { cron?: string }` (use the Grep tool). Replace each call site with `getScheduleCron(tr)` or `findScheduleTrigger(triggers)`.

- [ ] **Step 2.12.4: Tests + commit**

Run `npm run typecheck && npm test`, then:

```bash
git commit -m "refactor(core,app): tighten Trigger to discriminated union, remove 15+ casts (CODE-M2)"
```

---

### Task 2.13 — Performance quick wins batch

**Background:** Cleanup of the remaining quick wins from the performance review. All small, independent, batchable.

- [ ] **Step 2.13.1: Lazy-init scrypt in ai-routes.ts (PERF F6)**

If Task 2.6 (keytar) was done, this is already resolved. If not:

```ts
// ai-routes.ts:142
let _key: Buffer | null = null;
function getEncKey(): Buffer {
  if (!_key) _key = scryptSync(_ENC_PASSWORD, _ENC_SALT, 32);
  return _key;
}
```

- [ ] **Step 2.13.2: Parallelize Fastify route registration (PERF F7)**

```ts
// server.ts:142-154
await Promise.all([
  app.register(jobRoutes, { prefix: '/api' }),
  app.register(runRoutes, { prefix: '/api' }),
  app.register(settingsRoutes, { prefix: '/api' }),
  // ... etc
]);
```

Test thoroughly — some plugins may depend on registration order. If tests break, split back into sequential awaits for those plugins only.

- [ ] **Step 2.13.3: Disable Swagger in production + exclude from installer (PERF F8)**

This is an atomic two-part change — both must land in the same commit, otherwise the packaged app will crash at startup with `ERR_MODULE_NOT_FOUND`.

**Part A — Make swagger registration conditional in `packages/service/src/server.ts`:**

First, change the static imports at lines 8-9 to dynamic imports inside the conditional block (otherwise Node still loads the modules when server.ts is parsed, defeating the exclude):

```ts
// Remove from top of file:
// import swagger from '@fastify/swagger';
// import swaggerUi from '@fastify/swagger-ui';

// Inside createServer(), replace the existing swagger registration with:
if (options?.enableDocs ?? process.env['NODE_ENV'] !== 'production') {
  const [{ default: swagger }, { default: swaggerUi }] = await Promise.all([
    import('@fastify/swagger'),
    import('@fastify/swagger-ui'),
  ]);
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'SyncVault API',
        description: 'Backup & Synchronisation API',
        version: '0.1.0',
      },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
}
```

Electron main passes `enableDocs: false` (add it to the `createServer()` call in `electron-main.ts`).

**Part B — Add the excludes to `packages/app/electron-builder.yml`:**

```yaml
files:
  - dist/**/*
  - '!dist/installer/**'
  - assets/**/*
  - node_modules/**/*
  - '!node_modules/@node-llama-cpp/**'
  - '!node_modules/node-llama-cpp/**'
  - '!node_modules/@fastify/swagger/**' # NEW (Task 2.13)
  - '!node_modules/@fastify/swagger-ui/**' # NEW (Task 2.13)
  - package.json
  - docs/**/*
```

**Verify:** package a release build, install it, confirm the app opens. If it crashes with `ERR_MODULE_NOT_FOUND`, Part A was not applied correctly (either the static imports weren't removed, or the dynamic imports aren't guarded by the conditional).

Then the existing dev `/docs` endpoint still works under `npm run dev` (where `NODE_ENV=development`), but production builds drop ~1.2 MB of swagger-ui assets and skip the registration cost at startup.

- [ ] **Step 2.13.4: Drop extraResources duplication (PERF F5)**

Delete the entire `extraResources:` block from `electron-builder.yml`.

- [ ] **Step 2.13.5: Cache `generate-icons.mjs` output (PERF F12)**

Add an mtime check at the top of the script; skip if output files exist and are newer than the source.

- [ ] **Step 2.13.6: Cache native rebuild in copy-workspace-deps.mjs (PERF F13)**

Add a sentinel file `.electron-abi-<version>` next to the `.node` file; skip rebuild if present and matches.

- [ ] **Step 2.13.7: Debounce auto-updater check (PERF F10)**

```ts
// auto-updater.ts:92
setTimeout(() => {
  void autoUpdater.checkForUpdates();
}, 30_000); // 30 s after window opens
```

Also skip check if last check was < 6 h ago (persist timestamp in userData).

- [ ] **Step 2.13.8: Commit each sub-step separately**

```bash
git commit -m "perf(service): lazy scrypt in ai-routes (PERF-F6)"
git commit -m "perf(service): parallelize Fastify route registration (PERF-F7)"
git commit -m "perf(service,app): disable Swagger UI in production builds (PERF-F8)"
git commit -m "build(app): drop extraResources duplication (PERF-F5)"
git commit -m "build(app): cache generate-icons output (PERF-F12)"
git commit -m "build(app): cache native module rebuilds by electron ABI (PERF-F13)"
git commit -m "perf(app): debounce auto-updater startup check (PERF-F10)"
```

---

**Phase 2 done. Final checkpoint:**

- `npm test` → all pass (expect 1489+ tests, with ~40-60 new ones from Phase 1+2)
- `npm run typecheck` → clean
- `npm audit --audit-level=high` → 0 findings
- Package release: installer size ~140 MB (was 389 MB), unpacked ~330 MB (was 799 MB)
- Cold-start smoke test: target is < 1 s from double-click to interactive window
- Security smoke test:
  - `curl http://127.0.0.1:7432/api/jobs` → 401
  - `curl -H "Origin: file://" http://127.0.0.1:7432/api/jobs` → CORS blocked
  - `POST /api/ai/provider/test` with `baseUrl: "http://169.254.169.254"` → rejected (if SSRF fix included)

If all green:

```bash
git tag -a v0.2.0 -m "Audit phase 1+2 complete: auth, path policy, signing, perf"
```

---

## Out of scope (Phase 3 candidates)

These findings from the audit are deferred to a future phase:

- **Electron `sandbox: true`** (SEC-M1) — needs re-test after Electron 40.8.4 bump
- **CSP without `'unsafe-inline'`** (SEC-M2) — requires nonce wiring
- **PBKDF2 → Argon2id** for backup encryption (SEC-M3) — needs backward-compat for existing archives
- **Cryptographic peer identity** for relay (SEC-L09) — larger design work
- **Utility-process isolation** for the embedded service — architectural change
- **Fuzzing infra** (schemas, path policy) — CI investment
- **semgrep / eslint-plugin-security in CI** — CI investment
- **Replace Fastify with plain http** for the embedded case (perf architectural)
- **Single-process IPC instead of HTTP loopback** (perf architectural — saves ~80 % of service startup)
- **SSRF allowlist for AI `custom` provider** (SEC-C3) — partly mitigated by Task 1.1 auth; full fix deferred
- **PUT /settings allowlist** (SEC-C5) — partly mitigated by Task 1.1 auth; full fix deferred

Document these in `planung/audit-v0.1.9/phase-3-backlog.md` (create when starting Phase 3).

---

## Self-review notes

This plan was written after reading `electron-main.ts`, `preload.ts`, `ipc-handlers.ts`, `service-manager.ts`, `server.ts`, `auth.ts`, `useServiceApi.ts`, and `electron-builder.yml`. Some implementation details (exact line numbers, current API of Winston, specifics of the SettingsPage component tree) may have drifted since the audit. Verify paths and line numbers before each task.

Key assumptions:

- The dev workflow (`npm run dev`) uses an **external** service process, not the embedded one. Task 1.1 handles this via a sidecar token file.
- `SettingsRepository` has a synchronous `get(key)` / `set(key, value)` API with string values only (JSON-stringify complex values).
- `keytar` prebuilts are available for Electron 40's Node ABI. If not, Task 2.6 needs `electron-rebuild` integration.
- The React renderer currently renders all pages eagerly; verify before Task 2.11 that no existing Suspense boundaries conflict.

If any assumption is wrong, stop and escalate before writing code.
