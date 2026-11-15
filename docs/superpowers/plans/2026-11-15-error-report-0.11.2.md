# 0.11.2 Error Report + Installer Pre-run Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One-click "Fehler an den Entwickler schicken" (app → own receiver on the VPS) and an installer that no longer shows "cannot be closed" when the old uninstaller refuses to run; shipped as 0.11.2.

**Architecture:** Electron main collects + scrubs report items and posts them with `net.fetch`; the renderer only shows the preview and sends ids. A zero-framework Node container behind syncvault-web's Caddy stores reports as files and mails a notice. The NSIS `customCheckAppRunning` runs the old uninstaller itself first and moves the install aside on failure, before electron-builder's 5-attempt loop.

**Tech Stack:** Electron 42 / React 19 / Vitest / Playwright; Node 24 `node:http` + `node:test` + nodemailer; NSIS (electron-builder templates); Caddy 2.

**Spec:** `docs/superpowers/specs/2026-11-15-error-report-design.md`

## Global Constraints

- Report URL: `https://syncvault.mr-development.de/api/report` (constant `PROJECT_REPORT_URL` in `src/shared/project-links.ts`).
- Per item last 200 KB; payload ≤ 2 MB; receiver body ≤ 3 MB; description 10..5000 chars; contact ≤ 200; ≤ 10 items; item text ≤ 1 MB; item id `/^[a-z0-9-]{1,32}$/`.
- Receiver limits: 5/hour + 20/day per IP, 200/day global, 50 mails/day, retention 90 days, response `201 {"id":"SV-YYYYMMDD-XXXXXX"}` (6 chars Crockford base32).
- No IP stored; notify address only in server `.env` (`REPORT_NOTIFY_TO`), never in the repo.
- Renderer never talks to the internet; CSP unchanged. Renderer never supplies log text to `report:send`.
- All UI strings in de/en/it/fr/es. Every new IPC method: preload + `types/preload.d.ts` + `preload.spec.ts`.
- `npm run ci:local` green before every commit touching code; Conventional Commits; no `--no-verify`.
- Installer: no `${isUpdated}`/StdUtils inside a `Function` in installer.nsh; nsExec judged by exit code only.

## Review Focus

1. A multi-GB app log: collector must read only the tail (positional read), never the whole file → test `collect reads only the tail of a huge file` (Task 2).
2. Service unreachable / setup.log missing or locked while the dialog opens: item marked unavailable, dialog still sends the rest → tests in Task 2 and Task 3.
3. Double-click on Send: exactly one request → test `send button disabled while sending` (Task 3).
4. Behind a proxy / offline: error view with "Als Datei speichern", no hang beyond 30 s → test `maps network error and timeout` (Task 2).
5. Receiver gets garbage (wrong content-type, chunked 10 MB, invalid JSON, extra keys): 4xx, nothing stored → tests in Task 4.

---

### Task 1: Installer pre-run of the old uninstaller

**Files:**

- Modify: `packages/app/build/installer.nsh` (end of `customCheckAppRunning`, before `check done`; new macro `svPreRunOldUninstaller` inside `!ifndef BUILD_UNINSTALLER`)
- Test: `packages/app/src/main/repo-tooling.spec.ts` (new describe "pre-run of the old uninstaller (0.11.2)")
- Modify: `.win-test/probe-old-uninstaller.ps1`, `.win-test/probe-update-running.ps1`, `CLAUDE.md` (Fourth gate paragraph)

**Interfaces:**

- Consumes: existing `svSetAsideOldInstall`, `svDiagnose`, `svLog`, `$SvOldSetAside`, `${INSTALL_REGISTRY_KEY}`, `${UNINSTALL_REGISTRY_KEY}`.
- Produces: log lines `pre-run of the old uninstaller (attempt N) exit X`, `pre-run: old version uninstalled`, `pre-run failed, moving the old version aside`; `svUninstallCheck` logs `old uninstaller (HKLM) not launched - expected, moved aside by the pre-run` when `$SvOldSetAside == "1"` and `${Errors}`.

- [ ] **Step 1: Failing specs** in repo-tooling.spec.ts, reading `installer.nsh` text and the makensis compile helper already used there:
  - `svPreRunOldUninstaller` inserted in `customCheckAppRunning` AFTER the `daemon folder stashed` block and BEFORE `check done`.
  - Reads `UninstallString` from `HKLM "${UNINSTALL_REGISTRY_KEY}"` and requires `InstallLocation` from `HKLM "${INSTALL_REGISTRY_KEY}"` == `$INSTDIR`.
  - ExecWait line contains `/S /KEEP_APP_DATA /allusers --updated` and `_?=$INSTDIR`; `--keep-shortcuts` only under `KeepShortcuts == "true"`.
  - Retry: at most 3 attempts, `Sleep 2000`, and `${If} $0 == 1223` breaks out without retry.
  - On non-zero: `svDiagnose` then `svSetAsideOldInstall`.
  - `svUninstallCheck`: the `${Errors}` branch logs the "expected, moved aside" line when `$SvOldSetAside == "1"`.
  - Both variants still compile with `makensis -WX`.
- [ ] **Step 2:** `npx vitest run packages/app/src/main/repo-tooling.spec.ts` → new tests FAIL.
- [ ] **Step 3:** Implement the macro (copy uninstaller to `$PLUGINSDIR\sv-old-uninstaller.exe` with `CopyFiles /SILENT`; on copy error log and skip the pre-run).
- [ ] **Step 4:** Spec run → PASS (all ~200).
- [ ] **Step 5:** Probes: `probe-old-uninstaller.ps1` gets scenario U5 — interactive setup (reuse the Win32 dialog driver from `probe-update-running.ps1`'s `Invoke-Setup`, copied as a function) with the 1223 stub: `U5-NoCannotClose` (no box with "cannot be closed"), `U5-Finished`, `U5-Updated`, `U5-PreRunLogged` (`pre-run of the old uninstaller (attempt 1) exit 1223`), `U5-NoRetryOn1223` (no `attempt 2`). Update-running R3: replace `R3-NoGiveUpBox` by `R3-NoCannotClose` (`-not $r3.retryBox`) and `R3-PreRunLogged` (attempt 3 logged — deny ACE is not 1223, so 3 attempts). U1 additionally asserts `pre-run failed, moving the old version aside`.
- [ ] **Step 6:** CLAUDE.md Fourth paragraph: one sentence on the pre-run and that the box only stays when the move aside fails.
- [ ] **Step 7:** `npm run ci:local:fast` green; commit `fix(app): run the old uninstaller before electron-builder's retry loop`.

### Task 2: Report core in main (collect, scrub, payload, transport)

**Files:**

- Create: `packages/app/src/main/error-report.ts`, `packages/app/src/main/error-report.spec.ts`
- Modify: `packages/app/src/shared/project-links.ts` (+ `PROJECT_REPORT_URL`)

**Interfaces:**

- Produces:
  ```ts
  export interface ReportItem {
    id: string;
    title: string;
    available: boolean;
    text: string;
    truncated: boolean;
    note?: string;
  }
  export interface ReportPayload {
    schema: 1;
    description: string;
    contact?: string;
    meta: Record<string, string | number>;
    items: { id: string; title: string; text: string }[];
  }
  export const ITEM_TAIL_BYTES = 200 * 1024;
  export const PAYLOAD_MAX_BYTES = 2 * 1024 * 1024;
  export function scrubReportText(text: string, keepEmail?: string): string;
  export async function readTail(
    file: string,
    maxBytes: number,
  ): Promise<{ text: string; truncated: boolean }>;
  export interface CollectDeps {
    appLogDir: string;
    setupLogPath: string | null;
    serviceGet: (path: string) => Promise<unknown>;
    meta: () => Record<string, string | number>;
    serviceLogDir: string | null;
  }
  export async function collectReportItems(deps: CollectDeps): Promise<ReportItem[]>; // ids: meta, app-log, setup-log, service-health, recent-runs, service-log
  export function buildReportPayload(
    items: ReportItem[],
    includedIds: string[],
    description: string,
    contact: string | undefined,
    meta: Record<string, string | number>,
  ): ReportPayload; // throws ReportInputError on description <10/>5000, bad contact
  export type SendResult =
    | { ok: true; id: string }
    | {
        ok: false;
        reason: 'offline' | 'rate-limited' | 'too-large' | 'rejected' | 'server';
        retryAfterSec?: number;
      };
  export async function sendReport(
    payload: ReportPayload,
    fetchImpl: typeof fetch,
    url: string,
  ): Promise<SendResult>;
  ```
- [ ] **Step 1: Failing specs** (`error-report.spec.ts`, tmp dirs via `fs.mkdtemp`):
  - `scrubReportText`: removes `Bearer abc.def`, `"token":"x"`, `token=x`, `password: x`, `smtp_pass=x`, `"apiKey":"x"`, `ai_mistral_key=x`, `Authorization: Basic x`; keeps `D:\praxisdaten\file.txt` and `PRAXIS\Administrator`; replaces `a@b.de` with `[e-mail]` except `keepEmail`.
  - `readTail` of a 5 MB file returns exactly the last ≤200 KB starting at a line boundary, `truncated: true`, and uses positional read (spy: `fs.promises.open` handle `read` called with position ≥ size-200KB).
  - `collectReportItems`: newest file in `appLogDir` chosen; missing setup log → `available:false, note:'missing'`; `serviceGet` rejecting → `service-health` and `recent-runs` unavailable, others still present; `recent-runs` keeps only `jobName,status,errorCode,errorMessage,startedAt,finishedAt`; every text passed through `scrubReportText`.
  - `buildReportPayload`: only `includedIds`; total > 2 MB trims oldest lines of the largest item with `…[gekürzt]`; description 9 chars throws.
  - `sendReport`: 201 `{id}` → ok; 429 with `Retry-After: 120` → `rate-limited, 120`; 413 → `too-large`; 400 → `rejected`; 500 → `server`; fetch throws / AbortSignal timeout → `offline`; request uses `redirect:'error'`, method POST, `content-type: application/json`, `x-syncvault-version` header.
- [ ] **Step 2:** run → FAIL. **Step 3:** implement. **Step 4:** run → PASS. **Step 5:** commit `feat(app): collect, scrub and send an error report`.

### Task 3: IPC, preload, dialog, entry points, i18n

**Files:**

- Modify: `packages/app/src/main/ipc-handlers.ts` (channels `report:collect`, `report:send`, `report:save`), `packages/app/src/main/preload.ts`, `packages/app/src/types/preload.d.ts`, `packages/app/src/main/preload.spec.ts`
- Create: `packages/app/src/renderer/components/ErrorReportDialog.tsx` + `.spec.tsx`
- Modify: `HelpPage.tsx`, `SettingsPage.tsx` (about section), `UpdatePage.tsx` (error state), locale files ×5, `packages/app/e2e/tests/31-error-report.spec.ts` (new)

**Interfaces:**

- Consumes Task 2 exports.
- Produces preload `window.syncvault.report = { collect(): Promise<ReportItem[]>; send(input: { description: string; contact?: string; includedIds: string[] }): Promise<SendResult>; save(input: same): Promise<{ saved: boolean }> }`. Main keeps the last collected `ReportItem[]` + meta; `send`/`save` build from that snapshot (no collect yet → collect first). `net.fetch` passed as `fetchImpl`. URL = `PROJECT_REPORT_URL`, except when `runMode.e2e` and `SYNCVAULT_REPORT_URL` is set (only `http://127.0.0.1:*` accepted).
- i18n namespace `errorReport.*` (title, describe, contact, willSend, view, consent, privacyNote, target, send, save, cancel, sending, success, copyId, errOffline, errRateLimited, errTooLarge, errRejected, errServer, unavailable, open).
- [ ] **Step 1: Failing specs:**
  - preload.spec: the three methods map to the channels and appear in `preload.d.ts`.
  - ErrorReportDialog.spec (stub `vi.stubGlobal('syncvault', { report: {...} })`): renders items from `collect`; unavailable item disabled + note; Send disabled until description ≥10 and consent ticked; while `send` pending the button is disabled and a second click does not call `send` again; success shows id + copy; `rate-limited` shows `errRateLimited`; Save calls `save` with the same input; excluded item not in `includedIds`.
  - HelpPage/SettingsPage/UpdatePage specs: button opens the dialog (UpdatePage only in error state).
  - e2e `31-error-report.spec.ts`: local `http.createServer` on 127.0.0.1 captures the POST; launch with `SYNCVAULT_REPORT_URL`; open Hilfe → button → type description, tick consent, Send → server got JSON with `schema:1`, the description, item `meta`; no `"token"` value of the app's own token in the body; UI shows the id the server returned.
- [ ] **Step 2:** FAIL. **Step 3:** implement (dialog is a modal like existing ones; focus trap + `aria-modal`, status by icon + text). **Step 4:** vitest PASS; `cd packages/app && npx vite build && node scripts/copy-workspace-deps.mjs && npx playwright test e2e/tests/31-error-report.spec.ts` PASS. **Step 5:** commit `feat(app): "Fehler an den Entwickler schicken" dialog`.

### Task 4: Receiver `website/report-api`

**Files:**

- Create: `website/report-api/{package.json,server.mjs,validate.mjs,rate-limit.mjs,store.mjs,notify.mjs,report-id.mjs,Dockerfile,docker-compose.yml,report-list.sh,.env.example}` and `website/report-api/test/*.test.mjs`
- Modify: `scripts/ci/ci.sh` (step "Report receiver tests" → `npm --prefix website/report-api test`), root `.gitignore` if needed (`website/report-api/node_modules`)

**Interfaces:**

- `createApp({ reportsDir, notify, now, limits }) → http.Server handler`; `validateReport(obj) → { ok: true, value } | { ok: false, error }`; `createRateLimiter({ perHour:5, perDay:20, globalPerDay:200, now })`; `newReportId(date) → 'SV-YYYYMMDD-XXXXXX'`; `storeReport(dir, id, report) → path`; `sweepOld(dir, days=90, now)`; `createNotifier(env, transport) → (summary) => Promise<void>` capped at 50/day.
- [ ] **Step 1: Failing `node:test` specs:** POST valid → 201 + id matching `/^SV-\d{8}-[0-9A-HJKMNP-TV-Z]{6}$/`, files `report.json` (no IP field) + `items/<id>.txt` with modes 0600/dir 0700; wrong content-type 415; body 3 MB+1 → 413 and nothing stored; invalid JSON 400; extra top-level key 400; description 9 chars 400; item id `../x` 400; 6th request same XFF within an hour → 429 + `Retry-After`; different XFF not limited; GET `/api/report/health` 200; other path 404; notifier throwing → still 201; notifier subject never contains description text and version outside `^\d+\.\d+\.\d+$` becomes `?`; `sweepOld` removes 91-day-old day dirs only.
- [ ] **Step 2:** `npm --prefix website/report-api test` FAIL. **Step 3:** implement (Dockerfile `node:24-alpine`, `USER node`, `npm ci --omit=dev`; compose: `read_only`, tmpfs `/tmp`, `no-new-privileges`, 96M, volume `/opt/syncvault/reports:/reports`, `env_file: .env`, networks `caddy-proxy` + `shared-services` external). **Step 4:** PASS. **Step 5:** commit `feat(website): error report receiver`.

### Task 5: Deploy the receiver + website pages

- [ ] **Step 1:** Backup `/opt/syncvault/site` + `Caddyfile-web` + `docker-compose.yml` (tgz with date).
- [ ] **Step 2:** rsync `website/report-api/` (no node_modules) to `/opt/syncvault/report-api/`; create `.env` there (mode 600) with SMTP creds copied from an existing info@ user on the server and `REPORT_NOTIFY_TO` = owner address; `mkdir /opt/syncvault/reports` owned by uid 1000, mode 700; `docker compose up -d --build` in report-api.
- [ ] **Step 3:** `Caddyfile-web`: global `servers { trusted_proxies static private_ranges }`; `handle /api/report* { reverse_proxy syncvault-report:8080 }` before the file server; `docker restart syncvault-web` (never caddy-proxy).
- [ ] **Step 4:** Smoke: `curl -sS -X POST https://syncvault.mr-development.de/api/report -H 'content-type: application/json' -d '{"schema":1,"description":"Smoke test 0.11.2 deploy","meta":{"appVersion":"0.0.0"},"items":[]}'` → 201 id; file exists; mail arrived (ask owner or check mailserver log); `curl` with text/plain → 415; health 200; delete the smoke report.
- [ ] **Step 5:** Pages (server copy, after backup) are written now but uploaded in Task 6's deploy order: `datenschutz.html` new section per spec Part 3, `hilfe.html` paragraph "Problem melden", `changelog.html` 0.11.2 section.

### Task 6: Release 0.11.2

- [ ] Branch `release/0.11.2` holds Tasks 1–4. Bump version (root, app, core, service package.json + lock), CHANGELOG `[0.11.2]` (Added: error report; Fixed: no "cannot be closed" box on the DC), CLAUDE.md "Current release: **v0.11.2**", `planung/status-and-backlog.md` line.
- [ ] `npm run ci:local` full green → commit `chore(release): 0.11.2`.
- [ ] Windows build via `.win-build` (signed, BUILD_RESULT=SUCCESS); copy exe/blockmap/latest.yml to `release/0.11.2/`.
- [ ] Gates in `syncvault-windows`: upgrade, blockers, update-running (R3 no box), old-uninstaller (U1–U5) → all `*_VERDICT=PASS` (decode with `tr -d '\000'`); restore `run-test.bat`.
- [ ] Linux build (`TMPDIR=release/0.11.2/tmp`), post-dist cleanup, `SHA256SUMS.txt`.
- [ ] Merge `--no-ff` into master, tag `v0.11.2`, push, `gh release create --repo phash/SyncVault`.
- [ ] VPS deploy order: backup → binaries + blockmap + SHA256SUMS → `sha256sum -c` → pages (versions, hashes, sizes, changelog, datenschutz, hilfe, llms.txt, JSON-LD) → `latest*.yml` last. Verify live.
- [ ] Real end-to-end: installed 0.11.2 (VM or Linux AppImage) sends a report to production → id shown, stored on the server, mail arrives; then delete that report.
