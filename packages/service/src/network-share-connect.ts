// ---------------------------------------------------------------------------
// SyncVault — connecting registered network shares around a run (WP10 10b)
// ---------------------------------------------------------------------------
// A job or Sicherung whose folders lie on a registered share WITH credentials
// connects that share before it touches a file: `New-SmbMapping` without a
// drive letter, never persistent, in the logon session of the engine process
// (service mode: the virtual account).
//
// 10c (owner decision): credentials are mandatory. A share without them
// would be reached as the PROCESS identity — in service mode the computer
// account, i.e. machine-account NTLM towards a server a paired client named
// (relay attacks against the domain on a DC). A run touching such a share
// (a row from a 10a/10b dev build, or one restored without its password)
// fails with NETWORK_SHARE_CREDENTIALS_MISSING before any connect or file.
// A share is marked in the process gate (`uncConnections`) while it is held,
// and nothing else in the process touches a UNC path that is not marked.
//
// Rules (CLAUDE.md, WP10):
// - Values reach PowerShell ONLY as environment variables; the scripts are
//   constants. The answer is a marker line on stdout (`SV-SMB …`), judged
//   strictly: anything else (`#< CLIXML`, a killed run) is a failure.
// - A mapping that already exists (any status — a Disconnected drive of the
//   user's reconnects on access) is never ours and never removed. It is
//   reused only when it runs as the registered user; under another (or an
//   unknown) user the connect fails like Win32 1219 (review A3 / D5).
//   Round 2 (N3): except a drive-less mapping THIS process created and then
//   failed to remove — the registry remembers it; the next connect removes
//   it first (or, failing that, takes it over and removes it at the end).
// - We map WITHOUT a drive letter and remove only the mapping without one
//   (`Remove-SmbMapping -RemotePath` alone took the user's `M:` too).
// - The server name is resolved again right after the mapping (review A8):
//   pointing at this machine now, our mapping is removed and the connect
//   fails. Residual window: the SMB client resolves the name itself inside
//   `New-SmbMapping`, so a rebind exactly between our check and its lookup
//   reaches this machine for that one mapping (with the share's own
//   credentials, which an attacker who can change DNS would need first).
//   A connection we created is removed when the LAST run holding it ends:
//   the module-level registry counts holders per share (two runs on one
//   NAS), and a new connect waits for a removal still in flight.
// - The password never leaves this module: every text built from a runner's
//   answer (or a runner's own error) is scrubbed first.
// ---------------------------------------------------------------------------

import { execFile } from 'node:child_process';
import {
  findShareFor,
  parseUncRoot,
  SyncVaultError,
  uncConnections,
  type NetworkShare,
  type UncConnectionGate,
} from '@syncvault/core';
import { checkShareServer, type ServerVerdict } from './network-share-self.js';
import { windowsPowerShell } from './windows-binaries.js';

const PRELUDE = ["$ErrorActionPreference = 'Stop'", "$ProgressPreference = 'SilentlyContinue'"];

/** The Win32 code of a failed SMB cmdlet (MSFT_WmiError), else the HRESULT's low word. */
const ERROR_TAIL = [
  '} catch {',
  '  $code = $null',
  "  try { $code = $_.Exception.ErrorData.CimInstanceProperties['error_Code'].Value } catch {}",
  '  if ($null -eq $code) { $code = $_.Exception.HResult -band 0xFFFF }',
  "  $msg = ($_.Exception.Message -replace '[\\r\\n]+', ' ')",
  "  [Console]::Out.Write('SV-SMB error ' + $code + ' ' + $msg)",
  '  exit 2',
  '}',
];

/**
 * In: `SV_SMB_ROOT`, `SV_SMB_USER`, `SV_SMB_PASSWORD`.
 * Out: `SV-SMB existing [<user>]` (a mapping of any status exists: never
 * ours; `<user>` is the account its SMB connection runs as, empty when
 * unknown), `SV-SMB created`, or `SV-SMB error <win32> <message>`.
 */
export const SMB_CONNECT_SCRIPT = [
  ...PRELUDE,
  'try {',
  '  $found = @(Get-SmbMapping -RemotePath $env:SV_SMB_ROOT -ErrorAction SilentlyContinue)',
  '  if ($found.Length -gt 0) {',
  "    $user = ''",
  '    try {',
  "      $conn = @(Get-SmbConnection -ErrorAction SilentlyContinue | Where-Object { ('\\\\' + $_.ServerName + '\\' + $_.ShareName) -eq $env:SV_SMB_ROOT })",
  '      if ($conn.Length -gt 0) { $user = [string]$conn[0].Credential }',
  '    } catch {}',
  "    [Console]::Out.Write('SV-SMB existing ' + $user); exit 0",
  '  }',
  '  New-SmbMapping -RemotePath $env:SV_SMB_ROOT -UserName $env:SV_SMB_USER -Password $env:SV_SMB_PASSWORD -Persistent $false | Out-Null',
  "  [Console]::Out.Write('SV-SMB created')",
  '  exit 0',
  ...ERROR_TAIL,
].join('\n');

/**
 * In: `SV_SMB_ROOT`. Removes only the mapping WITHOUT a drive letter (the one
 * `SMB_CONNECT_SCRIPT` creates) — never a drive mapping of the same root.
 * Out: `SV-SMB removed` or `SV-SMB error <win32> <message>`.
 */
export const SMB_DISCONNECT_SCRIPT = [
  ...PRELUDE,
  'try {',
  '  $ours = @(Get-SmbMapping -RemotePath $env:SV_SMB_ROOT -ErrorAction SilentlyContinue | Where-Object { [string]::IsNullOrEmpty($_.LocalPath) })',
  '  if ($ours.Length -gt 0) { $ours | Remove-SmbMapping -Force -UpdateProfile:$false }',
  "  [Console]::Out.Write('SV-SMB removed')",
  '  exit 0',
  ...ERROR_TAIL,
].join('\n');

/**
 * Round 3, T7: in `SV_SMB_ROOT`. Changes nothing: names the account of the
 * mapping WITHOUT a drive letter (the kind `SMB_CONNECT_SCRIPT` creates).
 * Out: `SV-SMB existing <user>` (user may be empty: unknown), `SV-SMB none`
 * or `SV-SMB error <win32> <message>`.
 */
export const SMB_MAPPING_USER_SCRIPT = [
  ...PRELUDE,
  'try {',
  '  $ours = @(Get-SmbMapping -RemotePath $env:SV_SMB_ROOT -ErrorAction SilentlyContinue | Where-Object { [string]::IsNullOrEmpty($_.LocalPath) })',
  "  if ($ours.Length -eq 0) { [Console]::Out.Write('SV-SMB none'); exit 0 }",
  "  $user = ''",
  '  try {',
  "    $conn = @(Get-SmbConnection -ErrorAction SilentlyContinue | Where-Object { ('\\\\' + $_.ServerName + '\\' + $_.ShareName) -eq $env:SV_SMB_ROOT })",
  '    if ($conn.Length -gt 0) { $user = [string]$conn[0].Credential }',
  '  } catch {}',
  "  [Console]::Out.Write('SV-SMB existing ' + $user)",
  '  exit 0',
  ...ERROR_TAIL,
].join('\n');

/** Runs `script` with `env` ADDED to the environment; exit code (null: killed / timed out) and stdout. */
export type SmbRunner = (
  script: string,
  env: Record<string, string>,
  timeoutMs: number,
) => Promise<{ code: number | null; stdout: string }>;

export type NetworkShareErrorCode =
  | 'NETWORK_SHARE_UNREACHABLE'
  | 'NETWORK_SHARE_AUTH_FAILED'
  | 'NETWORK_SHARE_SECRET_UNREADABLE'
  | 'NETWORK_SHARE_CREDENTIALS_MISSING';

/** A run (or a test) could not connect a registered share. Never carries a password. */
export class NetworkShareConnectError extends SyncVaultError {
  constructor(
    override readonly code: NetworkShareErrorCode,
    message: string,
    readonly uncRoot: string,
    readonly win32Code?: number,
  ) {
    super(message, code, { uncRoot, ...(win32Code === undefined ? {} : { win32Code }) });
    this.name = 'NetworkShareConnectError';
  }
}

/** Access denied, logon failure, wrong password, a competing session, account locks. */
const AUTH_CODES = new Set([5, 86, 1219, 1326, 1327, 1330, 1331, 1909, 2242]);

export const SMB_CONNECT_TIMEOUT_MS = 45_000;
const SMB_DISCONNECT_TIMEOUT_MS = 20_000;
const MARKER = /^SV-SMB (existing(?: (.*))?|created|removed|none|error (-?\d+) ?(.*))$/s;

/** An account name split into user and domain (`null`: no domain given). */
function accountParts(raw: string): { user: string; domain: string | null; upn: boolean } {
  const x = raw.trim().toLowerCase();
  const slash = x.lastIndexOf('\\');
  if (slash >= 0) return { user: x.slice(slash + 1), domain: x.slice(0, slash), upn: false };
  const at = x.lastIndexOf('@');
  if (at > 0) return { user: x.slice(0, at), domain: x.slice(at + 1), upn: true };
  return { user: x, domain: null, upn: false };
}

/**
 * True when the account an existing connection runs as is the registered
 * one: equal ignoring case, or equal by name when one side has no domain
 * (`backup` / `NAS\backup`). Review round 2 (N3): a UPN and a down-level
 * name are the same account when the user names match and the NetBIOS
 * domain is the first label of the UPN's DNS domain (`PRAXIS\backup` /
 * `backup@praxis.local`). An unknown account (empty) is never the same.
 * A bare registered name is connected as `<server>\\name`
 * ({@link qualifiedShareUser}); Windows reports that form, equal here by the
 * no-domain rule.
 */
export function sameShareAccount(existing: string, registered: string): boolean {
  const a = accountParts(existing);
  const b = accountParts(registered);
  if (a.user === '' || b.user === '') return false;
  if (a.user !== b.user) return false;
  // One side without a domain: compare the names.
  if (a.domain === null || b.domain === null) return true;
  if (a.upn === b.upn) return a.domain === b.domain;
  const dns = a.upn ? a.domain : b.domain;
  const netbios = a.upn ? b.domain : a.domain;
  return dns.split('.')[0] === netbios;
}

/**
 * The user name handed to `New-SmbMapping` (VM finding before 0.12.0): a name
 * without `\\` or `@` becomes `<server>\\<name>`, the server exactly as in
 * `uncRoot`. In a service logon session (`NT SERVICE\\syncvault.exe`, SYSTEM)
 * Windows resolves a bare name against the session's own authority, which
 * has no credentials: Win32 1312, also masking a wrong password (1326). The
 * stored name is never changed; `DOMAIN\\user` and UPNs pass unchanged.
 */
export function qualifiedShareUser(username: string, uncRoot: string): string {
  const user = username.trim();
  if (user === '' || user.includes('\\') || user.includes('@')) return user;
  const parsed = parseUncRoot(uncRoot);
  return parsed.ok ? `${parsed.value.server}\\${user}` : user;
}

/** `text` with every non-empty secret replaced by `***`. */
export function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret !== '') out = out.split(secret).join('***');
  }
  return out;
}

function defaultRunner(): SmbRunner {
  return (script, env, timeoutMs) =>
    new Promise((resolve) => {
      execFile(
        windowsPowerShell(),
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { env: { ...process.env, ...env }, windowsHide: true, timeout: timeoutMs },
        (err, stdout) => {
          const out = typeof stdout === 'string' ? stdout : '';
          if (err === null) resolve({ code: 0, stdout: out });
          // A timeout kills the child: `killed` / a signal, no numeric code.
          else resolve({ code: typeof err.code === 'number' ? err.code : null, stdout: out });
        },
      );
    });
}

// ---------------------------------------------------------------------------
// Registry: one connection per share, shared by every run that needs it
// ---------------------------------------------------------------------------

/**
 * What a connect found: a mapping WE created (removed later), one that
 * existed (a stranger's: never removed), or — review round 2, N3 — one this
 * process created earlier and failed to remove (`adopted`: ours, removed
 * later, but it proves nothing about the credentials).
 */
export type ConnectOutcome = 'created' | 'existing' | 'adopted';

interface Entry {
  count: number;
  ready: Promise<ConnectOutcome>;
}

/**
 * Holders per share (key: the lower-cased `\\server\share`). The first holder
 * connects; the last one removes what was created. A connect that arrives
 * while a removal is in flight waits for it, so the two never race.
 */
export class ShareConnectionRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly removals = new Map<string, Promise<void>>();
  /** N3: shares whose mapping we created and could not remove. */
  private readonly leftBehind = new Set<string>();

  /** `gate`: where a held share is marked (10c) — the process gate by default. */
  constructor(private readonly gate: UncConnectionGate = uncConnections) {}

  /** True when the share is held (by a run or a test) right now. */
  isHeld(key: string): boolean {
    return this.entries.has(key);
  }

  /** N3: true when this process created the share's mapping and failed to remove it. */
  isLeftBehind(key: string): boolean {
    return this.leftBehind.has(key);
  }

  /** N3: the left-behind mapping is gone (removed) or taken over by a new holder. */
  forgetLeftBehind(key: string): void {
    this.leftBehind.delete(key);
  }

  /** T6: a mapping this process created could not be removed (outside `release`). */
  markLeftBehind(key: string): void {
    this.leftBehind.add(key);
  }

  /**
   * Resolves `reused`: true when the connection was there before this holder
   * — another holder had it, or the mapping existed already (not ours).
   */
  async acquire(key: string, connect: () => Promise<ConnectOutcome>): Promise<{ reused: boolean }> {
    for (;;) {
      const removal = this.removals.get(key);
      if (removal !== undefined) {
        await removal;
        continue;
      }
      const existing = this.entries.get(key);
      if (existing !== undefined) {
        existing.count += 1;
        // A failed first connect rejects every waiter; its entry is gone then.
        await existing.ready;
        return { reused: true };
      }
      const entry: Entry = { count: 1, ready: connect() };
      this.entries.set(key, entry);
      let outcome: ConnectOutcome;
      try {
        outcome = await entry.ready;
      } catch (err) {
        if (this.entries.get(key) === entry) this.entries.delete(key);
        throw err;
      }
      // Connected with credentials: from now on this process may touch it.
      if (this.entries.get(key) === entry) this.gate.markConnected(key);
      return { reused: outcome !== 'created' };
    }
  }

  /**
   * Never throws: `disconnect` failures are the caller's to log. A
   * `disconnect` that answers `false` did not remove the mapping: the share
   * is remembered as left behind (N3) and the next connect removes it first.
   */
  async release(key: string, disconnect: () => Promise<boolean | void>): Promise<void> {
    const entry = this.entries.get(key);
    if (entry === undefined) return;
    entry.count -= 1;
    if (entry.count > 0) return;
    this.entries.delete(key);
    // Unmarked BEFORE the mapping goes: nothing may touch the share while it
    // falls back to the process identity.
    this.gate.markDisconnected(key);
    // Registered synchronously, before any await: a connect arriving in the
    // meantime must find the removal and wait for it, or it would connect
    // and then lose its fresh mapping to this removal.
    const removal: Promise<void> = entry.ready
      .then(
        async (outcome) => {
          if (outcome === 'existing') return;
          const removed = await disconnect();
          if (removed === false) this.leftBehind.add(key);
          else this.leftBehind.delete(key);
        },
        () => undefined,
      )
      .catch(() => undefined)
      .finally(() => {
        if (this.removals.get(key) === removal) this.removals.delete(key);
      });
    this.removals.set(key, removal);
    await removal;
  }
}

/** The one registry of this process: jobs, Sicherungen and the test button share it. */
const processRegistry = new ShareConnectionRegistry();

// ---------------------------------------------------------------------------
// Connector
// ---------------------------------------------------------------------------

export interface ShareLease {
  /** Removes what this holder created, once the last holder lets go. Never throws; idempotent. */
  release(): Promise<void>;
  /**
   * Review A7: true when a share of this lease was connected before it (a
   * run held it, or a mapping existed) — the connect then proved nothing
   * about the credentials.
   */
  readonly reused?: boolean;
}

export interface ShareCredentials {
  uncRoot: string;
  username: string;
  password: string;
}

export interface ShareConnector {
  /** False off Windows: everything here is a no-op there. */
  readonly supported: boolean;
  /**
   * Synchronous: true when `paths` lie on a registered share (on Windows) —
   * one without credentials too, whose run must fail in `acquireForPaths`.
   * A caller with nothing to connect skips the async step and keeps its own
   * start synchronous.
   */
  needsConnect(paths: readonly string[]): boolean;
  /**
   * Connects every registered share that `paths` lie on. A share without a
   * stored user name and password is NETWORK_SHARE_CREDENTIALS_MISSING (10c),
   * checked before any connect.
   * @throws NetworkShareConnectError — nothing is left held then.
   */
  acquireForPaths(paths: readonly string[]): Promise<ShareLease>;
  /** Connects `uncRoot` with the given values (the unsaved test). */
  acquireCredentials(creds: ShareCredentials): Promise<{ lease: ShareLease; reused: boolean }>;
}

export interface ShareConnectorDeps {
  platform?: NodeJS.Platform;
  run?: SmbRunner;
  shares: {
    findAll(): NetworkShare[];
    getSecretBlob(id: string): string | null;
  };
  secrets: {
    unprotect(blob: string): Promise<string>;
    /**
     * Review A4: the SID of the account this process runs as. A blob whose
     * scope is another account is NETWORK_SHARE_SECRET_UNREADABLE before any
     * unprotect. Absent or failing: tried as before.
     */
    currentScope?(): Promise<string>;
  };
  registry?: ShareConnectionRegistry;
  /** Disconnect failures (the mapping stays until logoff). Never gets a secret. */
  onWarn?: (message: string, meta: Record<string, unknown>) => void;
  timeoutMs?: number;
  /**
   * Security review on 10b: where the share's server name points, asked
   * right before every `New-SmbMapping` (DNS can change after registration).
   * Default: {@link checkShareServer}.
   */
  checkServer?: (uncRoot: string) => Promise<ServerVerdict>;
}

const NO_LEASE: ShareLease = { release: () => Promise.resolve() };

function connectError(
  uncRoot: string,
  win32Code: number | undefined,
  windowsText: string,
): NetworkShareConnectError {
  const text = windowsText.trim();
  const suffix = text === '' ? '' : ` — ${text}`;
  if (win32Code === 1219) {
    return new NetworkShareConnectError(
      'NETWORK_SHARE_AUTH_FAILED',
      `Network share ${uncRoot}: there is already a connection to this server under another user ` +
        `(for example a mapped drive of the same session), and Windows allows only one user per server ` +
        `(error 1219). Disconnect it or use the same user name${suffix}`,
      uncRoot,
      win32Code,
    );
  }
  if (win32Code === 1312) {
    return new NetworkShareConnectError(
      'NETWORK_SHARE_AUTH_FAILED',
      `Network share ${uncRoot}: Windows could not log on with this user name (error 1312) — ` +
        `enter it as SERVER\\user or DOMAIN\\user, and check the password${suffix}`,
      uncRoot,
      win32Code,
    );
  }
  if (win32Code !== undefined && AUTH_CODES.has(win32Code)) {
    return new NetworkShareConnectError(
      'NETWORK_SHARE_AUTH_FAILED',
      `Network share ${uncRoot}: user name or password was refused (error ${win32Code})${suffix}`,
      uncRoot,
      win32Code,
    );
  }
  return new NetworkShareConnectError(
    'NETWORK_SHARE_UNREACHABLE',
    `Network share ${uncRoot} could not be reached${win32Code === undefined ? '' : ` (error ${win32Code})`}${suffix}`,
    uncRoot,
    win32Code,
  );
}

export function createShareConnector(deps: ShareConnectorDeps): ShareConnector {
  const supported = (deps.platform ?? process.platform) === 'win32';
  const run = deps.run ?? defaultRunner();
  const registry = deps.registry ?? processRegistry;
  const timeoutMs = deps.timeoutMs ?? SMB_CONNECT_TIMEOUT_MS;
  const checkServer =
    deps.checkServer ?? ((uncRoot: string): Promise<ServerVerdict> => checkShareServer(uncRoot));

  /** Where the server name points, as a refusal (undefined: remote). */
  const serverRefusal = (
    uncRoot: string,
    verdict: ServerVerdict,
  ): NetworkShareConnectError | undefined => {
    if (verdict === 'this-machine') {
      return new NetworkShareConnectError(
        'NETWORK_SHARE_UNREACHABLE',
        `Network share ${uncRoot}: the server name points to this computer — ` +
          `use the local folder instead`,
        uncRoot,
      );
    }
    if (verdict === 'unresolvable') {
      return new NetworkShareConnectError(
        'NETWORK_SHARE_UNREACHABLE',
        `Network share ${uncRoot}: the server name could not be resolved`,
        uncRoot,
      );
    }
    return undefined;
  };

  /** @throws NetworkShareConnectError (scrubbed). */
  const connect = async (creds: ShareCredentials, key: string): Promise<ConnectOutcome> => {
    // Review round 2, N3: a mapping we made and failed to remove is ours —
    // removed first and made again, so it carries the current credentials.
    // Round 3, T7: only while it still runs as the registered account. One
    // under another account replaced ours meanwhile: a stranger's, left alone
    // (the connect then reports it, 1219); one that is gone is forgotten.
    if (registry.isLeftBehind(key)) {
      const owner = await mappingUser(creds.uncRoot);
      // Round 4, U2: '' = the SMB connection went idle (Windows closed it,
      // the mapping stays) — no account to compare, nothing removed first,
      // the mark stays and the connect below adopts the mapping.
      if (owner === null) {
        registry.forgetLeftBehind(key);
      } else if (owner === '') {
        // keep the mark
      } else if (owner !== undefined && !sameShareAccount(owner, creds.username)) {
        registry.forgetLeftBehind(key);
      } else if (owner !== undefined && (await disconnect(creds.uncRoot))) {
        registry.forgetLeftBehind(key);
      }
    }
    let outcome = await connectOnce(creds, registry.isLeftBehind(key));
    if (outcome === 'existing' && registry.isLeftBehind(key)) {
      // Still there (the removal failed again): ours, removed at the end.
      registry.forgetLeftBehind(key);
      outcome = 'adopted';
    }
    // Review A8: DNS may have changed while the mapping was made.
    const after = serverRefusal(creds.uncRoot, await checkServer(creds.uncRoot));
    if (after !== undefined) {
      // Round 3, T6: a mapping we made and could not remove is left behind —
      // the next connect removes it first (N3).
      if (outcome !== 'existing' && !(await disconnect(creds.uncRoot))) {
        registry.markLeftBehind(key);
      }
      throw after;
    }
    return outcome;
  };

  const otherUser = (uncRoot: string): NetworkShareConnectError =>
    new NetworkShareConnectError(
      'NETWORK_SHARE_AUTH_FAILED',
      `Network share ${uncRoot}: this computer is already connected to it under another user ` +
        `(for example a mapped drive), and Windows allows only one user per server (error 1219). ` +
        `Disconnect that connection first (for example "net use ${uncRoot} /delete" or the drive ` +
        `letter) or register the share with the same user name`,
      uncRoot,
      1219,
    );

  /** `leftBehind`: an existing mapping naming no account (idle, U2) is ours. */
  const connectOnce = async (
    creds: ShareCredentials,
    leftBehind = false,
  ): Promise<ConnectOutcome> => {
    const refused = serverRefusal(creds.uncRoot, await checkServer(creds.uncRoot));
    if (refused !== undefined) throw refused;
    const secrets = [creds.password];
    let res: { code: number | null; stdout: string };
    try {
      res = await run(
        SMB_CONNECT_SCRIPT,
        {
          SV_SMB_ROOT: creds.uncRoot,
          SV_SMB_USER: qualifiedShareUser(creds.username, creds.uncRoot),
          SV_SMB_PASSWORD: creds.password,
        },
        timeoutMs,
      );
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      throw connectError(creds.uncRoot, undefined, scrubSecrets(text, secrets));
    }
    const out = scrubSecrets(res.stdout.trim(), secrets);
    const m = MARKER.exec(out);
    if (res.code === 0 && m?.[1]?.startsWith('existing') === true) {
      const user = m[2] ?? '';
      const idleOurs = leftBehind && user.trim() === '';
      if (!idleOurs && !sameShareAccount(user, creds.username)) throw otherUser(creds.uncRoot);
      return 'existing';
    }
    if (res.code === 0 && m?.[1] === 'created') return 'created';
    if (m?.[3] !== undefined) {
      throw connectError(creds.uncRoot, Number(m[3]), m[4] ?? '');
    }
    if (res.code === null) {
      throw new NetworkShareConnectError(
        'NETWORK_SHARE_UNREACHABLE',
        `Network share ${creds.uncRoot} did not answer within ${Math.round(timeoutMs / 1000)} s`,
        creds.uncRoot,
      );
    }
    // No marker: never read as success, and never echoed (it may be anything).
    throw new NetworkShareConnectError(
      'NETWORK_SHARE_UNREACHABLE',
      `Network share ${creds.uncRoot} could not be connected (exit ${String(res.code)})`,
      creds.uncRoot,
    );
  };

  /**
   * T7: the account of the drive-less mapping of `uncRoot` — null when there
   * is none, undefined when it could not be read (then nothing is removed).
   * Never throws.
   */
  const mappingUser = async (uncRoot: string): Promise<string | null | undefined> => {
    try {
      const res = await run(
        SMB_MAPPING_USER_SCRIPT,
        { SV_SMB_ROOT: uncRoot },
        SMB_DISCONNECT_TIMEOUT_MS,
      );
      const m = MARKER.exec(res.stdout.trim());
      if (res.code !== 0 || m === null) return undefined;
      if (m[1] === 'none') return null;
      return m[1]?.startsWith('existing') === true ? (m[2] ?? '') : undefined;
    } catch {
      return undefined;
    }
  };

  /** True when the mapping without a drive letter is gone. Never throws. */
  const disconnect = async (uncRoot: string): Promise<boolean> => {
    try {
      const res = await run(
        SMB_DISCONNECT_SCRIPT,
        { SV_SMB_ROOT: uncRoot },
        SMB_DISCONNECT_TIMEOUT_MS,
      );
      if (res.code !== 0 || MARKER.exec(res.stdout.trim())?.[1] !== 'removed') {
        deps.onWarn?.('Could not remove a network share connection', {
          uncRoot,
          exit: res.code,
        });
        return false;
      }
      return true;
    } catch (err) {
      deps.onWarn?.('Could not remove a network share connection', {
        uncRoot,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  };

  /** One holder of one share; the lease releases it once. */
  const hold = async (creds: ShareCredentials): Promise<{ lease: ShareLease; reused: boolean }> => {
    const parsed = parseUncRoot(creds.uncRoot);
    if (!parsed.ok) {
      throw new NetworkShareConnectError(
        'NETWORK_SHARE_UNREACHABLE',
        `Not a network share root: ${creds.uncRoot}`,
        creds.uncRoot,
      );
    }
    const key = parsed.value.key;
    const { reused } = await registry.acquire(key, () => connect(creds, key));
    let released = false;
    return {
      reused,
      lease: {
        reused,
        release: async (): Promise<void> => {
          if (released) return;
          released = true;
          await registry.release(key, () => disconnect(creds.uncRoot));
        },
      },
    };
  };

  const combine = (leases: readonly ShareLease[]): ShareLease => {
    let released = false;
    return {
      reused: leases.some((l) => l.reused === true),
      release: async (): Promise<void> => {
        if (released) return;
        released = true;
        for (const lease of [...leases].reverse()) await lease.release();
      },
    };
  };

  /** The registered shares that `paths` lie on, each once (with or without credentials). */
  const sharesFor = (paths: readonly string[]): NetworkShare[] => {
    if (!supported) return [];
    const all = deps.shares.findAll();
    const needed: NetworkShare[] = [];
    for (const p of paths) {
      const share = findShareFor(p, all);
      if (share === undefined) continue;
      if (!needed.some((s) => s.id === share.id)) needed.push(share);
    }
    return needed;
  };

  const credentialsMissing = (share: NetworkShare): NetworkShareConnectError =>
    new NetworkShareConnectError(
      'NETWORK_SHARE_CREDENTIALS_MISSING',
      `Network share ${share.uncRoot} has no stored user name and password — enter the ` +
        `password again under Settings › Folders & access › Network shares`,
      share.uncRoot,
    );

  return {
    supported,

    needsConnect(paths): boolean {
      return sharesFor(paths).length > 0;
    },

    async acquireForPaths(paths): Promise<ShareLease> {
      const needed = sharesFor(paths);
      if (needed.length === 0) return NO_LEASE;
      // 10c: every share is checked BEFORE the first connect — a run that
      // cannot have all of them connects none.
      const blobs = new Map<string, string>();
      for (const share of needed) {
        const blob = share.username === null ? null : deps.shares.getSecretBlob(share.id);
        if (blob === null) throw credentialsMissing(share);
        blobs.set(share.id, blob);
      }

      // Review A4 / D3+: a blob of another account (the service after
      // hardening) cannot be read — said before trying.
      const scopes = needed.filter((s) => s.secretScope !== null);
      if (scopes.length > 0 && deps.secrets.currentScope !== undefined) {
        const current = await deps.secrets.currentScope().catch(() => undefined);
        const foreign =
          current === undefined ? undefined : scopes.find((s) => s.secretScope !== current);
        if (foreign !== undefined) {
          throw new NetworkShareConnectError(
            'NETWORK_SHARE_SECRET_UNREADABLE',
            `The stored password of network share ${foreign.uncRoot} was saved under another ` +
              `Windows account (for example before the service was hardened) and cannot be read ` +
              `by this one — enter the password again under Settings › Folders & access › ` +
              `Network shares`,
            foreign.uncRoot,
          );
        }
      }

      const held: ShareLease[] = [];
      try {
        for (const share of needed) {
          const blob = blobs.get(share.id) ?? '';
          let password: string;
          try {
            password = await deps.secrets.unprotect(blob);
          } catch {
            throw new NetworkShareConnectError(
              'NETWORK_SHARE_SECRET_UNREADABLE',
              `The stored password of network share ${share.uncRoot} cannot be read on this ` +
                `machine or account (for example after a restore) — enter the password again ` +
                `under Settings › Folders & access`,
              share.uncRoot,
            );
          }
          const { lease } = await hold({
            uncRoot: share.uncRoot,
            username: share.username ?? '',
            password,
          });
          held.push(lease);
        }
      } catch (err) {
        await combine(held).release();
        throw err;
      }
      return combine(held);
    },

    async acquireCredentials(creds): Promise<{ lease: ShareLease; reused: boolean }> {
      if (!supported) return { lease: NO_LEASE, reused: false };
      return hold(creds);
    },
  };
}
