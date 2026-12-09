// ---------------------------------------------------------------------------
// SyncVault — production wiring for service-pairing.ts
// ---------------------------------------------------------------------------
// Kept apart from the decision logic so that logic stays testable without
// Electron, DPAPI or a UAC prompt.
// ---------------------------------------------------------------------------

import path from 'node:path';
import { readFile, writeFile, appendFile, unlink, rm, stat, realpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { app, safeStorage } from 'electron';
import type { PairingDeps, StoredClient } from './service-pairing.js';
import { parseWhoamiSid, readAdminOwnedHandover } from './service-pairing.js';
import {
  findUnreachableJobFolders,
  grantAsOwner,
  grantRights,
  grantRightOf,
  elevatedGrantCalls,
  type GrantRequest,
  type RightOf,
} from './service-folder-access.js';
import { verifiedServiceToken } from './service-identity.js';
import { hardeningOffer, hardeningStatus, type HardeningStatus } from './service-hardening.js';
import { getEmbeddedAuthToken } from './auth-state.js';
import { SERVICE_BASE_URL } from '../shared/service-endpoint.js';

/** `%SystemRoot%\System32\<name>` — never resolved through the current dir. */
function system32(name: string): string {
  const root = process.env['SystemRoot'] ?? 'C:\\Windows';
  return path.win32.join(root, 'System32', name);
}

/** A UAC prompt or a recursive grant waits for a person or a large tree. */
const LONG_COMMAND_TIMEOUT_MS = 10 * 60_000;
/** sc.exe / whoami.exe answer at once; the app's start waits for them. */
export const QUICK_COMMAND_TIMEOUT_MS = 15_000;
/** A read-only PowerShell call (cold start on a busy server included). */
const POWERSHELL_READ_TIMEOUT_MS = 30_000;
/** One request to the service on 127.0.0.1. */
const SERVICE_REQUEST_TIMEOUT_MS = 10_000;

function run(
  file: string,
  args: string[],
  extraEnv: Record<string, string> = {},
  timeoutMs: number = LONG_COMMAND_TIMEOUT_MS,
): Promise<{ code: number; stdout: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const env = { ...process.env, ...extraEnv };
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, env }, (err, stdout) => {
      const code =
        err === null
          ? 0
          : typeof (err as { code?: unknown }).code === 'number'
            ? Number((err as { code: number }).code)
            : 1;
      // execFile kills the child when its timeout expires and says so.
      const timedOut = err !== null && (err as { killed?: unknown }).killed === true;
      resolve({ code, stdout: String(stdout), timedOut });
    });
  });
}

/** Encrypted with DPAPI (safeStorage) under the user's profile. */
function storePath(): string {
  return path.join(app.getPath('userData'), 'service-client.bin');
}

/**
 * A stored token the app cannot read is logged to service-error.log — once
 * per file and reason per process (the link supervisor asks on every retry).
 * Never the token, never decrypted text: only the stage and the error kind.
 */
const loggedStoreProblems = new Set<string>();
async function logStoreProblem(reason: string): Promise<void> {
  const key = `${storePath()}|${reason}`;
  if (loggedStoreProblems.has(key)) return;
  loggedStoreProblems.add(key);
  const line = `[${new Date().toISOString()}] Stored service client token (service-client.bin) not usable, pairing needed again: ${reason}\n`;
  await appendFile(path.join(app.getPath('userData'), 'service-error.log'), line).catch(
    () => undefined,
  );
}

function errorKind(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    return typeof code === 'string' ? `${err.name} ${code}` : err.name;
  }
  return typeof err;
}

/**
 * Review 2026-11-12 #21: the user's SID does not change while the process
 * lives. Cached across connects (createPairingDeps runs on every one); only
 * a real answer is kept, so a whoami that failed once is asked again.
 */
let cachedUserSid: string | null = null;

/** True only when `file` certainly does not exist (a denied stat is unknown). */
async function certainlyMissing(file: string): Promise<boolean> {
  try {
    await stat(file);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

export async function createPairingDeps(): Promise<PairingDeps> {
  const service = await import('@syncvault/service/client');
  return {
    fetch,
    verify: (baseUrl, clientId, token) => service.verifyServiceIdentity(baseUrl, clientId, token),
    parseRecord: (raw) => service.parsePairingRecord(raw),

    // The synchronous safeStorage API on purpose: the 0.12.0 VM gate showed
    // the async decrypt (Electron 44) cannot read the blobs 0.11.2 wrote with
    // the sync one, and every paired user had to pair again. The switch waits
    // for WP13 (Electron 45) and needs a fallback to the sync decrypt.
    readStoredClient: async (): Promise<StoredClient | null> => {
      if (!safeStorage.isEncryptionAvailable()) return null;
      let blob: Buffer;
      try {
        blob = await readFile(storePath());
      } catch (err) {
        // Never paired: no file, nothing to report.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          await logStoreProblem(`read failed (${errorKind(err)})`);
        }
        return null;
      }
      let decrypted: string;
      try {
        decrypted = safeStorage.decryptString(blob);
      } catch (err) {
        // Electron's message names the failure, never the ciphertext.
        const message = err instanceof Error ? err.message : String(err);
        await logStoreProblem(`decrypt failed (${message})`);
        return null;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(decrypted);
      } catch {
        // JSON.parse quotes its input: the message is not logged.
        await logStoreProblem('decrypted content is not JSON');
        return null;
      }
      const v =
        parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
      if (typeof v['clientId'] !== 'string' || typeof v['token'] !== 'string') {
        await logStoreProblem('decrypted content has no clientId/token');
        return null;
      }
      return { clientId: v['clientId'], token: v['token'] };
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
      if (cachedUserSid !== null) return cachedUserSid;
      const { code, stdout } = await run(
        system32('whoami.exe'),
        ['/user', '/fo', 'csv', '/nh'],
        {},
        QUICK_COMMAND_TIMEOUT_MS,
      );
      const sid = code === 0 ? parseWhoamiSid(stdout) : null;
      if (sid !== null) cachedUserSid = sid;
      return sid;
    },
    // F-app: trusted only when an administrator (or the service) wrote it.
    readHandover: async (sid) => {
      let file: string;
      try {
        file = service.pairingFilePath(sid);
      } catch {
        return null;
      }
      // #21: no PowerShell for a file that is not there. Only a gate — the
      // owner and content are still read through ONE handle below; a denied
      // stat (admin-only folder) falls through to that read.
      if (await certainlyMissing(file)) return null;
      return readAdminOwnedHandover(file, {
        readOwnedFile: async (target) => {
          // The path travels as an environment variable, never as script text.
          const { code, stdout } = await run(
            system32('WindowsPowerShell\\v1.0\\powershell.exe'),
            ['-NoProfile', '-NonInteractive', '-Command', service.ownedFileReadScript()],
            { [service.ACL_TARGET_ENV]: target },
            POWERSHELL_READ_TIMEOUT_MS,
          );
          return code === 0 ? service.parseOwnedFileRead(stdout) : null;
        },
      });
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
 * folder like `C:\Meine Fotos` must arrive as ONE argument. See
 * elevatedArgumentLine for the backslashes.
 */
export async function runElevatedCli(args: readonly string[]): Promise<number> {
  assertSafeElevatedArgs(args);
  const shim = path.join(path.dirname(process.execPath), 'syncvault.cmd');
  const argumentLine = elevatedArgumentLine(args);
  // No value is ever spliced into the PowerShell source: the shim path and
  // the argument line travel as environment variables, so no quote character
  // in a folder name can end a literal (security review 2026-10-03).
  // A declined UAC prompt makes Start-Process throw a NON-terminating error:
  // without Stop + catch the script went on to `exit $p.ExitCode` with
  // $p = $null — exit 0, so a refused grant or pairing read as success.
  // Review 2026-11-12 #149: through cmd.exe /d — the elevated cmd.exe would
  // otherwise run the user's Command Processor AutoRun with admin rights.
  // /s strips exactly the outer quote pair, so the line cmd hands the shim
  // is `"<shim>" <args>` as before. The quote is [char]34: a literal `"` in
  // the -Command argument would depend on how powershell.exe re-parses its
  // command line.
  const script =
    "$ErrorActionPreference = 'Stop'; $q = [char]34; try { " +
    "$p = Start-Process -FilePath $env:SV_CMD -ArgumentList ('/d /s /c ' + $q + $q + $env:SV_SHIM + $q + ' ' + $env:SV_ARGS + $q) " +
    '-Verb RunAs -Wait -PassThru -WindowStyle Hidden; exit $p.ExitCode ' +
    '} catch { exit 1223 }';
  // Review 2026-11-12 #59: no timeout (0). Killing this unelevated waiter
  // never stops the elevated child — after 10 minutes the app reported a
  // failure while `service reconfigure` went on switching the service. The
  // person at the UAC prompt and the elevated process own the duration.
  const { code } = await run(
    system32('WindowsPowerShell\\v1.0\\powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { SV_CMD: system32('cmd.exe'), SV_SHIM: shim, SV_ARGS: argumentLine },
    0,
  );
  return code;
}

/**
 * F5: quote each argument by the MSVC command-line rules the shim's node.exe
 * parses with. A run of backslashes is literal EXCEPT before a `"`, where it
 * is halved — so `"E:\"` used to escape its own closing quote, and the drive
 * root swallowed the next folder. Backslashes before the closing quote (and
 * before an embedded quote, which assertSafeElevatedArgs refuses anyway) are
 * doubled.
 */
export function elevatedArgumentLine(args: readonly string[]): string {
  return args
    .map((arg) => {
      let out = '"';
      let backslashes = 0;
      for (const ch of arg) {
        if (ch === '\\') {
          backslashes++;
          continue;
        }
        out += ch === '"' ? '\\'.repeat(backslashes * 2 + 1) + '"' : '\\'.repeat(backslashes) + ch;
        backslashes = 0;
      }
      return out + '\\'.repeat(backslashes * 2) + '"';
    })
    .join(' ');
}

/**
 * Review 2026-11-12 #80: true when `folder` lies on a drive letter mapped to
 * a share in this user's session (`net use M: \\nas\x`). Such a drive does
 * not exist for the service. The drive root's real path is the share then —
 * asked asynchronously, so a sleeping NAS never blocks the main thread.
 */
export async function isMappedNetworkDrive(
  folder: string,
  resolve: (p: string) => Promise<string> = realpath,
): Promise<boolean> {
  const drive = /^([A-Za-z]):[\\/]/.exec(folder)?.[1];
  if (drive === undefined) return false;
  try {
    return /^(\\\\|\/\/)/.test(await resolve(`${drive}:\\`));
  } catch {
    return false;
  }
}

/** Thrown for an argument the elevated cmd.exe hop cannot carry safely. */
export class UnsafeElevatedArgumentError extends Error {
  constructor(readonly argument: string) {
    super('argument cannot be passed to an elevated command safely');
    this.name = 'UnsafeElevatedArgumentError';
  }
}

/**
 * The elevated hop goes through `syncvault.cmd`, i.e. cmd.exe. Inside the
 * double quotes added above, `& | < > ^` are literal and the shim enables no
 * delayed expansion (`!` is literal), but cmd still expands `%VAR%` while
 * parsing — a folder named `%ProgramData%` would arrive as a different path
 * — and a `"` would end the quoting. Neither can occur in a path we want to
 * hand an administrator's prompt, so both are refused (a Windows path cannot
 * contain `"` anyway).
 */
export function assertSafeElevatedArgs(args: readonly string[]): void {
  for (const arg of args) {
    if (/["%`$'\u2018\u2019\u201A\u201B]/.test(arg) || /[\r\n\0]/.test(arg)) {
      throw new UnsafeElevatedArgumentError(arg);
    }
  }
}

async function runCode(file: string, args: string[]): Promise<number> {
  return (await run(file, args)).code;
}

/** The shared role table from @syncvault/service (field feedback 2026-12 #8). */
function serviceRightOf(service: typeof import('@syncvault/service/client')): RightOf {
  return (sources) => {
    const rights = service.folderRights(sources);
    return (folder) => service.rightFor(folder, rights);
  };
}

/** GET a service API path with the current token; null on any failure. */
async function serviceGetJson(baseUrl: string, p: string): Promise<unknown> {
  const token = await currentServiceToken(baseUrl);
  if (token === null) return null;
  try {
    const res = await fetch(`${baseUrl}${p}`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(SERVICE_REQUEST_TIMEOUT_MS),
    });
    return res.ok ? ((await res.json()) as unknown) : null;
  } catch {
    return null;
  }
}

/**
 * SEC-6: grant the service account access — first as the folder's owner
 * (no UAC), then elevated for what this user does not own. The elevated CLI
 * refuses user-owned trees itself, so nothing falls through unsafely.
 * Field feedback 2026-12 #8: the right follows the folder's role in the
 * service's jobs (RX for a folder they only read); the elevated CLI derives
 * the same from the service database.
 */
export async function grantServiceAccess(
  requests: readonly GrantRequest[],
  baseUrl: string = SERVICE_BASE_URL,
): Promise<number> {
  const service = await import('@syncvault/service/client');
  const roleOf = await grantRights({
    getJson: (p) => serviceGetJson(baseUrl, p),
    rightOf: serviceRightOf(service),
  });
  // Review B1: max(role, need) — a destination the jobs do not name still
  // needs Modify. RX is additive, so it never strips a Modify already there.
  const rightOf = grantRightOf(requests, roleOf);
  const remaining = await grantAsOwner(
    requests.map((r) => r.path),
    {
      icacls: system32('icacls.exe'),
      run: runCode,
      grantArgs: (f) => service.grantServiceAccessArgs(f, service.serviceSid(), rightOf(f)),
    },
  );
  for (const args of elevatedGrantCalls(remaining, requests)) {
    const code = await runElevatedCli(args);
    if (code !== 0) return code;
  }
  return 0;
}

/**
 * After connecting to the service: the job folders it cannot reach, for the
 * renderer to show and the user to grant explicitly (see
 * findUnreachableJobFolders for why nothing is granted silently).
 *
 * Review 2026-11-12 #26: the token is asked for on EVERY request, never
 * captured once. A scan over many slow folders outlives the verification;
 * after a lost connection the token is released again only on `verified`,
 * and a withheld token ends the scan instead of going on to the next folder.
 */
/**
 * Only a scan that ran to completion has an answer: a withheld token ends it
 * with this error, and the callers (`.catch`) keep the list they have — a
 * partial (or empty) one would clear or shrink the notice.
 */
export class FolderScanWithheldError extends Error {
  constructor() {
    super('The folder scan stopped: the service token was withheld');
    this.name = 'FolderScanWithheldError';
  }
}

export async function findUnreachableAfterConnect(baseUrl: string): Promise<string[]> {
  if (process.platform !== 'win32') return [];
  const service = await import('@syncvault/service/client');
  let withheld = false;
  const authHeaders = async (): Promise<Record<string, string> | null> => {
    const token = await currentServiceToken(baseUrl);
    if (token === null) {
      withheld = true;
      return null;
    }
    return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  };
  const found = await findUnreachableJobFolders({
    collectFolders: (sources) => service.collectConfiguredFolders(sources),
    rightOf: serviceRightOf(service),
    shouldContinue: () => !withheld,
    getJson: async (p) => {
      const headers = await authHeaders();
      if (headers === null) return null;
      try {
        const res = await fetch(`${baseUrl}${p}`, {
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(SERVICE_REQUEST_TIMEOUT_MS),
        });
        return res.ok ? ((await res.json()) as unknown) : null;
      } catch {
        return null;
      }
    },
    checkAccess: async (folder) => {
      const headers = await authHeaders();
      if (headers === null) return null;
      try {
        const res = await fetch(`${baseUrl}/api/settings/allowed-roots/check`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ path: folder }),
          redirect: 'error',
          signal: AbortSignal.timeout(SERVICE_REQUEST_TIMEOUT_MS),
        });
        if (!res.ok) return null;
        const body = (await res.json()) as { data?: { access?: unknown; readable?: unknown } };
        const access = typeof body.data?.access === 'string' ? body.data.access : null;
        // #149: the read half, for a folder every job only reads.
        return typeof body.data?.readable === 'boolean'
          ? { access, readable: body.data.readable }
          : { access };
      } catch {
        return null;
      }
    },
  });
  if (withheld) throw new FolderScanWithheldError();
  return found;
}

/**
 * The token for requests to port 7432: a paired client's token only while
 * the listener is verified (re-checked after every lost connection), else
 * the embedded server's own token. Null while unverified — never the
 * token sent to an unproven listener.
 */
export async function currentServiceToken(baseUrl: string): Promise<string | null> {
  const verified = await verifiedServiceToken(async (clientId, token) => {
    const service = await import('@syncvault/service/client');
    return service.verifyServiceIdentity(baseUrl, clientId, token);
  });
  return verified === undefined ? getEmbeddedAuthToken() : verified;
}

/** sc.exe did not answer in time, twice: nobody knows whether the service exists. */
export class ServiceCheckUndecidedError extends Error {
  constructor() {
    super('sc.exe did not answer whether the SyncVault service is registered');
    this.name = 'ServiceCheckUndecidedError';
  }
}

/**
 * Whether the SyncVault Windows Service is registered (any state).
 *
 * Bounded: the app's start waits for this. A timeout is retried once and then
 * THROWS — it must never read as "not registered", or the app would start its
 * own server next to a registered service (M14).
 */
export async function isServiceRegistered(): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await run(
      system32('sc.exe'),
      ['query', 'syncvault.exe'],
      {},
      QUICK_COMMAND_TIMEOUT_MS,
    );
    if (!result.timedOut) return result.code === 0;
  }
  throw new ServiceCheckUndecidedError();
}

/** "Dienst härten": which job folders the virtual account could not reach yet. */
/**
 * Review 2026-11-12 #15: the offer alone — one unauthenticated /health call
 * (a credential never goes to /health), no folder probes.
 */
export async function currentHardeningOffer(baseUrl: string): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  return hardeningOffer(async (p) => {
    try {
      const res = await fetch(`${baseUrl}${p}`, {
        redirect: 'error',
        signal: AbortSignal.timeout(SERVICE_REQUEST_TIMEOUT_MS),
      });
      return res.ok ? ((await res.json()) as unknown) : null;
    } catch {
      return null;
    }
  });
}

export async function currentHardeningStatus(baseUrl: string): Promise<HardeningStatus> {
  if (process.platform !== 'win32') return { offer: false, folders: [] };
  const service = await import('@syncvault/service/client');
  const sid = service.serviceSid();
  const token = await currentServiceToken(baseUrl);
  return hardeningStatus({
    collectFolders: (sources) => service.collectConfiguredFolders(sources),
    rightOf: serviceRightOf(service),
    getJson: async (p) => {
      try {
        const res = await fetch(`${baseUrl}${p}`, {
          // Review 2026-11-12 #114: a credential only for the API, never
          // for /health (hard rule; /health answers unauthenticated).
          headers:
            token === null || !p.startsWith('/api/') ? {} : { Authorization: `Bearer ${token}` },
          redirect: 'error',
          signal: AbortSignal.timeout(SERVICE_REQUEST_TIMEOUT_MS),
        });
        return res.ok ? ((await res.json()) as unknown) : null;
      } catch {
        return null;
      }
    },
    isMappedDrive: (folder) => isMappedNetworkDrive(folder),
    shareKeyOf: (p) => service.uncShareKey(p),
    // Read with the user's own rights — no elevation needed to look.
    hasServiceAce: async (folder, right) => {
      const { existsSync } = await import('node:fs');
      if (!existsSync(folder)) return null;
      // The folder comes from job configurations OTHER paired users may have
      // written: it travels as an environment variable, never as script text.
      const { code, stdout } = await run(
        system32('WindowsPowerShell\\v1.0\\powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-Command', service.aclReportScript()],
        { [service.ACL_TARGET_ENV]: folder },
        POWERSHELL_READ_TIMEOUT_MS,
      );
      const report = code === 0 ? service.parseAclReport(stdout) : null;
      // The folder's right inherited by files and subfolders, like the
      // service's own classifyFolders — Modify unless every job only reads
      // it: a read-only grant on a destination would let the switch go
      // ahead and every backup into that folder fail.
      return (
        report?.aces.some((ace) => ace.sid === sid && service.grantsFolderRight(ace, right)) ??
        false
      );
    },
  });
}
