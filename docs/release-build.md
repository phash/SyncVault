# Release build

Steps, artifacts, hard rules, and `gh release` gotchas. Only
needed during release cuts — the daily guide (`CLAUDE.md`) just
links here.

## Steps

```bash
taskkill //F //IM SyncVault.exe          # kill the tray app (holds port 7432)
taskkill //F //IM electron.exe           # kill zombie test workers (hold .node file locks)
node packages/app/scripts/prep-wincodesign.mjs
npm run clean --workspaces --if-present  # dist + tsbuildinfo; a stale dist stops predist
npm run build --workspaces --if-present
cd packages/app && CSC_IDENTITY_AUTO_DISCOVERY=false npm run dist
```

### Error report key (since 0.12.1)

`predist` bakes the mrd-report-1 key into `dist/report-config.json`
(`scripts/write-report-config.mjs`) and stops without one. It reads
`SYNCVAULT_REPORT_KEY`, else `~/.config/syncvault/report-key` (one line
`mrk_syncvault_…`, mode 0600, never committed). `.win-build/stage.sh` copies
that file to `share/report-key.txt` for the Windows VM build. A lost key: issue
a new one in pzweb `/admin/meldeschluessel` (max. 2 active per product; revoke
the oldest only after no released build uses it). After a build, check it
reached the package: `npx asar extract-file <app.asar> dist/report-config.json`
(or list `dist/report-config.json` in the asar).

### Manual screenshots (before the build)

The offline manual (`packages/app/docs/manual/`, opened from Hilfe ›
Handbuch) ships its screenshots in the installer. Refresh them against the
release tree, look at them, and commit them before `npm run dist`
(review 2026-11-12 #171 — 0.10.x still showed 0.9.0 pictures):

```bash
cd packages/app && npx vite build && node scripts/copy-workspace-deps.mjs
npx playwright test e2e/tests/04-screenshots.spec.ts --config e2e/playwright.config.ts
```

The spec fails when the UI was not settled (start splash, "Verbindung
unterbrochen", "Dienst nicht erreichbar") or when the three pipeline
pictures are the same image.

## Output

**Windows:**

- `packages/app/dist/installer/SyncVault Setup <version>.exe` (~133 MB)
- `packages/app/dist/installer/SyncVault Setup <version>.exe.blockmap` —
  deploy it to the download folder together with the installer, BEFORE
  `latest.yml`, and never delete an older release's `.blockmap` from the
  server: electron-updater diffs the installed version's blockmap against the
  new one and downloads only the changed blocks. Without both files every
  update downloads the full installer (review 2026-11-12 #116). `.win-build`
  collects it into `share/out/`. The Linux AppImage embeds its blockmap.
- No portable exe since review 2026-11-12 (#12/#113/#114): it ran from a
  `%TEMP%` folder its wrapper deletes, which broke autostart, deep links,
  relaunch, auto-update and elevation.

**Linux:**

- `SyncVault-<version>.AppImage` (~134 MB)
- `SyncVault_<version>_amd64.deb` (~106 MB)

The app never downloads or installs a Linux package itself (review
2026-11-12 #27): nothing verifies a .deb / AppImage beyond the feed's own
sha512, and the .deb would run as root. It reads `latest-linux.yml` only to
say that a new version exists and opens `download.html`.

`<version>` matches the root `package.json`. Full signing runbook at
`planung/audit-v0.1.9/CODE-SIGNING.md`.

## Hard rules

**Windows release builds run on a Windows host, never cross-built
from Linux.** `electron-builder` will happily cross-build a Windows
NSIS wrapper from a Linux host, but it does NOT rebuild native
modules for the target OS — the installer ships Linux ELF `.node`
files inside `app.asar.unpacked/`, and Windows rejects them at load
time with "is not a valid Win32 application" (distinct from the ABI
mismatch dialog). Verify every release with:

```bash
find packages/app/dist/installer/win-unpacked/resources/app.asar.unpacked \
     -name '*.node' -exec file {} \;
```

Every line must say `PE32+`, not `ELF`. Since review 2026-11-12 the only
`.node` files are `better_sqlite3.node` and `keytar.node` — the afterPack hook
refuses any other (e.g. `@reflink/*`). See the
v0.2.3 → rebuilt-v0.2.3 incident (2026-04-11).

**Both `taskkill`s are unconditional.** The installed tray app holds
port 7432 and makes the predist hooks or subsequent e2e runs fail
in confusing ways. Zombie `electron.exe` processes from earlier
killed test workers keep file handles on loaded `.node` files and
cause `npm rebuild` / `node-gyp rebuild` to fail with
`EPERM: operation not permitted, unlink`.

## `gh release upload` gotchas

- `gh release upload` from a staging directory needs
  `--repo phash/SyncVault` — gh infers repo from the git config of
  cwd, and `/tmp/staging` isn't a git repo.
- GitHub normalizes spaces in asset filenames to dots
  (`SyncVault Setup 0.3.0.exe` → `SyncVault.Setup.0.3.0.exe`).
  When using `--clobber` to replace an existing asset, upload under
  the dotted name so the slot matches; otherwise you end up with
  BOTH a dotted and a space-named asset.

## Post-dist cleanup

The `predist` hook copies physical native modules into
`packages/app/node_modules/` for packing. Those persist after
`dist` and break `npm run dev`. See
[`docs/native-modules.md`](./native-modules.md) for the cleanup
commands.

### Uninstall backup (manual — not covered by CI)

Review 2026-11-12 #115: a real uninstall runs the installed CLI
(`syncvault service uninstall-backup`). It copies the app's
(`%APPDATA%\@syncvault\app`), the legacy (`%APPDATA%\SyncVault`) and the
service's database to
`%ProgramData%\SyncVault-backup\<YYYY-MM-DD_HH-MM-SS>\<source>\uninstall-<version>-<stamp>\`
(`<source>` is `app`, `legacy-SyncVault` or `service`) — folders
owned by Administrators, SYSTEM + Administrators only, inheritance removed —
and removes every credential row (service token, paired clients, SMTP
password, licence) with the config snapshot's scrub. The uninstall dialog
names the folder. Nothing goes to the Desktop any more.

After building the installer and installing:

1. Run the app once so `%APPDATA%\@syncvault\app\syncvault.db` exists, and
   save an SMTP password in Settings.
2. Uninstall via Apps & Features (or the Setup's uninstaller). The dialog
   names `C:\ProgramData\SyncVault-backup\<timestamp>`.
3. From an elevated prompt verify the folder holds
   `app\uninstall-*\syncvault.db` + `manifest.json`, that
   `Select-String -Path <folder>\* -Pattern smtp_pass,auth_token -Recurse`
   (or `findstr /s`) finds nothing, that `icacls` lists only SYSTEM and
   Administrators, and that no `SyncVault-Backup-*` folder appeared on the
   Desktop. `.win-test/upgrade-checks.ps1 -Check UninstallBackup` does this
   for the service copy in the VM gate.
4. Re-run the uninstall in a VM with the **"Auch alle Einstellungen und
   Daten entfernen"** component checked; verify `%APPDATA%\@syncvault\app` (and
   `%ProgramData%\SyncVault` if service mode was used) are gone AND the
   backup in `%ProgramData%\SyncVault-backup` still exists. When the backup
   failed, the purge asks first (silent: keeps the data).
5. Confirm `%APPDATA%\@syncvault\app` survives a normal uninstall (checkbox
   unchecked) — data must NOT be deleted by default.
6. Restore after a new install, from an elevated prompt:
   `syncvault restore "C:\ProgramData\SyncVault-backup\<timestamp>\app\uninstall-…"`.
   The SMTP password has to be entered again.

Caveat: the per-user paths use `$APPDATA`, which resolves to the elevated
token's profile — correct under UAC consent, wrong under cross-user admin
elevation. The ProgramData path comes from the known folder and is
unaffected.
