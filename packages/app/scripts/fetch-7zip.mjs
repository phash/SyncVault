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
  return createHash('sha256').update(await fsp.readFile(filePath)).digest('hex');
}

async function main() {
  if (process.env.SKIP_7ZIP_FETCH === '1') {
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
  // The archive holds 7za.exe; extract it with the host 7-Zip.
  const { execFileSync } = await import('node:child_process');
  const tmpArchive = path.join(OUT_DIR, 'extra.7z');
  await fsp.writeFile(tmpArchive, bytes);
  try {
    execFileSync('7z', ['e', '-y', `-o${OUT_DIR}`, tmpArchive, '7za.exe'], { stdio: 'inherit' });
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
