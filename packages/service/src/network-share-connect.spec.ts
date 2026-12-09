// ---------------------------------------------------------------------------
// SyncVault — connecting registered network shares around a run (WP10 10b)
// ---------------------------------------------------------------------------
// PowerShell is never started here: every spec injects the runner and checks
// what the connector asked it to do, and when.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { createUncConnectionGate, type NetworkShare } from '@syncvault/core';
import {
  createShareConnector,
  NetworkShareConnectError,
  ShareConnectionRegistry,
  SMB_CONNECT_SCRIPT,
  SMB_DISCONNECT_SCRIPT,
  SMB_MAPPING_USER_SCRIPT,
  qualifiedShareUser,
  sameShareAccount,
  scrubSecrets,
  type SmbRunner,
} from './network-share-connect.js';
import type { ServerVerdict } from './network-share-self.js';

const PASSWORD = 'p\'a"s$s`w;o)r(d|&ö';

function share(
  id: string,
  uncRoot: string,
  creds: { username?: string; blob?: string; scope?: string } = {},
): NetworkShare & { blob: string | null } {
  return {
    id,
    uncRoot,
    username: creds.username ?? null,
    hasPassword: creds.blob !== undefined,
    secretScope: creds.scope ?? null,
    createdAt: 0,
    updatedAt: 0,
    blob: creds.blob ?? null,
  };
}

const NAS = share('s1', '\\\\nas\\backup', { username: 'NAS\\backup', blob: 'BLOB1' });
const OTHER = share('s2', '\\\\files\\data', { username: 'svc', blob: 'BLOB2' });
// No password (a 10a/10b dev build, or a restore): never used as the process identity (10c).
const OPEN = share('s3', '\\\\public\\open');
const USER_ONLY = share('s4', '\\\\nas\\restored', { username: 'NAS\\backup' });

function store(shares: Array<NetworkShare & { blob: string | null }>): {
  findAll: () => NetworkShare[];
  getSecretBlob: (id: string) => string | null;
} {
  return {
    findAll: () => shares,
    getSecretBlob: (id) => shares.find((s) => s.id === id)?.blob ?? null,
  };
}

const secrets = {
  unprotect: vi.fn(async (blob: string): Promise<string> => `${PASSWORD}-${blob}`),
};

interface Call {
  script: 'connect' | 'disconnect' | 'query';
  env: Record<string, string>;
}

/** A runner that answers per script; records every call. */
function recordingRunner(
  answer: (call: Call) => { code: number | null; stdout: string } = (c) => ({
    code: 0,
    stdout:
      c.script === 'connect'
        ? 'SV-SMB created'
        : c.script === 'query'
          ? 'SV-SMB existing NAS\\backup'
          : 'SV-SMB removed',
  }),
): { run: SmbRunner; calls: Call[] } {
  const calls: Call[] = [];
  const run: SmbRunner = async (script, env) => {
    const call: Call = {
      script:
        script === SMB_CONNECT_SCRIPT
          ? 'connect'
          : script === SMB_MAPPING_USER_SCRIPT
            ? 'query'
            : 'disconnect',
      env,
    };
    calls.push(call);
    return answer(call);
  };
  return { run, calls };
}

function connector(
  run: SmbRunner,
  shares = [NAS, OTHER, OPEN],
  registry = new ShareConnectionRegistry(createUncConnectionGate()),
  checkServer: (uncRoot: string) => Promise<ServerVerdict> = async () => 'remote',
): ReturnType<typeof createShareConnector> {
  return createShareConnector({
    platform: 'win32',
    run,
    shares: store(shares),
    secrets,
    registry,
    checkServer,
  });
}

describe('the SMB scripts', () => {
  // CLAUDE.md: values reach PowerShell only as environment variables.
  it('take every value from the environment, none from the script text', () => {
    expect(SMB_CONNECT_SCRIPT).toContain('$env:SV_SMB_ROOT');
    expect(SMB_CONNECT_SCRIPT).toContain('$env:SV_SMB_USER');
    expect(SMB_CONNECT_SCRIPT).toContain('$env:SV_SMB_PASSWORD');
    expect(SMB_DISCONNECT_SCRIPT).toContain('$env:SV_SMB_ROOT');
    expect(SMB_DISCONNECT_SCRIPT).not.toContain('SV_SMB_PASSWORD');
    expect(SMB_MAPPING_USER_SCRIPT).toContain('$env:SV_SMB_ROOT');
    expect(SMB_MAPPING_USER_SCRIPT).not.toContain('SV_SMB_PASSWORD');
    expect(SMB_MAPPING_USER_SCRIPT).not.toContain('Remove-SmbMapping');
    for (const script of [SMB_CONNECT_SCRIPT, SMB_DISCONNECT_SCRIPT, SMB_MAPPING_USER_SCRIPT]) {
      expect(script).toContain("$ErrorActionPreference = 'Stop'");
      expect(script).not.toMatch(/\$\{|%s|\{0\}/);
    }
  });

  it('maps without a drive letter and never persistently', () => {
    expect(SMB_CONNECT_SCRIPT).toContain('New-SmbMapping');
    expect(SMB_CONNECT_SCRIPT).toContain('-Persistent $false');
    expect(SMB_CONNECT_SCRIPT).not.toContain('-LocalPath');
    expect(SMB_CONNECT_SCRIPT).toContain('Get-SmbMapping -RemotePath');
  });

  // Review A3: `Remove-SmbMapping -RemotePath` removed EVERY mapping of the
  // root — the user's own `M:` too. Only the mapping without a drive letter
  // (the one we create) is removed.
  it('removes only the mapping without a drive letter, forced, without touching the profile', () => {
    expect(SMB_DISCONNECT_SCRIPT).toContain('Get-SmbMapping -RemotePath $env:SV_SMB_ROOT');
    expect(SMB_DISCONNECT_SCRIPT).toContain('[string]::IsNullOrEmpty($_.LocalPath)');
    expect(SMB_DISCONNECT_SCRIPT).not.toContain('Remove-SmbMapping -RemotePath');
    expect(SMB_DISCONNECT_SCRIPT).toContain('Remove-SmbMapping -Force -UpdateProfile:$false');
  });

  // Review A3: a mapping that was not `OK` (Disconnected, Unavailable — a
  // drive of the user's that Windows reconnects on access) counted as absent,
  // so we "created" one and later removed the user's mapping with ours.
  it('treats a mapping of ANY status as existing and reports the user it runs as', () => {
    expect(SMB_CONNECT_SCRIPT).not.toContain("Status -eq 'OK'");
    expect(SMB_CONNECT_SCRIPT).toContain('Get-SmbConnection');
    expect(SMB_CONNECT_SCRIPT).toContain('.Credential');
    expect(SMB_CONNECT_SCRIPT).toContain("'SV-SMB existing '");
  });
});

describe('acquireForPaths', () => {
  it('connects each credentialed share once, however many paths lie on it', async () => {
    const { run, calls } = recordingRunner();
    const lease = await connector(run).acquireForPaths([
      '\\\\nas\\backup\\praxis',
      '\\\\NAS\\Backup\\archiv',
      'C:\\Users\\alice\\Documents',
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      script: 'connect',
      env: {
        SV_SMB_ROOT: '\\\\nas\\backup',
        SV_SMB_USER: 'NAS\\backup',
        SV_SMB_PASSWORD: `${PASSWORD}-BLOB1`,
      },
    });
    await lease.release();
    expect(calls.map((c) => c.script)).toEqual(['connect', 'disconnect']);
    expect(calls[1]?.env).toEqual({ SV_SMB_ROOT: '\\\\nas\\backup' });
  });

  it('needsConnect answers synchronously: paths on any registered share', () => {
    const c = connector(recordingRunner().run);
    expect(c.needsConnect(['\\\\NAS\\backup\\x', 'D:\\x'])).toBe(true);
    // 10c: a share without a password must fail the run, so it "needs" the step.
    expect(c.needsConnect(['\\\\public\\open\\x'])).toBe(true);
    expect(c.needsConnect(['D:\\x', '\\\\other\\s'])).toBe(false);
    const linux = createShareConnector({
      platform: 'linux',
      run: recordingRunner().run,
      shares: store([NAS]),
      secrets,
      registry: new ShareConnectionRegistry(createUncConnectionGate()),
    });
    expect(linux.needsConnect(['\\\\nas\\backup\\x'])).toBe(false);
  });

  it('makes no call for local paths or unregistered shares', async () => {
    const { run, calls } = recordingRunner();
    const lease = await connector(run).acquireForPaths([
      'D:\\praxisdaten',
      '\\\\unregistered\\share\\x',
    ]);
    await lease.release();
    expect(calls).toEqual([]);
  });

  // 10c (owner decision): a share without credentials would be reached as
  // the process identity — the COMPUTER account in service mode, i.e.
  // machine-account NTLM towards a server a client named.
  it.each([
    ['no user name and no password', OPEN],
    ['a user name but no password', USER_ONLY],
  ])(
    'a share with %s fails NETWORK_SHARE_CREDENTIALS_MISSING, nothing run, nothing held',
    async (_label, bare) => {
      const { run, calls } = recordingRunner();
      const gate = createUncConnectionGate();
      const c = connector(run, [NAS, bare], new ShareConnectionRegistry(gate));
      const err = await c
        .acquireForPaths(['\\\\nas\\backup\\a', `${bare.uncRoot}\\x`])
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NetworkShareConnectError);
      expect(err).toMatchObject({ code: 'NETWORK_SHARE_CREDENTIALS_MISSING' });
      expect((err as Error).message).toMatch(/enter the password again/i);
      // Checked before ANY connect: the credentialed share was not even tried.
      expect(calls).toEqual([]);
      expect(gate.isConnected(bare.uncRoot)).toBe(false);
    },
  );

  it('marks a share connected in the process gate only while it is held', async () => {
    const { run } = recordingRunner();
    const gate = createUncConnectionGate();
    const c = connector(run, [NAS], new ShareConnectionRegistry(gate));
    expect(gate.isConnected('\\\\nas\\backup\\a')).toBe(false);
    const a = await c.acquireForPaths(['\\\\nas\\backup\\a']);
    const b = await c.acquireForPaths(['\\\\nas\\backup\\b']);
    expect(gate.isConnected('\\\\NAS\\Backup\\x')).toBe(true);
    await a.release();
    expect(gate.isConnected('\\\\nas\\backup\\x')).toBe(true);
    await b.release();
    expect(gate.isConnected('\\\\nas\\backup\\x')).toBe(false);
  });

  it('never marks a share whose connect failed', async () => {
    const { run } = recordingRunner(() => ({ code: 2, stdout: 'SV-SMB error 1326 bad' }));
    const gate = createUncConnectionGate();
    const c = connector(run, [NAS], new ShareConnectionRegistry(gate));
    await expect(c.acquireForPaths(['\\\\nas\\backup\\a'])).rejects.toBeInstanceOf(
      NetworkShareConnectError,
    );
    expect(gate.isConnected('\\\\nas\\backup')).toBe(false);
  });

  // Security review on 10b: DNS can change after registration.
  it.each([
    ['this-machine', /this computer/],
    ['unresolvable', /could not be resolved/],
  ] as const)(
    'a server that is %s at connect time fails NETWORK_SHARE_UNREACHABLE, no New-SmbMapping',
    async (verdict, text) => {
      const { run, calls } = recordingRunner();
      const checkServer = vi.fn(async (): Promise<ServerVerdict> => verdict);
      const c = connector(run, [NAS], undefined, checkServer);
      const err = await c.acquireForPaths(['\\\\nas\\backup\\a']).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'NETWORK_SHARE_UNREACHABLE' });
      expect((err as Error).message).toMatch(text);
      expect(checkServer).toHaveBeenCalledWith('\\\\nas\\backup');
      expect(calls).toEqual([]);
    },
  );

  it('the unsaved test checks the server too', async () => {
    const { run, calls } = recordingRunner();
    const c = connector(run, [], undefined, async () => 'this-machine');
    await expect(
      c.acquireCredentials({ uncRoot: '\\\\sneaky\\x', username: 'u', password: 'p' }),
    ).rejects.toMatchObject({ code: 'NETWORK_SHARE_UNREACHABLE' });
    expect(calls).toEqual([]);
  });

  it('reuses a connection that exists already and does not remove it afterwards', async () => {
    const { run, calls } = recordingRunner((c) => ({
      code: 0,
      stdout: c.script === 'connect' ? 'SV-SMB existing nas\\BACKUP' : 'SV-SMB removed',
    }));
    const lease = await connector(run).acquireForPaths(['\\\\nas\\backup\\x']);
    await lease.release();
    expect(calls.map((c) => c.script)).toEqual(['connect']);
  });

  it('ref-counts two concurrent runs on one share: one connect, one removal after the last', async () => {
    const { run, calls } = recordingRunner();
    const registry = new ShareConnectionRegistry(createUncConnectionGate());
    const c = connector(run, [NAS], registry);
    const [a, b] = await Promise.all([
      c.acquireForPaths(['\\\\nas\\backup\\a']),
      c.acquireForPaths(['\\\\NAS\\backup\\b']),
    ]);
    expect(calls.map((x) => x.script)).toEqual(['connect']);
    await a.release();
    expect(calls.map((x) => x.script)).toEqual(['connect']);
    await b.release();
    expect(calls.map((x) => x.script)).toEqual(['connect', 'disconnect']);
  });

  it('a release twice counts once', async () => {
    const { run, calls } = recordingRunner();
    const registry = new ShareConnectionRegistry(createUncConnectionGate());
    const c = connector(run, [NAS], registry);
    const a = await c.acquireForPaths(['\\\\nas\\backup\\a']);
    const b = await c.acquireForPaths(['\\\\nas\\backup\\b']);
    await a.release();
    await a.release();
    expect(calls.map((x) => x.script)).toEqual(['connect']);
    await b.release();
    expect(calls.map((x) => x.script)).toEqual(['connect', 'disconnect']);
  });

  it('connects again after the removal of the previous run finished', async () => {
    const { run, calls } = recordingRunner();
    const registry = new ShareConnectionRegistry(createUncConnectionGate());
    const c = connector(run, [NAS], registry);
    const first = await c.acquireForPaths(['\\\\nas\\backup\\a']);
    const releasing = first.release();
    const second = c.acquireForPaths(['\\\\nas\\backup\\a']);
    await releasing;
    await (await second).release();
    expect(calls.map((x) => x.script)).toEqual(['connect', 'disconnect', 'connect', 'disconnect']);
  });

  it('releases the shares it already holds when a later one fails', async () => {
    const { run, calls } = recordingRunner((c) =>
      c.script === 'disconnect'
        ? { code: 0, stdout: 'SV-SMB removed' }
        : c.env['SV_SMB_ROOT'] === '\\\\files\\data'
          ? { code: 2, stdout: 'SV-SMB error 53 The network path was not found.' }
          : { code: 0, stdout: 'SV-SMB created' },
    );
    await expect(
      connector(run).acquireForPaths(['\\\\nas\\backup\\a', '\\\\files\\data\\b']),
    ).rejects.toMatchObject({ code: 'NETWORK_SHARE_UNREACHABLE' });
    expect(calls.map((c) => `${c.script} ${c.env['SV_SMB_ROOT'] ?? ''}`)).toEqual([
      'connect \\\\nas\\backup',
      'connect \\\\files\\data',
      'disconnect \\\\nas\\backup',
    ]);
  });

  it('is a no-op off Windows', async () => {
    const { run, calls } = recordingRunner();
    const c = createShareConnector({
      platform: 'linux',
      run,
      shares: store([NAS]),
      secrets,
      registry: new ShareConnectionRegistry(createUncConnectionGate()),
    });
    expect(c.supported).toBe(false);
    await (await c.acquireForPaths(['\\\\nas\\backup\\a'])).release();
    expect(calls).toEqual([]);
  });

  // Review A4 / D3+: after hardening (LocalSystem → virtual account) the
  // blob belongs to another account. Said before trying, with what to do.
  describe('the account that protected the password (review A4)', () => {
    const SERVICE = 'S-1-5-80-1-2-3-4-5';
    const make = (
      scope: string | undefined,
      current: () => Promise<string>,
    ): { c: ReturnType<typeof createShareConnector>; unprotect: ReturnType<typeof vi.fn> } => {
      const unprotect = vi.fn(async (blob: string) => `${PASSWORD}-${blob}`);
      const { run } = recordingRunner();
      const c = createShareConnector({
        platform: 'win32',
        run,
        shares: store([
          share('s1', '\\\\nas\\backup', {
            username: 'u',
            blob: 'B',
            ...(scope === undefined ? {} : { scope }),
          }),
        ]),
        secrets: { unprotect, currentScope: current },
        registry: new ShareConnectionRegistry(createUncConnectionGate()),
        checkServer: async () => 'remote',
      });
      return { c, unprotect };
    };

    it('another account: NETWORK_SHARE_SECRET_UNREADABLE before any unprotect', async () => {
      const { c, unprotect } = make('S-1-5-18', async () => SERVICE);
      const err = await c.acquireForPaths(['\\\\nas\\backup\\x']).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'NETWORK_SHARE_SECRET_UNREADABLE' });
      expect((err as Error).message).toMatch(/another Windows account/);
      expect(unprotect).not.toHaveBeenCalled();
    });

    it('the same account, an unknown scope or an unknown process account: tries', async () => {
      for (const [scope, current] of [
        [SERVICE, async () => SERVICE],
        [undefined, async () => SERVICE],
        ['S-1-5-18', async () => Promise.reject(new Error('no'))],
      ] as const) {
        const { c, unprotect } = make(scope, current);
        await (await c.acquireForPaths(['\\\\nas\\backup\\x'])).release();
        expect(unprotect).toHaveBeenCalledTimes(1);
      }
    });
  });

  it('a password that cannot be decrypted is NETWORK_SHARE_SECRET_UNREADABLE, nothing run', async () => {
    const { run, calls } = recordingRunner();
    const c = createShareConnector({
      platform: 'win32',
      run,
      shares: store([NAS]),
      secrets: { unprotect: () => Promise.reject(new Error('Key not valid for use')) },
      registry: new ShareConnectionRegistry(createUncConnectionGate()),
    });
    const err = await c.acquireForPaths(['\\\\nas\\backup\\a']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkShareConnectError);
    expect(err).toMatchObject({ code: 'NETWORK_SHARE_SECRET_UNREADABLE' });
    expect((err as Error).message).toMatch(/enter the password again/i);
    expect(calls).toEqual([]);
  });
});

describe('connect errors', () => {
  async function failWith(
    stdout: string,
    code: number | null = 2,
  ): Promise<NetworkShareConnectError> {
    const { run } = recordingRunner(() => ({ code, stdout }));
    const err = await connector(run, [NAS])
      .acquireForPaths(['\\\\nas\\backup\\a'])
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkShareConnectError);
    return err as NetworkShareConnectError;
  }

  it.each([
    [5, 'Access is denied.'],
    [1326, 'The user name or password is incorrect.'],
    [86, 'The specified network password is not correct.'],
  ])('Win32 %i is NETWORK_SHARE_AUTH_FAILED', async (win32, text) => {
    const err = await failWith(`SV-SMB error ${win32} ${text}`);
    expect(err.code).toBe('NETWORK_SHARE_AUTH_FAILED');
    expect(err.win32Code).toBe(win32);
    expect(err.message).toContain('\\\\nas\\backup');
    expect(err.message).toContain(text);
  });

  it('Win32 1219 is NETWORK_SHARE_AUTH_FAILED and explains the competing connection', async () => {
    const err = await failWith(
      'SV-SMB error 1219 Multiple connections to a server or shared resource by the same user are not allowed.',
    );
    expect(err.code).toBe('NETWORK_SHARE_AUTH_FAILED');
    expect(err.message).toMatch(/another user/i);
    expect(err.message).toMatch(/mapped drive/i);
  });

  // VM finding: a bare user name in a service logon session (1312) — also
  // with a wrong password, which it masks. Never "unreachable".
  it('Win32 1312 is NETWORK_SHARE_AUTH_FAILED and asks for SERVER\\user or DOMAIN\\user', async () => {
    const err = await failWith('SV-SMB error 1312 A specified logon session does not exist.');
    expect(err.code).toBe('NETWORK_SHARE_AUTH_FAILED');
    expect(err.win32Code).toBe(1312);
    expect(err.message).toContain('SERVER\\user');
    expect(err.message).toContain('DOMAIN\\user');
  });

  it.each([53, 67, 1231, 64])('Win32 %i is NETWORK_SHARE_UNREACHABLE', async (win32) => {
    const err = await failWith(`SV-SMB error ${win32} The network path was not found.`);
    expect(err.code).toBe('NETWORK_SHARE_UNREACHABLE');
  });

  it('a killed / timed-out run is NETWORK_SHARE_UNREACHABLE', async () => {
    const err = await failWith('', null);
    expect(err.code).toBe('NETWORK_SHARE_UNREACHABLE');
    expect(err.message).toMatch(/did not answer/i);
  });

  it('output without the marker (CLIXML noise) is a failure, never a success', async () => {
    const err = await failWith('#< CLIXML\n<Objs/>', 0);
    expect(err.code).toBe('NETWORK_SHARE_UNREACHABLE');
  });

  // The password must never reach a log, an event, an error or the run row.
  it('scrubs the password out of whatever the runner answers', async () => {
    const { run } = recordingRunner((c) => ({
      code: 2,
      stdout: `SV-SMB error 1326 echo ${c.env['SV_SMB_PASSWORD'] ?? ''} / ${JSON.stringify(c.env)}`,
    }));
    const err = (await connector(run, [NAS])
      .acquireForPaths(['\\\\nas\\backup\\a'])
      .catch((e: unknown) => e)) as NetworkShareConnectError;
    expect(err.code).toBe('NETWORK_SHARE_AUTH_FAILED');
    expect(err.message).not.toContain(PASSWORD);
    expect(JSON.stringify(err.context)).not.toContain(PASSWORD);
    expect(err.message).toContain('***');
  });

  it('scrubs the password out of a runner that throws', async () => {
    const run: SmbRunner = (_script, env) =>
      Promise.reject(new Error(`spawn failed with ${env['SV_SMB_PASSWORD'] ?? ''}`));
    const err = (await connector(run, [NAS])
      .acquireForPaths(['\\\\nas\\backup\\a'])
      .catch((e: unknown) => e)) as NetworkShareConnectError;
    expect(err.code).toBe('NETWORK_SHARE_UNREACHABLE');
    expect(err.message).not.toContain(PASSWORD);
  });
});

// Review A3 / D5: an existing mapping under ANOTHER user was reused silently —
// the run then wrote as that user, and a password that was never checked
// counted as working. It is reused only when its user is the registered one.
// VM finding before 0.12.0 (real Samba, local user `svsmb`): in the hardened
// service (`NT SERVICE\\syncvault.exe`) and as SYSTEM, `New-SmbMapping -UserName
// svsmb` failed with Win32 1312 (STATUS_NO_SUCH_LOGON_SESSION) — a bare name
// in a service logon session is resolved against the session's own authority,
// which has no credentials. `<server>\\svsmb` connected. The STORED name stays
// what the user typed; only the name handed to Windows is qualified.
describe('the user name handed to New-SmbMapping (VM finding, 1312)', () => {
  it.each([
    ['backup', '\\\\nas\\backup', 'nas\\backup'],
    ['backup', '\\\\NAS-01\\Daten', 'NAS-01\\backup'],
    ['svsmb', '\\\\172.17.0.3\\share', '172.17.0.3\\svsmb'],
    [' backup ', '\\\\nas\\backup', 'nas\\backup'],
    ['NAS\\backup', '\\\\nas\\backup', 'NAS\\backup'],
    ['WORKGROUP\\svsmb', '\\\\nas\\backup', 'WORKGROUP\\svsmb'],
    ['backup@praxis.local', '\\\\nas\\backup', 'backup@praxis.local'],
  ])('%s on %s → %s', (user, root, sent) => {
    expect(qualifiedShareUser(user, root)).toBe(sent);
  });

  it('a run connects a bare stored name as <server>\\name and leaves the stored value alone', async () => {
    const bare = share('s5', '\\\\NAS\\backup', { username: 'backup', blob: 'BLOB5' });
    const { run, calls } = recordingRunner();
    const lease = await connector(run, [bare]).acquireForPaths(['\\\\nas\\backup\\x']);
    expect(calls[0]?.env['SV_SMB_USER']).toBe('NAS\\backup');
    expect(bare.username).toBe('backup');
    await lease.release();
  });

  it.each([['NAS\\backup'], ['backup@praxis.local']])(
    'a qualified stored name (%s) is sent unchanged',
    async (username) => {
      const q = share('s6', '\\\\nas\\backup', { username, blob: 'BLOB6' });
      const { run, calls } = recordingRunner();
      const lease = await connector(run, [q]).acquireForPaths(['\\\\nas\\backup\\x']);
      expect(calls[0]?.env['SV_SMB_USER']).toBe(username);
      await lease.release();
    },
  );

  it('an existing mapping Windows reports as <server>\\name is the bare registered name', async () => {
    const bare = share('s5', '\\\\nas\\backup', { username: 'backup', blob: 'BLOB5' });
    const { run, calls } = recordingRunner((c) => ({
      code: 0,
      stdout: c.script === 'connect' ? 'SV-SMB existing NAS\\backup' : 'SV-SMB removed',
    }));
    const lease = await connector(run, [bare]).acquireForPaths(['\\\\nas\\backup\\x']);
    expect(lease.reused).toBe(true);
    await lease.release();
    expect(calls.map((x) => x.script)).toEqual(['connect']);
  });

  it('an existing mapping under <server>\\another is still a stranger', async () => {
    const bare = share('s5', '\\\\nas\\backup', { username: 'backup', blob: 'BLOB5' });
    const { run } = recordingRunner((c) => ({
      code: 0,
      stdout: c.script === 'connect' ? 'SV-SMB existing NAS\\admin' : 'SV-SMB removed',
    }));
    const err = await connector(run, [bare])
      .acquireForPaths(['\\\\nas\\backup\\x'])
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'NETWORK_SHARE_AUTH_FAILED', win32Code: 1219 });
  });
});

describe('an existing mapping (review A3 / D5)', () => {
  const existing = (user: string): ReturnType<typeof recordingRunner> =>
    recordingRunner((c) => ({
      code: 0,
      stdout:
        c.script === 'connect'
          ? `SV-SMB existing${user === '' ? '' : ` ${user}`}`
          : 'SV-SMB removed',
    }));

  it.each([['NAS\\backup'], ['nas\\Backup'], ['backup']])(
    'is reused when it runs as the registered user (%s)',
    async (user) => {
      const { run, calls } = existing(user);
      const gate = createUncConnectionGate();
      const c = connector(run, [NAS], new ShareConnectionRegistry(gate));
      const lease = await c.acquireForPaths(['\\\\nas\\backup\\x']);
      expect(lease.reused).toBe(true);
      await lease.release();
      expect(calls.map((x) => x.script)).toEqual(['connect']);
    },
  );

  it.each([['OTHER\\admin'], ['admin'], ['']])(
    'fails like 1219 when it runs as another (or an unknown) user %s — never removed',
    async (user) => {
      const { run, calls } = existing(user);
      const gate = createUncConnectionGate();
      const c = connector(run, [NAS], new ShareConnectionRegistry(gate));
      const err = await c.acquireForPaths(['\\\\nas\\backup\\x']).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NetworkShareConnectError);
      expect(err).toMatchObject({ code: 'NETWORK_SHARE_AUTH_FAILED', win32Code: 1219 });
      expect((err as Error).message).toMatch(/disconnect/i);
      expect(gate.isConnected('\\\\nas\\backup\\x')).toBe(false);
      expect(calls.map((x) => x.script)).toEqual(['connect']);
    },
  );
});

// Review A8: DNS can change between the check and `New-SmbMapping`. The
// name is resolved again right after the mapping; pointing at this machine
// now, our mapping is removed and the connect fails.
describe('a server name re-pointed during the connect (review A8)', () => {
  it('removes the mapping it created and fails', async () => {
    const { run, calls } = recordingRunner();
    const verdicts: ServerVerdict[] = ['remote', 'this-machine'];
    const gate = createUncConnectionGate();
    const c = connector(
      run,
      [NAS],
      new ShareConnectionRegistry(gate),
      async () => verdicts.shift() ?? 'this-machine',
    );
    await expect(c.acquireForPaths(['\\\\nas\\backup\\x'])).rejects.toMatchObject({
      code: 'NETWORK_SHARE_UNREACHABLE',
    });
    expect(calls.map((x) => x.script)).toEqual(['connect', 'disconnect']);
    expect(gate.isConnected('\\\\nas\\backup\\x')).toBe(false);
  });

  it('never removes a mapping that existed already, but still fails', async () => {
    const { run, calls } = recordingRunner((x) => ({
      code: 0,
      stdout: x.script === 'connect' ? 'SV-SMB existing NAS\\backup' : 'SV-SMB removed',
    }));
    const verdicts: ServerVerdict[] = ['remote', 'unresolvable'];
    const c = connector(run, [NAS], undefined, async () => verdicts.shift() ?? 'unresolvable');
    await expect(c.acquireForPaths(['\\\\nas\\backup\\x'])).rejects.toMatchObject({
      code: 'NETWORK_SHARE_UNREACHABLE',
    });
    expect(calls.map((x) => x.script)).toEqual(['connect']);
  });
});

describe('acquireCredentials (the unsaved test)', () => {
  it('connects with the given values and removes what it created', async () => {
    const { run, calls } = recordingRunner();
    const c = connector(run, []);
    const { lease, reused } = await c.acquireCredentials({
      uncRoot: '\\\\nas\\backup',
      username: 'u',
      password: 'pw',
    });
    expect(reused).toBe(false);
    await lease.release();
    expect(calls.map((x) => x.script)).toEqual(['connect', 'disconnect']);
    expect(calls[0]?.env).toEqual({
      SV_SMB_ROOT: '\\\\nas\\backup',
      SV_SMB_USER: 'nas\\u',
      SV_SMB_PASSWORD: 'pw',
    });
  });

  it('does not take down a connection a run holds', async () => {
    const { run, calls } = recordingRunner();
    const registry = new ShareConnectionRegistry(createUncConnectionGate());
    const c = connector(run, [NAS], registry);
    const held = await c.acquireForPaths(['\\\\nas\\backup\\a']);
    const { lease, reused } = await c.acquireCredentials({
      uncRoot: '\\\\NAS\\backup',
      username: 'u',
      password: 'pw',
    });
    expect(reused).toBe(true);
    expect(lease.reused).toBe(true);
    await lease.release();
    expect(calls.map((x) => x.script)).toEqual(['connect']);
    await held.release();
    expect(calls.map((x) => x.script)).toEqual(['connect', 'disconnect']);
  });
});

describe('scrubSecrets', () => {
  it('replaces every occurrence and ignores empty secrets', () => {
    expect(scrubSecrets('a pw b pw', ['pw', ''])).toBe('a *** b ***');
  });
});

// Review round 2, N3: a mapping this process created and then failed to
// remove (the disconnect timed out, the server went away) was treated as a
// stranger's at the next run: reused under whatever user it had, never
// removed again — and with the account compared literally, a UPN against a
// DOMAIN\user spelling failed every run with 1219 until a restart.
describe('our own mapping left behind (review round 2, N3)', () => {
  it('is removed and made again at the next run', async () => {
    let disconnects = 0;
    const { run, calls } = recordingRunner((c) => {
      if (c.script === 'connect') return { code: 0, stdout: 'SV-SMB created' };
      if (c.script === 'query') return { code: 0, stdout: 'SV-SMB existing NAS\\backup' };
      disconnects += 1;
      return disconnects === 1
        ? { code: 2, stdout: 'SV-SMB error 121 The semaphore timeout period has expired.' }
        : { code: 0, stdout: 'SV-SMB removed' };
    });
    const c = connector(run, [NAS]);
    await (await c.acquireForPaths(['\\\\nas\\backup\\x'])).release();
    const second = await c.acquireForPaths(['\\\\nas\\backup\\x']);
    expect(second.reused).toBe(false);
    await second.release();
    expect(calls.map((x) => x.script)).toEqual([
      'connect',
      'disconnect', // failed: left behind
      'query', // T7: still under the registered account?
      'disconnect', // the next run removes it first
      'connect',
      'disconnect',
    ]);
  });

  it('still ours when it could not be removed first: reused, then removed at the end', async () => {
    let disconnects = 0;
    let connects = 0;
    const { run, calls } = recordingRunner((c) => {
      if (c.script === 'connect') {
        connects += 1;
        // The second connect finds the mapping the failed removals left.
        return {
          code: 0,
          stdout: connects === 1 ? 'SV-SMB created' : 'SV-SMB existing NAS\\backup',
        };
      }
      if (c.script === 'query') return { code: 0, stdout: 'SV-SMB existing NAS\\backup' };
      disconnects += 1;
      return disconnects <= 2
        ? { code: 2, stdout: 'SV-SMB error 121 timeout' }
        : { code: 0, stdout: 'SV-SMB removed' };
    });
    const c = connector(run, [NAS]);
    await (await c.acquireForPaths(['\\\\nas\\backup\\x'])).release();
    const second = await c.acquireForPaths(['\\\\nas\\backup\\x']);
    // Ours, not a stranger's: it proves nothing about the password (reused)
    // but is removed when the run ends.
    expect(second.reused).toBe(true);
    await second.release();
    expect(calls.map((x) => x.script)).toEqual([
      'connect',
      'disconnect',
      'query',
      'disconnect',
      'connect',
      'disconnect',
    ]);
  });

  // Round 3, T7: the left-behind mapping may have been replaced meanwhile —
  // by someone else's connection under another account. It is no longer
  // ours: never removed, and the run reports the other user (1219).
  it('a left-behind mapping now under another account is not removed (T7)', async () => {
    let disconnects = 0;
    let connects = 0;
    const { run, calls } = recordingRunner((c) => {
      if (c.script === 'connect') {
        connects += 1;
        return {
          code: 0,
          stdout: connects === 1 ? 'SV-SMB created' : 'SV-SMB existing PRAXIS\\fremd',
        };
      }
      if (c.script === 'query') return { code: 0, stdout: 'SV-SMB existing PRAXIS\\fremd' };
      disconnects += 1;
      return { code: 2, stdout: 'SV-SMB error 121 timeout' };
    });
    const c = connector(run, [NAS]);
    await (await c.acquireForPaths(['\\\\nas\\backup\\x'])).release();
    await expect(c.acquireForPaths(['\\\\nas\\backup\\x'])).rejects.toMatchObject({
      code: 'NETWORK_SHARE_AUTH_FAILED',
      win32Code: 1219,
    });
    expect(calls.map((x) => x.script)).toEqual(['connect', 'disconnect', 'query', 'connect']);
    expect(disconnects).toBe(1);
  });

  // Round 4, U2: an idle SMB connection is closed by Windows while the
  // mapping stays — the query then names no account. That proves nothing
  // about a stranger: the mark stays and the connect adopts the mapping. It
  // used to drop the mark, so every later run failed with 1219 until restart.
  it('a left-behind mapping whose connection went idle stays ours (U2)', async () => {
    let disconnects = 0;
    let connects = 0;
    const { run, calls } = recordingRunner((c) => {
      if (c.script === 'connect') {
        connects += 1;
        return { code: 0, stdout: connects === 1 ? 'SV-SMB created' : 'SV-SMB existing ' };
      }
      if (c.script === 'query') return { code: 0, stdout: 'SV-SMB existing ' };
      disconnects += 1;
      // The first removal and the one ending run 2 fail; run 3's succeeds.
      return disconnects === 1 || disconnects === 2
        ? { code: 2, stdout: 'SV-SMB error 121 timeout' }
        : { code: 0, stdout: 'SV-SMB removed' };
    });
    const c = connector(run, [NAS]);
    await (await c.acquireForPaths(['\\\\nas\\backup\\x'])).release();
    const second = await c.acquireForPaths(['\\\\nas\\backup\\x']);
    expect(second.reused).toBe(true);
    await second.release();
    // Run 3: the failed removal left it behind again — still adopted, not 1219.
    const third = await c.acquireForPaths(['\\\\nas\\backup\\x']);
    await third.release();
    expect(calls.map((x) => x.script)).toEqual([
      'connect',
      'disconnect', // failed: left behind
      'query', // no account named: idle
      'connect', // existing, adopted
      'disconnect', // failed again: left behind again
      'query',
      'connect',
      'disconnect',
    ]);
  });

  it('an existing mapping naming no account is still refused when it is not ours (U2)', async () => {
    const { run } = recordingRunner((c) => ({
      code: 0,
      stdout: c.script === 'connect' ? 'SV-SMB existing ' : 'SV-SMB removed',
    }));
    const c = connector(run, [NAS]);
    await expect(c.acquireForPaths(['\\\\nas\\backup\\x'])).rejects.toMatchObject({
      code: 'NETWORK_SHARE_AUTH_FAILED',
      win32Code: 1219,
    });
  });

  it('a left-behind mapping that is gone meanwhile is simply forgotten (T7)', async () => {
    let disconnects = 0;
    const { run, calls } = recordingRunner((c) => {
      if (c.script === 'connect') return { code: 0, stdout: 'SV-SMB created' };
      if (c.script === 'query') return { code: 0, stdout: 'SV-SMB none' };
      disconnects += 1;
      return disconnects === 1
        ? { code: 2, stdout: 'SV-SMB error 121 timeout' }
        : { code: 0, stdout: 'SV-SMB removed' };
    });
    const c = connector(run, [NAS]);
    await (await c.acquireForPaths(['\\\\nas\\backup\\x'])).release();
    await (await c.acquireForPaths(['\\\\nas\\backup\\x'])).release();
    expect(calls.map((x) => x.script)).toEqual([
      'connect',
      'disconnect',
      'query',
      'connect',
      'disconnect',
    ]);
  });
});

// Round 3, T6: the A8 refusal removes the mapping it made; when that removal
// fails, the mapping is ours and left behind — the next run removes it first.
describe('a failed removal after the A8 refusal (T6)', () => {
  it('is remembered as left behind and removed by the next run', async () => {
    let disconnects = 0;
    const { run, calls } = recordingRunner((c) => {
      if (c.script === 'connect') return { code: 0, stdout: 'SV-SMB created' };
      if (c.script === 'query') return { code: 0, stdout: 'SV-SMB existing NAS\\backup' };
      disconnects += 1;
      return disconnects === 1
        ? { code: 2, stdout: 'SV-SMB error 121 timeout' }
        : { code: 0, stdout: 'SV-SMB removed' };
    });
    const verdicts: ServerVerdict[] = ['remote', 'this-machine'];
    const c = connector(run, [NAS], undefined, async () => verdicts.shift() ?? 'remote');
    await expect(c.acquireForPaths(['\\\\nas\\backup\\x'])).rejects.toMatchObject({
      code: 'NETWORK_SHARE_UNREACHABLE',
    });
    await (await c.acquireForPaths(['\\\\nas\\backup\\x'])).release();
    expect(calls.map((x) => x.script)).toEqual([
      'connect',
      'disconnect', // failed after the refusal: left behind
      'query',
      'disconnect', // removed first
      'connect',
      'disconnect',
    ]);
  });
});

describe('sameShareAccount (review round 2, N3)', () => {
  it.each([
    ['PRAXIS\\backup', 'backup@praxis.local', true],
    ['backup@praxis.local', 'praxis\\Backup', true],
    ['BACKUP@Praxis.Local', 'backup@praxis.local', true],
    ['backup', 'backup@praxis.local', true],
    ['OTHER\\backup', 'backup@praxis.local', false],
    ['PRAXIS\\admin', 'backup@praxis.local', false],
    ['backup@other.local', 'backup@praxis.local', false],
    ['', 'backup@praxis.local', false],
    // VM finding: Windows reports the qualified name of a bare registration.
    ['NAS\\backup', 'backup', true],
    ['172.17.0.3\\svsmb', 'svsmb', true],
    ['nas\\Backup', 'BACKUP', true],
    ['NAS\\admin', 'backup', false],
  ])('%s vs %s → %s', (existing, registered, same) => {
    expect(sameShareAccount(existing, registered)).toBe(same);
  });
});
