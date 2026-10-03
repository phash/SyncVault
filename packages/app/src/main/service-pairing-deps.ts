// ---------------------------------------------------------------------------
// SyncVault — production wiring for service-pairing.ts
// ---------------------------------------------------------------------------
// Kept apart from the decision logic so that logic stays testable without
// Electron, DPAPI or a UAC prompt.
// ---------------------------------------------------------------------------

import path from 'node:path';
import { readFile, writeFile, unlink, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { app, safeStorage } from 'electron';
import type { PairingDeps, StoredClient } from './service-pairing.js';
import { parseWhoamiSid } from './service-pairing.js';
import { grantAsOwner, regrantOwnedJobFolders } from './service-folder-access.js';

/** `%SystemRoot%\System32\<name>` — never resolved through the current dir. */
function system32(name: string): string {
  const root = process.env['SystemRoot'] ?? 'C:\\Windows';
  return path.win32.join(root, 'System32', name);
}

function run(file: string, args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 10 * 60_000 }, (err, stdout) => {
      const code =
        err === null
          ? 0
          : typeof (err as { code?: unknown }).code === 'number'
            ? Number((err as { code: number }).code)
            : 1;
      resolve({ code, stdout: String(stdout) });
    });
  });
}

/** Encrypted with DPAPI (safeStorage) under the user's profile. */
function storePath(): string {
  return path.join(app.getPath('userData'), 'service-client.bin');
}

export async function createPairingDeps(): Promise<PairingDeps> {
  const service = await import('@syncvault/service');
  return {
    fetch,
    verify: (baseUrl, clientId, token) => service.verifyServiceIdentity(baseUrl, clientId, token),
    parseRecord: (raw) => service.parsePairingRecord(raw),

    readStoredClient: async (): Promise<StoredClient | null> => {
      if (!safeStorage.isEncryptionAvailable()) return null;
      try {
        const decrypted = safeStorage.decryptString(await readFile(storePath()));
        const parsed: unknown = JSON.parse(decrypted);
        if (parsed === null || typeof parsed !== 'object') return null;
        const v = parsed as Record<string, unknown>;
        return typeof v['clientId'] === 'string' && typeof v['token'] === 'string'
          ? { clientId: v['clientId'], token: v['token'] }
          : null;
      } catch {
        return null;
      }
    },
    // Never written in plaintext: without encryption the token lives in
    // memory for this session only, and the next start pairs again.
    storeClient: async (client) => {
      if (!safeStorage.isEncryptionAvailable()) return;
      await writeFile(storePath(), safeStorage.encryptString(JSON.stringify(client)), {
        mode: 0o600,
      });
    },
    forgetStoredClient: async () => {
      await rm(storePath(), { force: true });
    },

    currentUserSid: async () => {
      if (process.platform !== 'win32') return null;
      const { code, stdout } = await run(system32('whoami.exe'), ['/user', '/fo', 'csv', '/nh']);
      return code === 0 ? parseWhoamiSid(stdout) : null;
    },
    readHandover: async (sid) => {
      try {
        return await readFile(service.pairingFilePath(sid), 'utf8');
      } catch {
        return null;
      }
    },
    deleteHandover: async (sid) => {
      await unlink(service.pairingFilePath(sid)).catch(() => undefined);
    },

    runElevatedPair: (sid) => runElevatedCli(['service', 'pair', '--user-sid', sid]),
  };
}

/**
 * Run `syncvault <args>` elevated: `Start-Process -Verb RunAs` shows the UAC
 * prompt (consent, or an administrator's credentials for a standard user).
 * -Wait + -PassThru carry the elevated process's exit code back; a declined
 * prompt throws, which PowerShell turns into a non-zero exit.
 *
 * Start-Process joins -ArgumentList with plain spaces, so every argument is
 * wrapped in double quotes here (a Windows path cannot contain one) — a
 * folder like `C:\Meine Fotos` must arrive as ONE argument.
 */
export async function runElevatedCli(args: readonly string[]): Promise<number> {
  for (const arg of args) {
    if (arg.includes('"')) throw new Error('argument contains a double quote');
  }
  const shim = path.join(path.dirname(process.execPath), 'syncvault.cmd');
  const quote = (s: string): string => `'${s.replace(/'/g, "''")}'`;
  const argumentLine = args.map((a) => `"${a}"`).join(' ');
  const script =
    `$p = Start-Process -FilePath ${quote(shim)} -ArgumentList ${quote(argumentLine)} ` +
    `-Verb RunAs -Wait -PassThru -WindowStyle Hidden; exit $p.ExitCode`;
  const { code } = await run(system32('WindowsPowerShell\\v1.0\\powershell.exe'), [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    script,
  ]);
  return code;
}

async function runCode(file: string, args: string[]): Promise<number> {
  return (await run(file, args)).code;
}

/**
 * SEC-6: grant the service account access — first as the folder's owner
 * (no UAC), then elevated for what this user does not own. The elevated CLI
 * refuses user-owned trees itself, so nothing falls through unsafely.
 */
export async function grantServiceAccess(folders: readonly string[]): Promise<number> {
  const service = await import('@syncvault/service');
  const remaining = await grantAsOwner(folders, {
    icacls: system32('icacls.exe'),
    run: runCode,
    grantArgs: (f) => service.grantServiceAccessArgs(f, service.serviceSid()),
  });
  return remaining.length === 0 ? 0 : runElevatedCli(['service', 'grant', ...remaining]);
}

/**
 * After connecting to the service: silently grant the user's own job
 * folders the service cannot reach (see regrantOwnedJobFolders). Best
 * effort — a folder left unreachable makes its job fail loudly, and the
 * folder notice in the builder offers the elevated grant.
 */
export async function regrantAfterConnect(baseUrl: string, token: string): Promise<string[]> {
  if (process.platform !== 'win32') return [];
  const service = await import('@syncvault/service');
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  return regrantOwnedJobFolders({
    icacls: system32('icacls.exe'),
    run: runCode,
    grantArgs: (f) => service.grantServiceAccessArgs(f, service.serviceSid()),
    collectFolders: (sources) => service.collectConfiguredFolders(sources),
    getJson: async (p) => {
      try {
        const res = await fetch(`${baseUrl}${p}`, { headers, redirect: 'error' });
        return res.ok ? ((await res.json()) as unknown) : null;
      } catch {
        return null;
      }
    },
    checkAccess: async (folder) => {
      try {
        const res = await fetch(`${baseUrl}/api/settings/allowed-roots/check`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ path: folder }),
          redirect: 'error',
        });
        if (!res.ok) return null;
        const body = (await res.json()) as { data?: { access?: unknown } };
        return typeof body.data?.access === 'string' ? body.data.access : null;
      } catch {
        return null;
      }
    },
  });
}
