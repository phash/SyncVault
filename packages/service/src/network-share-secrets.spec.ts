// ---------------------------------------------------------------------------
// SyncVault — network share passwords under DPAPI (WP10)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import {
  createSecretProtector,
  PROTECT_SCRIPT,
  SCOPE_SCRIPT,
  UNPROTECT_SCRIPT,
  SECRET_ENTROPY,
  SecretProtectionError,
  type SecretRunner,
} from './network-share-secrets.js';

const PASSWORD = 'p\'a"s$s`w;o)r(d|&ö';

describe('the PowerShell scripts', () => {
  // CLAUDE.md: values reach a PowerShell run with privileges ONLY as
  // environment variables. A password in the script text or in argv is
  // readable by every process on the machine (command lines are public).
  it.each([
    ['PROTECT_SCRIPT', PROTECT_SCRIPT, '$env:SV_SHARE_SECRET'],
    ['UNPROTECT_SCRIPT', UNPROTECT_SCRIPT, '$env:SV_SHARE_BLOB'],
  ])('%s reads its input from the environment only', (_name, script, envRef) => {
    expect(script).toContain(envRef);
    expect(script).toContain("$ErrorActionPreference = 'Stop'");
    expect(script).toContain('[System.Security.Cryptography.DataProtectionScope]::CurrentUser');
    expect(script).toContain(SECRET_ENTROPY);
    // No placeholders, no interpolation seams.
    expect(script).not.toMatch(/\$\{|%s|\{0\}/);
  });

  it('uses ProtectedData in both directions', () => {
    expect(PROTECT_SCRIPT).toContain('[System.Security.Cryptography.ProtectedData]::Protect(');
    expect(UNPROTECT_SCRIPT).toContain('[System.Security.Cryptography.ProtectedData]::Unprotect(');
  });
});

describe('createSecretProtector', () => {
  function fakeRunner(stdout: string, code: number | null = 0) {
    return vi.fn<SecretRunner>(async () => ({ code, stdout }));
  }

  const SID = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464';

  // Review A4 / D3+: the blob comes back with the account (SID) whose DPAPI
  // scope protected it — read inside the same run, by the same process.
  it('protects through the runner with the password in the environment, never in the script', async () => {
    const run = fakeRunner(`${SID} QkxPQg==\r\n`);
    const protector = createSecretProtector({ platform: 'win32', run });

    expect(await protector.protect(PASSWORD)).toEqual({ blob: 'QkxPQg==', scope: SID });

    expect(run).toHaveBeenCalledTimes(1);
    const [script, env] = run.mock.calls[0] ?? [];
    expect(script).toBe(PROTECT_SCRIPT);
    expect(script).not.toContain(PASSWORD);
    expect(env).toEqual({ SV_SHARE_SECRET: PASSWORD });
  });

  it('unprotects with the blob in the environment and decodes the UTF-8 answer', async () => {
    const run = fakeRunner(`${Buffer.from(PASSWORD, 'utf8').toString('base64')}\n`);
    const protector = createSecretProtector({ platform: 'win32', run });

    expect(await protector.unprotect('QkxPQg==')).toBe(PASSWORD);
    const [script, env] = run.mock.calls[0] ?? [];
    expect(script).toBe(UNPROTECT_SCRIPT);
    expect(env).toEqual({ SV_SHARE_BLOB: 'QkxPQg==' });
  });

  it('the protect script reports the SID of the account it runs as', () => {
    expect(PROTECT_SCRIPT).toContain(
      '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    );
    expect(SCOPE_SCRIPT).toContain(
      '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    );
  });

  it('answers the current account once per process (cached) and refuses a non-SID answer', async () => {
    const run = fakeRunner(`${SID}\r\n`);
    const protector = createSecretProtector({ platform: 'win32', run });
    expect(await protector.currentScope()).toBe(SID);
    expect(await protector.currentScope()).toBe(SID);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0]).toBe(SCOPE_SCRIPT);
    await expect(
      createSecretProtector({ platform: 'win32', run: fakeRunner('#< CLIXML') }).currentScope(),
    ).rejects.toBeInstanceOf(SecretProtectionError);
  });

  it('refuses a protect answer without a SID in front of the blob', async () => {
    await expect(
      createSecretProtector({ platform: 'win32', run: fakeRunner('QkxPQg==') }).protect('x'),
    ).rejects.toMatchObject({ code: 'secret-protect-failed' });
  });

  it('fails loudly on a non-zero exit or an answer that is no base64', async () => {
    await expect(
      createSecretProtector({ platform: 'win32', run: fakeRunner('', 1) }).protect('x'),
    ).rejects.toMatchObject({ code: 'secret-protect-failed' });
    await expect(
      createSecretProtector({ platform: 'win32', run: fakeRunner('#< CLIXML <Objs/>') }).protect(
        'x',
      ),
    ).rejects.toBeInstanceOf(SecretProtectionError);
    await expect(
      createSecretProtector({ platform: 'win32', run: fakeRunner('', null) }).unprotect('QQ=='),
    ).rejects.toMatchObject({ code: 'secret-unprotect-failed' });
  });

  it('refuses an empty secret without running anything', async () => {
    const run = fakeRunner('QQ==');
    await expect(
      createSecretProtector({ platform: 'win32', run }).protect(''),
    ).rejects.toBeInstanceOf(SecretProtectionError);
    expect(run).not.toHaveBeenCalled();
  });

  it('is unsupported off Windows and never runs anything there', async () => {
    const run = fakeRunner('QQ==');
    const protector = createSecretProtector({ platform: 'linux', run });
    expect(protector.supported).toBe(false);
    await expect(protector.protect('x')).rejects.toMatchObject({ code: 'platform-unsupported' });
    await expect(protector.unprotect('QQ==')).rejects.toMatchObject({
      code: 'platform-unsupported',
    });
    expect(run).not.toHaveBeenCalled();
  });
});
