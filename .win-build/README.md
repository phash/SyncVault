# `.win-build` — signed Windows installer build in a dockur Windows VM

Builds a **signed** SyncVault Windows installer on a Linux host by standing up a
real Windows 11 VM (KVM, `ghcr.io/dockur/windows`) with a full build toolchain.
Needed because the native modules (`better-sqlite3`, `keytar`) must be compiled
against the Windows/Electron ABI and `electron-builder` must run `signtool` —
neither works cross-built from Linux (a Linux build ships ELF `.node` files that
Windows rejects at load).

> `.win-test/` is the sibling harness that only **verifies** a prebuilt
> installer. This one **builds** one.

## Prerequisites

- Linux host with `/dev/kvm`, Docker + compose, ~64 GB free disk.
- A self-signed code-signing cert at `~/.syncvault-codesign/` (pfx + password).
  Generated once with openssl, **Subject must be `CN=SyncVault`** so it matches
  `publisherName` in `electron-builder.yml` (electron-updater compares the CN).
  Keep it stable across releases so users only have to trust it once.
- **RAM:** size the VM (`RAM_SIZE` in `docker-compose.yml`) so VM + host fit in
  physical RAM. On a 13 GB host use **4 GB** — a 5 GB VM swap-thrashes and the
  Windows install never finishes.

## Run

On testbox (the usual way — the local VM was deleted on 2026-12-22): stage, rsync,
then `tb-win run syncvault-build ~/work/SyncVault/.win-build --until build-result.txt`.
The commands below create a local VM from scratch (full Windows install).

```bash
bash .win-build/stage.sh          # git-archive HEAD -> share/src, copy cert + build.bat
docker compose -f .win-build/docker-compose.yml up -d
# watch: http://localhost:8006 (noVNC) ;  poll: .win-build/share/build-log.txt
```

Flow: Windows installs → `oem/install.bat` (once) installs Node/Python/Git/VS
Build Tools via Chocolatey, drops a launcher into Startup, reboots → `build.bat`
(every boot) copies the source from the share, `npm install`, builds, and runs
`electron-builder dist` (rebuilds native for Electron + signs via `CSC_LINK`).
Artifacts land in `.win-build/share/out/` (`SyncVault Setup <v>.exe`, its
`.blockmap`, `latest.yml`) and `build-log.txt` ends with `BUILD_RESULT=SUCCESS`
(the same line goes to `build-result.txt`, so a waiter can wait for that file:
`tb-win run syncvault-build <dir>/.win-build --until build-result.txt` on testbox).

## Iterate (no Windows reinstall)

The Startup launcher re-pulls `build.bat` from the share each boot:

```bash
bash .win-build/stage.sh          # refresh source / build.bat
docker compose -f .win-build/docker-compose.yml restart
```

## Gotchas

- In a `.bat`, `npm`/`npx` are `.cmd` files — call them with `call`, or control
  transfers and never returns (the script dies silently mid-build).
- A self-signed signature shows `Status=UnknownError` on the build VM (cert not
  trusted there) — that's expected; the signature is still applied. For
  **auto-update** to accept it, the cert must be imported to `LocalMachine\Root`
  on the _target_ machine (electron-updater requires `Status=Valid`).

## Auto-cleanup after a local Linux build

If you also build Linux on the host (`electron-builder --linux`), the predist
hook leaves Electron-ABI native modules in `packages/app/node_modules`. Restore
the dev tree with `npm install` (recreates symlinks + host
ABI); `npm run ci:local:ci` self-heals the ABI for vitest.
