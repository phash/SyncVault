# Changelog

All notable changes to SyncVault are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

Nothing yet — see the [Phase 3 backlog](planung/audit-v0.1.9/phase-3-backlog.md)
for v0.3.0+ planning.

## [0.2.1] — 2026-04-11

First release with **Linux installers** (AppImage + Debian package)
alongside Windows. Ships the full Phase 3 second-wave audit work on top
of v0.2.0 plus a critical bidirectional-sync bug fix.

### Added

- **Italian, French, Spanish** full translations — 769 keys per locale,
  zero drift, enforced by 49 parity tests + 70 jsdom locale smoke tests
  (7 pages × 5 locales × 2 checks each). (Welle B)
- **Linux installers** via electron-builder: AppImage + `.deb` (x86_64).
  The `.deb` depends on `libgtk-3-0`, `libnotify4`, `libnss3`, `libxss1`,
  `libxtst6`, `xdg-utils`, `libatspi2.0-0`, `libsecret-1-0`. (INFRA-L1)
- **Buy Me A Coffee support button** in Settings → About tab (rebuilds
  BMC brand look in CSS since CDN widget would be blocked by CSP).
- **Local CI pipeline** under `scripts/ci/*.sh` — mirrors the disabled
  GitHub workflows exactly: `ci.sh` (typecheck + lint + vitest + build +
  bundle-size), `security.sh` (npm audit + optional semgrep +
  eslint-security), `e2e.sh` (Playwright Electron e2e), `all.sh`
  (runs all three with aggregated summary). Exposed via `npm run ci:local`
  and friends.
- **Performance benchmarks** — new Playwright spec
  (`packages/app/e2e/tests/05-performance.spec.ts`) runs 3 warmups +
  5 measured cold-launch cycles and writes a JSON report that CI
  artifacts pick up.
- **Bundle-size guard** (`scripts/check-bundle-size.mjs`) — 8 per-chunk
  gzip budgets, auto-guarded in CI.
- **Real-sync e2e integration suite** — 25 new Playwright tests that
  create two real tmp directories, run jobs via UI button clicks, and
  assert against the destination filesystem. Covers all 3 sync modes,
  all 3 conflict strategies, all filter rule types, run-status / error
  flows, multi-job scenarios, form + UI interaction, and filesystem
  edge cases (5 MB file, 200 small files, 8-level nesting, Unicode
  filenames). (Welle E)
- **4 Architecture Decision Records** under `planung/adr/` documenting
  non-obvious audit decisions. (DOC-D1)

### Changed

- **CSP drops `'unsafe-inline'` from `style-src` in production.** A
  future XSS in the renderer can no longer inject `<style>` blocks.
  Element-level inline styles still work via the narrower `style-src-attr`
  directive. Dev mode retains `'unsafe-inline'` on `style-src` because
  Vite's HMR client creates dynamic `<style>` elements for CSS hot reload.
  (SEC-M2)
- **Shared Pino `redact` config** via `withRedactDefaults()` — every
  Fastify instance now gets the same secret-scrubbing defaults, closing
  a regression window where `createServer({ logger: true })` would have
  produced an unredacted logger. (CODE-C1)
- **Workflow step schemas are `.strict()`** — reject unknown keys on
  workflow config objects, closing a smuggling surface where authenticated
  attackers could inject extra fields. (CODE-C4)
- **Remaining `console.warn` calls routed through Winston** via a new
  `StructuredLogger` interface in `@syncvault/core`. (CODE-C2)
- **Legacy key decrypt path marked `@deprecated`** with an explicit
  removal target. (SEC-H3)
- **Node 22.12 is now the minimum** (`engines.node` is `>=22.12.0`).
  The codebase relies on stable `require(esm)` support from Node 22.12+
  for the `@syncvault/core` exports field — older Node versions fail at
  Electron launch on Linux and at startup on any platform that compiles
  electron-main to CJS. (INFRA-L1)
- **Path-policy tests are platform-aware** via `itWin` + `ABS()` helpers.
  Same spec now runs green on both Windows and Linux hosts. (PR #74)
- **GitHub Actions workflows disabled in favour of local CI.** The remote
  workflows had been silently red on master for weeks due to an ABI /
  libsecret drift that dependabot's own green checkmarks masked. The
  authoritative pre-merge / pre-release gate is now `npm run ci:local`.
  See `scripts/ci/README.md`.

### Fixed

- **ENGINE-B1 silent data loss.** Before v0.2.1, `sync-two` bidirectional
  merges and `newer-wins` conflict resolution with a newer destination
  file were silently broken — the sync engine's executor hard-coded the
  copy direction and ignored the per-action reverse-copy flag that the
  diff calculator produced. **Dest-only files never reached the source
  side**, and files that were newer on the destination side never
  propagated back. Fixed by adding a
  `direction: 'forward' | 'reverse'` field to `SyncAction` and teaching
  the `SyncExecutor` to honour it. 6 new unit tests + 2 new e2e tests
  lock in the behaviour, including the reverse-copy + undo-backup
  interaction. **If you use bidirectional sync (sync-two mode), please
  upgrade.**
- **`@syncvault/core` exports field** — added `"require"` condition so
  the CJS-compiled Electron main process can resolve the package. Without
  this, Electron refused to launch on Linux with
  `ERR_PACKAGE_PATH_NOT_EXPORTED`. (INFRA-L1)
- **`before-quit` hang in e2e tests** — Electron main now calls
  `embeddedServer.syncEngine.stop()` before `embeddedServer.close()`,
  so the cron scheduler + chokidar watchers no longer keep the Node
  event loop alive and block `app.close()`.

### Security

- **Security CI workflow (TEST-T3)** — `npm audit --audit-level=high`
  blocking, Semgrep + ESLint-security scanning with SARIF upload to
  GitHub code scanning. Replicated locally in `scripts/ci/security.sh`.
- `npm audit --audit-level=high` → **0 findings** at release time.

### Known issues

- **FILE-POLICY-L1** — `getAlwaysDeniedPaths()` is Windows-only. Linux
  hosts have no always-denied protection for sensitive paths like
  `/etc`, `/root`, `~/.ssh`. Tracked for the next backlog wave.
- **ENGINE-B2** — `UndoRepository` is never populated by `SyncExecutor`.
  Undo backups are written to disk but not tracked in the database, so
  the Undo page UI is effectively a no-op. Discovered by the PR #73
  deep review; tracked for v0.2.2. If you rely on the Undo feature,
  wait for the next release.

### Metrics

- **+147 unit tests** (1775 → 1922 total across 121 spec files)
- **+29 Playwright e2e tests** (24 → 53 total across 13 spec files)
- **+119 i18n tests** (49 parity + 70 locale render smoke)
- **769 keys per locale × 5 locales = 3 845 translated strings**
- **Cold start:** 950 ms median on Linux (new baseline)
- **Page navigation:** 18–60 ms per sidebar page after warm-up
- **Renderer bundle:** 282 KB gzip across 8 chunks (all under budget)
- **Full 5-file / 44 KB sync round-trip via UI Start button:** 1.9 s

## [0.2.0] — 2026-04-10

Security + performance audit closeout. All 7 CRITICAL and 8 HIGH audit
findings closed. First release with Playwright e2e tests wired up.

### Added

- **Playwright e2e testing** wired end-to-end via `_electron.launch()`.
  24 tests covering smoke + sync flows + UI navigation. (TEST-T1)
- **SFTP host key audit logging** — new host keys, key rotations and
  key removals emit structured log entries via the `StructuredLogger`
  interface. (CODE-C5)
- **AI custom provider SSRF guard** (`assertSafeExternalUrl`) — rejects
  non-https, private IP ranges, and cloud metadata endpoints. `fetch()`
  uses `redirect: 'error'`. (SEC-C3)
- **4 ADRs** under `planung/adr/` documenting audit decisions. (DOC-D1)

### Changed

- **Installer: 372 MB → 109 MB** (-70%) via `asarUnpack` tightening,
  Vite `manualChunks` split, and pruning dev-only dependencies.
- **Main renderer bundle: 814 KB → 285 KB** (-65%) via React.lazy on
  heavy pages and aggressive code splitting.
- **Cold start:** ~1-2 s faster via parallel service + window bootstrap.

### Security

All 7 CRITICAL findings from the v0.1.9 audit closed:

- **Auth is mandatory** on the embedded service (`createServer` defaults
  to `enableAuth: true`).
- **Paths must go through `FilePathPolicy`** — enforced at Zod schema,
  `LocalFsAdapter`, `SyncEngineService`, workflow executor, and workflow
  step schemas.
- **SftpAdapter requires** a `KnownHostsRepository` — constructor throws
  without one. Host key fingerprints are OpenSSH format
  `SHA256:<base64-nopad>`.
- **AI API keys live in the OS keyring** via `keytar`, not in the
  settings DB. One-shot migration on server start.
- **`shell.openExternal`** is allowlist-restricted to `https:`, `http:`,
  `mailto:`. Local files open via the dedicated `app:openDocs` IPC
  channel.
- **Rate limiting** is global at 100/min via `@fastify/rate-limit`, with
  stricter overrides on AI chat (10/min), test-ftp (5/min), and job run
  (20/min).
- **`autoDownload` is intentionally `false`** — renderer gates downloads
  behind a user button as defense-in-depth.

Plus all 8 HIGH findings. Full detail:
[`planung/audit-v0.1.9/README.md`](planung/audit-v0.1.9/README.md).

### Metrics

- **+286 unit tests** (1489 → 1775 vitest)
- **+24 Playwright e2e** (first tests landing)
- **`npm audit --audit-level=high` → 0 findings**

## [0.1.0] — 2026-02-26

First pre-release. All product phases 0–8 feature-complete: sync engine,
storage adapters, encryption, scheduling, photo sync, backup verification,
VSS, email notifications, pipeline editor, CLI, mobile companion, peer
sync, AI job creator, dark theme, WCAG 2.1 AA accessibility, Windows
installer.

[Unreleased]: https://github.com/phash/SyncVault/compare/v0.2.1...HEAD
[0.2.1]: https://github.com/phash/SyncVault/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/phash/SyncVault/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/phash/SyncVault/releases/tag/v0.1.0
