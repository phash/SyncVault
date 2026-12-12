// ---------------------------------------------------------------------------
// SyncVault — bake the mrd-report-1 report key into the build (predist)
// ---------------------------------------------------------------------------
// The error report goes to the central MRD report intake with a per-product
// key `mrk_syncvault_…`. The key is no secret (it ships in the binary and only
// allows POST /v1/reports for SyncVault) but it is not checked in either.
// Source: env SYNCVAULT_REPORT_KEY, else ~/.config/syncvault/report-key.
// Target: dist/report-config.json (read by src/main/mrd-report/config.ts).
// No key = the build stops: a release without one cannot send a report.
// SYNCVAULT_REPORT_KEY_OPTIONAL=1 allows it for local test packages.
// The key is never printed.
// ---------------------------------------------------------------------------

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const KEY_RE = /^mrk_syncvault_[A-Za-z0-9_-]{16,128}$/;

function readKeyFile(homeDir) {
  const file = join(homeDir, '.config', 'syncvault', 'report-key');
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

export function writeReportConfig({ env, homeDir, outFile }) {
  const fromEnv = (env.SYNCVAULT_REPORT_KEY ?? '').trim();
  const key = fromEnv !== '' ? fromEnv : readKeyFile(homeDir);
  const source = fromEnv !== '' ? 'env' : key !== '' ? 'file' : null;

  if (source === null) {
    if (env.SYNCVAULT_REPORT_KEY_OPTIONAL === '1') {
      if (existsSync(outFile)) rmSync(outFile);
      return { written: false, source: null };
    }
    throw new Error(
      'No report key: set SYNCVAULT_REPORT_KEY or write it to ~/.config/syncvault/report-key ' +
        '(SYNCVAULT_REPORT_KEY_OPTIONAL=1 builds a package that cannot send reports).',
    );
  }
  if (!KEY_RE.test(key)) {
    throw new Error(
      `The ${source === 'env' ? 'SYNCVAULT_REPORT_KEY' : 'report-key file'} is not a SyncVault report key (mrk_syncvault_…).`,
    );
  }
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify({ key })}\n`, 'utf8');
  return { written: true, source };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
  try {
    const r = writeReportConfig({
      env: process.env,
      homeDir: homedir(),
      outFile: join(appDir, 'dist', 'report-config.json'),
    });
    console.log(
      r.written
        ? `[write-report-config] report key baked in (from ${r.source})`
        : '[write-report-config] WARNING: no report key — this package cannot send error reports',
    );
  } catch (err) {
    console.error(`[write-report-config] ${err.message}`);
    process.exit(1);
  }
}
