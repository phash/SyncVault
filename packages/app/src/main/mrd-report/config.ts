// ---------------------------------------------------------------------------
// mrd-report-1 credentials: the report key and the install id.
// ---------------------------------------------------------------------------
// The report key (`mrk_syncvault_…`) is not a secret — it ships in the binary
// and allows only `POST /v1/reports` for SyncVault — but it is not checked in
// either: `scripts/write-report-config.mjs` writes it into
// `dist/report-config.json` at build time (env `SYNCVAULT_REPORT_KEY`, else
// `~/.config/syncvault/report-key`). Without it the app cannot send and offers
// "Als Datei speichern" only. Never log the key.
// ---------------------------------------------------------------------------
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const REPORT_CONFIG_FILE = 'report-config.json';

const KEY_RE = /^mrk_syncvault_[A-Za-z0-9_-]{16,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function validKey(v: unknown): string | null {
  return typeof v === 'string' && KEY_RE.test(v.trim()) ? v.trim() : null;
}

export function resolveReportCredential(input: {
  isPackaged: boolean;
  env: Readonly<Record<string, string | undefined>>;
  configFile: string;
}): string | null {
  if (!input.isPackaged) {
    const fromEnv = validKey(input.env['SYNCVAULT_REPORT_KEY']);
    if (fromEnv !== null) return fromEnv;
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(input.configFile, 'utf8'));
    return typeof parsed === 'object' && parsed !== null
      ? validKey((parsed as Record<string, unknown>)['key'])
      : null;
  } catch {
    return null;
  }
}

/**
 * The installation's report id (§6): a UUIDv4 made once and kept in
 * `file`. If it cannot be stored, this one report still gets an id.
 */
export async function loadInstallId(file: string): Promise<string> {
  try {
    const stored = (await fs.promises.readFile(file, 'utf8')).trim().toLowerCase();
    if (UUID_RE.test(stored)) return stored;
  } catch {
    /* missing or unreadable: make one */
  }
  const id = randomUUID();
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, `${id}\n`, 'utf8');
  } catch {
    /* not stored: the next report gets a new id — accepted by the protocol */
  }
  return id;
}
