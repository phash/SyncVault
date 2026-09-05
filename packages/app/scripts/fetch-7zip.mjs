#!/usr/bin/env node
// ---------------------------------------------------------------------------
// SyncVault — fetch the 7-Zip standalone console binary before packaging
// ---------------------------------------------------------------------------
// The binary is NOT checked into git. It is downloaded here and verified
// against a pinned SHA-256; a mismatch fails the build rather than shipping an
// unverified executable to users.
//
// Linux/macOS builds ship no binary — findSevenZip() falls back to `7z` on
// PATH (package `p7zip-full`). A 7z job without it fails loudly; ZIP and
// tar.gz keep working with no external tool.
//
// --- Provenance of the pin below (recorded 2026-09-04) ---------------------
// The plan this script was built from pinned 7-Zip 24.09 at
// `https://www.7-zip.org/a/7z2409-extra.7z`. That URL now 404s: 7-zip.org's
// /a/ directory only keeps the CURRENT release plus one legacy release
// (23.01, kept for older-OS compatibility) — intermediate versions like
// 24.09 get removed once superseded. So this pins the version that is
// actually live on 7-zip.org today: 26.03 (2026-09-03).
//
// If you hit "download failed: HTTP 404" below, this has happened again —
// 7-zip.org has rotated the pinned version off /a/. Re-run the verification
// procedure in this comment block for whatever version is current, then
// update URL, SHA256, and SHA256_EXE together. Do not update SHA256 from a
// single download alone.
//
// 7-zip.org's own download page (download.html) does NOT publish a
// checksum next to the file — confirmed by fetching the page and its FAQ.
// This has been a known, long-standing gap in 7-Zip's official site. The
// same page DOES point at two other maintainer-controlled distribution
// channels for the identical release: GitHub (github.com/ip7z/7zip, linked
// directly from 7-zip.org/download.html as the primary download target for
// the current version) and SourceForge (sourceforge.net/projects/sevenzip,
// linked from 7-zip.org/download.html as an alternate for "any version").
//
// Verification performed before pinning SHA256 below:
//   1. Downloaded 7z2603-extra.7z directly from 7-zip.org/a/ (this URL,
//      no redirect) and computed its SHA-256 locally.
//   2. Independently downloaded the same file from GitHub's release asset
//      (github.com/ip7z/7zip/releases/download/26.03/7z2603-extra.7z) and
//      compared: byte-for-byte identical, same SHA-256.
//   3. Cross-checked against the digest GitHub's release API reports for
//      that asset (computed by GitHub at upload time — a value that existed
//      before this download and is independent of it):
//        GET https://api.github.com/repos/ip7z/7zip/releases/tags/26.03
//        asset "7z2603-extra.7z" -> digest "sha256:191894e6ac...59b8f"
//      This matches the locally computed value exactly.
// All three agree. See task-10-report.md for the full trail, including a
// parallel 24.09 cross-check against SourceForge's own published SHA-1/MD5
// (SourceForge does not compute SHA-256 for that older upload) which also
// matched byte-for-byte.
//
// What this three-way check does and does not cover: the 7-zip.org direct
// download, the separate GitHub download, and GitHub's independently-timed
// API digest are three different RETRIEVAL paths, so this defends against
// in-transit tampering, a compromised mirror, or download corruption — any
// of those would make at least one of the three disagree. It does NOT
// defend against a compromised upstream release/build pipeline: 7-zip.org's
// direct hosting and the GitHub release are both fed by the same maintainer
// upload, so a backdoored artifact pushed identically to both would still
// pass all three checks. That threat is out of scope for a client-side
// pin — it would require e.g. a maintainer-signed, independently-audited
// release process upstream, which 7-Zip does not currently offer.
//
// Caveat for future maintainers: because 7-zip.org's /a/ hosting only keeps
// the current + one legacy release, THIS EXACT URL WILL 404 AGAIN once
// 26.03 is superseded and rotated out (see the 404 note above).
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(HERE, '..', 'resources', '7zip', 'win');
const OUT_FILE = path.join(OUT_DIR, '7za.exe');

// 7-Zip 26.03 standalone console (LGPL). Pin the URL and BOTH digests below.
const URL = 'https://www.7-zip.org/a/7z2603-extra.7z';
// SHA-256 of the downloaded archive itself (7z2603-extra.7z).
const SHA256 = '191894e6acb3647ffb69ce630479ff318523b2e2b9890aa7f05c1127c2e59b8f';
// SHA-256 of 7za.exe once extracted from that archive — NOT the same value
// as SHA256 above (one is the archive, one is a file inside it). Extraction
// is deterministic (same input bytes -> same output bytes), verified by
// re-extracting independently and comparing. This is what OUT_FILE is
// checked against, both right after extraction and on every subsequent run
// that finds OUT_FILE already present — a file at OUT_FILE that doesn't
// match this digest (wrong version left over from a previous pin, a
// corrupted CI cache entry, a tampered file placed by something with local
// write access before the build) is never trusted silently.
const SHA256_EXE = 'e0b1d095d464c1051381a775a166e9650e74a95529dc4274a5adfd5515b406b0';

async function sha256Of(filePath) {
  return createHash('sha256')
    .update(await fsp.readFile(filePath))
    .digest('hex');
}

/**
 * Candidate 7-Zip extractors on the BUILD host, in preference order.
 *
 * The archive we download is a `.7z` (LZMA), so extracting it needs 7-Zip
 * itself. Windows installers MUST be built on Windows (see CLAUDE.md), and a
 * Windows build host does not usually have `7z` on PATH even when 7-Zip is
 * installed — it lands in Program Files and the installer does not add it.
 * The default install locations are therefore probed as well.
 *
 * Bare names are resolved by the OS through PATH; absolute paths only count
 * when the file is actually there.
 */
const EXTRACTOR_CANDIDATES = process.env.SYNCVAULT_7ZIP_EXTRACTOR
  ? // Explicit build-host override. Deliberately the ONLY candidate when set:
    // an override that does not work must fail loudly rather than quietly
    // fall through to something else on PATH.
    [process.env.SYNCVAULT_7ZIP_EXTRACTOR]
  : process.platform === 'win32'
    ? ['7z', '7za', 'C:\\Program Files\\7-Zip\\7z.exe', 'C:\\Program Files (x86)\\7-Zip\\7z.exe']
    : ['7z', '7za', '7zz'];

/**
 * Last-resort fallback, tried only after every candidate in
 * EXTRACTOR_CANDIDATES has come up empty: `app-builder-lib` (already in this
 * repo's dependency tree, pulled in transitively by `electron-builder`) ships
 * a checksum-pinned, per-platform `7za` that it downloads for its own
 * packaging use — see `getPath7za()` in
 * `node_modules/app-builder-lib/out/toolsets/7zip.js`. Reusing it means the
 * build needs NOTHING pre-installed on the host: no `7z` on PATH, no
 * Program Files install, nothing.
 *
 * This is a deep import into a dependency's compiled `out/` directory (not
 * its public entry point), which is fragile across `app-builder-lib` major
 * versions — the file could move or the export could be renamed on an
 * upgrade. That risk is acceptable ONLY because this script is build-time
 * tooling that never ships in the product: if the deep import breaks, this
 * function just contributes nothing and findExtractor() falls through to
 * the same loud, actionable failure it always had. Never reuse this deep
 * import from code that ships to users.
 *
 * `getPath7za()` returns a path, possibly via a promise, and may download
 * app-builder-lib's own archive on a cold cache — both are handled here, and
 * any failure (missing module, renamed export, network error on the cold
 * download, a binary that doesn't actually run) is swallowed into a `null`
 * return rather than throwing, so a network hiccup on this fallback never
 * turns into a confusing stack trace; findExtractor()'s own throw below is
 * the one error path the caller sees.
 */
async function tryAppBuilderLib7za(execFileSync) {
  let mod;
  try {
    mod = await import('app-builder-lib/out/toolsets/7zip.js');
  } catch {
    return null; // not installed, or the deep path moved upstream
  }
  const getPath7za = mod?.getPath7za;
  if (typeof getPath7za !== 'function') {
    return null; // export renamed/removed upstream
  }
  let resolvedPath;
  try {
    resolvedPath = await getPath7za();
  } catch (err) {
    console.warn(
      '[fetch-7zip] app-builder-lib bundled-7za fallback failed ' +
        `(${err && err.message ? err.message : err}) — falling through`,
    );
    return null;
  }
  if (typeof resolvedPath !== 'string' || resolvedPath.length === 0) {
    return null;
  }
  try {
    execFileSync(resolvedPath, ['i'], { stdio: 'ignore' });
    return resolvedPath;
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'EACCES')) {
      return null;
    }
    // Spawned fine, just exited non-zero — that is a working binary.
    return resolvedPath;
  }
}

/**
 * Find a working extractor, or throw an error that names what to install.
 *
 * Detected UP FRONT, before the download: without this the build died with a
 * bare `spawnSync 7z ENOENT` in the middle of `predist`, after a 3 MB
 * download, with nothing in the message saying what was missing or how to fix
 * it. `7z` with no arguments prints the banner and exits non-zero on some
 * builds, so presence is probed rather than the exit code — anything other
 * than a spawn failure means the executable is there.
 */
async function findExtractor(execFileSync) {
  const tried = [];
  for (const candidate of EXTRACTOR_CANDIDATES) {
    if (path.isAbsolute(candidate) && !fs.existsSync(candidate)) {
      tried.push(`${candidate} (not present)`);
      continue;
    }
    try {
      execFileSync(candidate, ['i'], { stdio: 'ignore' });
      return candidate;
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'EACCES')) {
        tried.push(`${candidate} (${err.code})`);
        continue;
      }
      // Spawned fine, just exited non-zero — that is a working binary.
      return candidate;
    }
  }

  // Nothing on the host — try the bundled fallback before giving up.
  const fallback = await tryAppBuilderLib7za(execFileSync);
  if (fallback) {
    return fallback;
  }
  tried.push('app-builder-lib bundled 7za (unavailable)');

  throw new Error(
    'no 7-Zip extractor found on this build host, so the downloaded ' +
      '.7z archive cannot be unpacked, and the app-builder-lib bundled-7za ' +
      'fallback did not work either.\n' +
      `  tried: ${tried.join(', ')}\n` +
      '  install one of:\n' +
      '    Windows : winget install 7zip.7zip   (or choco install 7zip)\n' +
      '    Debian  : sudo apt install p7zip-full\n' +
      '    macOS   : brew install sevenzip\n' +
      '  then re-run the build. To build without the bundled binary (7z ' +
      'Sicherungen will then fail on user machines without 7-Zip), set ' +
      'SKIP_7ZIP_FETCH=1.',
  );
}

async function main() {
  if (process.env.SKIP_7ZIP_FETCH === '1') {
    // L11: the skip used to return HERE, before the digest gate below — so a
    // `7za.exe` already sitting at OUT_FILE (left by a previous build with a
    // different version pin, restored from a CI cache, or planted by anything
    // with local write access) was packaged into the installer and SIGNED
    // without ever being verified. The skip is about not DOWNLOADING; it was
    // never meant to be about not checking.
    //
    // Every other path in this script is fail-closed, and so is this one now:
    // a file that does not match the pin is deleted rather than shipped. Not
    // a hard failure, because the whole point of the flag is to build without
    // the binary — but the operator is told plainly what was removed and what
    // it costs.
    if (fs.existsSync(OUT_FILE)) {
      const digest = await sha256Of(OUT_FILE);
      if (digest === SHA256_EXE) {
        console.log(
          `[fetch-7zip] skipped via SKIP_7ZIP_FETCH=1 — existing binary matches the pin ` +
            `(sha256 ${digest.slice(0, 12)}…)`,
        );
        return;
      }
      console.warn(
        `[fetch-7zip] SKIP_7ZIP_FETCH=1, but ${OUT_FILE} does NOT match the pinned digest ` +
          `(got ${digest.slice(0, 12)}…, expected ${SHA256_EXE.slice(0, 12)}…). ` +
          'Deleting it rather than packaging an unverified executable. The installer will ' +
          'ship without a bundled 7-Zip, so 7z Sicherungen will fail on user machines that ' +
          'do not have 7-Zip installed.',
      );
      await fsp.rm(OUT_FILE, { force: true });
      return;
    }
    console.log('[fetch-7zip] skipped via SKIP_7ZIP_FETCH=1');
    return;
  }

  if (fs.existsSync(OUT_FILE)) {
    const digest = await sha256Of(OUT_FILE);
    if (digest === SHA256_EXE) {
      console.log(`[fetch-7zip] already present and verified (sha256 ${digest.slice(0, 12)}…)`);
      return;
    }
    // Do NOT trust an unverified file at OUT_FILE — this is the exact
    // outcome the pin exists to prevent. Re-fetch rather than hard-fail:
    // the re-downloaded bytes go through the identical SHA-256 gate below
    // as a first-time fetch, so nothing unverified is ever used regardless
    // of *why* the cache didn't match. That keeps the common, benign case
    // (a stale binary left over from a previous version pin) self-healing
    // without operator intervention, while giving the same integrity
    // guarantee as a hard failure would: if the re-fetch also doesn't
    // verify, main() still throws and exits non-zero below.
    console.warn(
      `[fetch-7zip] ${OUT_FILE} exists but does not match the pinned digest ` +
        `(got ${digest.slice(0, 12)}…, expected ${SHA256_EXE.slice(0, 12)}…) — ` +
        're-fetching from source rather than trusting it',
    );
    await fsp.rm(OUT_FILE, { force: true });
  }

  if (SHA256 === 'REPLACE_WITH_VERIFIED_DIGEST' || SHA256_EXE === 'REPLACE_WITH_VERIFIED_DIGEST') {
    throw new Error(
      'SHA256 pin not set. Download the archive, compute its checksum, and ' +
        'cross-check it against an independently published value before ' +
        'setting SHA256 — see the provenance comment at the top of this file.',
    );
  }

  // Before the download, not after: a missing extractor is a build-host
  // problem and there is no point spending 3 MB to discover it.
  const { execFileSync } = await import('node:child_process');
  const extractor = await findExtractor(execFileSync);
  console.log(`[fetch-7zip] using extractor: ${extractor}`);

  console.log(`[fetch-7zip] downloading ${URL}`);
  const response = await fetch(URL, { redirect: 'error' });
  if (!response.ok) {
    throw new Error(
      `download failed: HTTP ${response.status} for ${URL}. A 404 here usually ` +
        'means 7-zip.org rotated this version off /a/ — see the "If you hit ' +
        '404" note in the provenance comment at the top of this file.',
    );
  }
  const bytes = Buffer.from(await response.arrayBuffer());

  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== SHA256) {
    throw new Error(`sha256 mismatch: expected ${SHA256}, got ${digest}`);
  }

  await fsp.mkdir(OUT_DIR, { recursive: true });
  // The archive holds 7za.exe; extract it with the host 7-Zip found above.
  const tmpArchive = path.join(OUT_DIR, 'extra.7z');
  await fsp.writeFile(tmpArchive, bytes);
  try {
    execFileSync(extractor, ['e', '-y', `-o${OUT_DIR}`, tmpArchive, '7za.exe'], {
      stdio: 'inherit',
    });
  } finally {
    // Never leave the intermediate archive behind, extraction failure or not.
    await fsp.rm(tmpArchive, { force: true });
  }

  // Defense in depth: verify what actually landed at OUT_FILE, not just the
  // archive it came from — catches a corrupted extraction or an `7z`
  // version that behaves differently, and is what protects the next run's
  // "already present" fast path above.
  const exeDigest = await sha256Of(OUT_FILE);
  if (exeDigest !== SHA256_EXE) {
    await fsp.rm(OUT_FILE, { force: true });
    throw new Error(`extracted 7za.exe sha256 mismatch: expected ${SHA256_EXE}, got ${exeDigest}`);
  }

  console.log(`[fetch-7zip] wrote ${OUT_FILE}`);
}

main().catch((err) => {
  console.error('[fetch-7zip]', err.message);
  process.exit(1);
});
