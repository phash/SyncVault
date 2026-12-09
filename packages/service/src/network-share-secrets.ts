// ---------------------------------------------------------------------------
// SyncVault — network share passwords under DPAPI (WP10)
// ---------------------------------------------------------------------------
// A registered share's password is stored as a Windows DPAPI blob
// (`ProtectedData`, scope CurrentUser) of the account the ENGINE runs as: in
// service mode the virtual account `NT SERVICE\syncvault.exe`, embedded the
// signed-in user. Only that account on that machine can decrypt it — a
// copied database, a snapshot or another user's process gets nothing.
//
// The password and the blob reach PowerShell ONLY as environment variables
// (CLAUDE.md: never argv, never interpolated into the script). The scripts
// are constants; the answer comes back on stdout as base64, judged strictly —
// anything else (a `#< CLIXML` progress record, an error text) is a failure.
// `Add-Type -AssemblyName` only loads the framework assembly; nothing is
// compiled (SEC-9).
//
// Review A4 / D3+: the protect run also answers the SID of the account it
// runs as — the blob's scope, stored beside it (`secret_scope`). A run under
// another account (the service after hardening LocalSystem → virtual
// account) then says "enter the password again" before trying, and
// `service reconfigure` names those shares. No cross-account re-protection.
// ---------------------------------------------------------------------------

import { execFile } from 'node:child_process';
import { windowsPowerShell } from './windows-binaries.js';

/**
 * DPAPI's optional entropy: a constant, not a secret. It keeps a blob made
 * for SyncVault shares from being decrypted by a caller that unprotects
 * blobs of the same account without it.
 */
export const SECRET_ENTROPY = 'SyncVault network share password v1';

const PRELUDE = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  'Add-Type -AssemblyName System.Security',
  `$entropy = [System.Text.Encoding]::UTF8.GetBytes('${SECRET_ENTROPY}')`,
  '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
];

const CURRENT_SID = '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value';

/** In: `SV_SHARE_SECRET` (the password). Out: `<SID of this account> <blob, base64>`. */
export const PROTECT_SCRIPT = [
  ...PRELUDE,
  '$plain = [System.Text.Encoding]::UTF8.GetBytes($env:SV_SHARE_SECRET)',
  '$blob = [System.Security.Cryptography.ProtectedData]::Protect($plain, $entropy, $scope)',
  `[Console]::Out.Write(${CURRENT_SID} + ' ' + [Convert]::ToBase64String($blob))`,
  'exit 0',
].join('\n');

/** Out: the SID of the account this process runs as. */
export const SCOPE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  `[Console]::Out.Write(${CURRENT_SID})`,
  'exit 0',
].join('\n');

/** In: `SV_SHARE_BLOB` (base64). Out: the password's UTF-8 bytes, base64. */
export const UNPROTECT_SCRIPT = [
  ...PRELUDE,
  '$blob = [Convert]::FromBase64String($env:SV_SHARE_BLOB)',
  '$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($blob, $entropy, $scope)',
  '[Console]::Out.Write([Convert]::ToBase64String($plain))',
  'exit 0',
].join('\n');

/** Runs `script` with `env` ADDED to the environment; resolves exit code (null: killed) and stdout. */
export type SecretRunner = (
  script: string,
  env: Record<string, string>,
) => Promise<{ code: number | null; stdout: string }>;

export type SecretProtectionCode =
  'platform-unsupported' | 'secret-empty' | 'secret-protect-failed' | 'secret-unprotect-failed';

export class SecretProtectionError extends Error {
  constructor(
    readonly code: SecretProtectionCode,
    message: string,
  ) {
    super(message);
    this.name = 'SecretProtectionError';
  }
}

/** A password under DPAPI and the account (SID) whose scope protected it. */
export interface ProtectedSecret {
  blob: string;
  scope: string;
}

export interface SecretProtector {
  /** False off Windows: there is no DPAPI, and shares are refused there. */
  readonly supported: boolean;
  /** The password as a DPAPI blob (base64), with its scope. */
  protect(plain: string): Promise<ProtectedSecret>;
  /** The SID of the account this process runs as (asked once, then cached). */
  currentScope(): Promise<string>;
  /** The password of a blob this account made. */
  unprotect(blob: string): Promise<string>;
}

const RUN_TIMEOUT_MS = 30_000;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const SID = /^S-1-\d+(?:-\d+)+$/;

function defaultRunner(): SecretRunner {
  return (script, env) =>
    new Promise((resolve) => {
      execFile(
        windowsPowerShell(),
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { env: { ...process.env, ...env }, windowsHide: true, timeout: RUN_TIMEOUT_MS },
        (err, stdout) => {
          const out = typeof stdout === 'string' ? stdout : '';
          if (err === null) resolve({ code: 0, stdout: out });
          else resolve({ code: typeof err.code === 'number' ? err.code : null, stdout: out });
        },
      );
    });
}

export interface SecretProtectorDeps {
  platform?: NodeJS.Platform;
  run?: SecretRunner;
}

export function createSecretProtector(deps: SecretProtectorDeps = {}): SecretProtector {
  const supported = (deps.platform ?? process.platform) === 'win32';
  const run = deps.run ?? defaultRunner();

  const requireSupported = (): void => {
    if (!supported) {
      throw new SecretProtectionError(
        'platform-unsupported',
        'Network share passwords need Windows (DPAPI)',
      );
    }
  };

  /** The base64 answer of a run, or the failure `code`. Never echoes stdout. */
  const answer = async (
    script: string,
    env: Record<string, string>,
    code: SecretProtectionCode,
  ): Promise<string> => {
    const res = await run(script, env);
    const out = res.stdout.trim();
    if (res.code !== 0 || !BASE64.test(out)) {
      throw new SecretProtectionError(
        code,
        `DPAPI ${code === 'secret-protect-failed' ? 'protect' : 'unprotect'} failed (exit ${String(res.code)})`,
      );
    }
    return out;
  };

  let scopeOfProcess: Promise<string> | undefined;

  return {
    supported,
    async protect(plain): Promise<ProtectedSecret> {
      requireSupported();
      if (plain === '') throw new SecretProtectionError('secret-empty', 'Empty password');
      const res = await run(PROTECT_SCRIPT, { SV_SHARE_SECRET: plain });
      const [scope = '', blob = '', ...rest] = res.stdout.trim().split(' ');
      if (res.code !== 0 || rest.length > 0 || !SID.test(scope) || !BASE64.test(blob)) {
        throw new SecretProtectionError(
          'secret-protect-failed',
          `DPAPI protect failed (exit ${String(res.code)})`,
        );
      }
      return { blob, scope };
    },
    currentScope(): Promise<string> {
      requireSupported();
      scopeOfProcess ??= run(SCOPE_SCRIPT, {}).then((res) => {
        const out = res.stdout.trim();
        if (res.code !== 0 || !SID.test(out)) {
          throw new SecretProtectionError(
            'secret-unprotect-failed',
            `Could not read the account of this process (exit ${String(res.code)})`,
          );
        }
        return out;
      });
      // A failure is not remembered: the next run asks again.
      scopeOfProcess.catch(() => {
        scopeOfProcess = undefined;
      });
      return scopeOfProcess;
    },
    async unprotect(blob): Promise<string> {
      requireSupported();
      const out = await answer(
        UNPROTECT_SCRIPT,
        { SV_SHARE_BLOB: blob },
        'secret-unprotect-failed',
      );
      return Buffer.from(out, 'base64').toString('utf8');
    },
  };
}
