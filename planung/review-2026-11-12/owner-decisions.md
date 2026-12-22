# Owner decisions (2026-11-13)

The owner answered "ok": accept every recommendation below.

## In this release (review branch)

- #0/#65 Compare view: remove the checkboxes; read-only preview.
- #145 Remove zod-to-json-schema. Remove basic-ftp and the test-ftp endpoint.
- #15 A pause lifts itself after 24 h.
- #37 Prune runs and logs after 90 days, configurable.
- #46 Undo copy before a workflow overwrites a file.
- #50 Include dot-files by default; rename the option.
- #89/#94/#93 Keep the existing service account; check subfolders recursively.
- #96 Config restore leaves the backup ledger alone.
- #99 `integrity_check` at start; offer the last snapshot on failure.
- #115/#122 Uninstall copies data to `%ProgramData%\SyncVault-backup`, admin-only, secrets stripped.
- #12/#113/#114 Drop the portable build.
- #185 Shutdown probe takes at most 5 s.
- #194 Refuse to start on a newer DB schema.
- #203 Remove the companion code.

## Separate branches after this release (each needs a Windows VM build test)

- #38 Electron 42 EOL: move to Electron 45; #140 better-sqlite3 13 goes with it.
- #138 keytar is archived: safeStorage (app) and @napi-rs/keyring (service), with migration.
- #139 node-windows/WinSW 2015: move to WinSW 2.x.

## Order of work

1. Fix workflow 3 ends.
2. Fix the follow-ups in `followups.md`.
3. Implement the in-release decisions above.
4. `npm run ci:local`.
5. Review 3 (same lenses), fix everything down to low severity.
6. `npm run ci:local`, release build, VM gates, release.

## Review 3 owner-decision items (2026-11-13, decided per "accept recommendations")

- R3 #1: Refuse pairing while the service runs as LocalSystem (409 `harden-first`, CLI refuses with a clear text). Also close the photo/undo TOCTOU as far as possible.
- R3 #6: "Bedingtes Löschen" uses AND semantics. A value of 0 or less means "not set". The regex is case-insensitive on Windows. Undo copy before deletion.
- R3 #27: No in-app install on Linux (.deb/AppImage). The app reports the update and opens the download page.
- R3 #36: Service mode does not support the user's network drives. The texts say so plainly and recommend app mode (no service) for a NAS destination.
- R3 #41: A desktop notification for a failed or warned run, at most one per job until it succeeds again. No replay of old failures at start.
- R3 #54: Service mode: language and theme are per user (startup-prefs). The language of mails is a separate setting for the whole service.
- R3 #62: Vet the ancestors of the data dir before any privileged ACL write.
