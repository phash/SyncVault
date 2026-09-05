# Third-Party Licences

Third-party binaries and code SyncVault bundles or ships that are not
covered by the standard npm `package.json` dependency tree (those are
covered by each package's own `node_modules/*/LICENSE` and by
`npm audit` / `npm run ci:local:security`). Entries below are for
things fetched, vendored, or bundled outside of npm.

## 7-Zip (standalone console, `7za.exe`)

- **License:** GNU LGPL v2.1+ for most of the code, with some files
  under the BSD 3-clause and BSD 2-clause licenses. The `.7z`
  compression format/algorithm itself is public domain.
- **Copyright:** (C) 1999–2026 Igor Pavlov.
- **Upstream:** [7-zip.org](https://www.7-zip.org/) /
  [github.com/ip7z/7zip](https://github.com/ip7z/7zip)
- **How it's used:** `packages/app/scripts/fetch-7zip.mjs` downloads
  the "7-Zip Extra" standalone console archive at build time
  (Windows only), verifies its SHA-256 against a pinned digest, and
  extracts `7za.exe` into `packages/app/resources/7zip/win/`. It is
  never committed to git (see
  `packages/app/resources/7zip/.gitignore`) and is not bundled for
  Linux/macOS — those platforms fall back to `7z` on `PATH`
  (Debian package `p7zip-full`).
  `packages/core/src/workflow/operations/sevenzip.ts` (`findSevenZip()`)
  is the only code that spawns the binary.
- **Full licence text:** the upstream `License.txt` (from the "7-Zip
  Extra" package) is checked into
  [`packages/app/resources/7zip/License.txt`](../packages/app/resources/7zip/License.txt).
