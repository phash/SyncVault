# Brief for every work-package agent

- Repo `/home/manuel/claude/SyncVault`, branch `feat/field-feedback` (checked out).
  Never switch branches, never push, never touch GitHub workflows.
- Read `CLAUDE.md` first; its rules bind you (SDD: spec first and seen red, then
  green; no `any`; Conventional Commits; never `--no-verify`).
- Code navigation: PindeX first. Load with ToolSearch
  `select:mcp__pindex__get_file_summary,mcp__pindex__search_symbols,mcp__pindex__find_usages,mcp__pindex__get_context`.
  Read/grep on source only when PindeX gives nothing.
- Local test runs: single spec files only (`npx vitest run <file>` in the package
  dir). After changing core types: `npm run build --workspace=@syncvault/core`.
- Gate on testbox (never the full suite locally — host RAM). Foreground, long
  timeout; it may queue:
  ```
  R=/home/manuel/claude/SyncVault; P=SyncVault
  rsync -a --delete --exclude node_modules --exclude target --exclude .venv --exclude dist --exclude __pycache__ --exclude .mcp.json --exclude .pindex --exclude .claude/settings.local.json --exclude .win-test/share --exclude release --exclude '*.tsbuildinfo' "$R/" testbox:work/$P/
  ssh testbox "tb-run '${P}:<wp>-ci (cachytop)' -- bash -lc 'cd ~/work/$P && npm ci --no-audit --no-fund >/dev/null 2>&1 && npm run build --workspace=@syncvault/core >/dev/null && npm run ci:local:ci'" > /tmp/claude-1000/s/345879209659/scratchpad/<wp>-ci.log 2>&1
  ```
  `ci:local:ci` = typecheck + lint + vitest + build + bundle size. The security
  leg is known red (dependency advisories, separate work package) — ignore it.
  When the package touches the renderer or the Electron/e2e path, also run the
  relevant e2e spec(s) on testbox (`cd packages/app && npx vite build && node
scripts/copy-workspace-deps.mjs && npx playwright test <spec>` inside tb-run,
  with `xvfb-run -a` if no display).
- Commit: stage ONLY your files (`git add <paths>`; never `-A`/`.`: the tree
  holds unrelated uncommitted changes that must stay). Message ends with
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  lint-staged "Needed a single revision" → `git config --local core.safecrlf false`.
- If a rule in CLAUDE.md names a regression guard or hard rule that your change
  affects, update CLAUDE.md's text in the same commit (keep it short).
- Report back briefly: files changed, behaviour change, tests added (seen red?),
  gate result with counts, commit hash, things noticed but left alone.
  Leave nothing running; no background commands you do not wait for.
