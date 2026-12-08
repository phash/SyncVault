// ---------------------------------------------------------------------------
// SyncVault — connecting registered network shares around a run (WP10 10b)
// ---------------------------------------------------------------------------
// PowerShell is never started here: every spec injects the runner and checks
// what the connector asked it to do, and when.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import type { NetworkShare } from '@syncvault/core';
import {
  createShareConnector,
  NetworkShareConnectError,
  ShareConnectionRegistry,
  SMB_CONNECT_SCRIPT,
  SMB_DISCONNECT_SCRIPT,
  scrubSecrets,
  type SmbRunner,
} from './network-share-connect.js';

const PASSWORD = 'p\'a"s$s`w;o)r(d|&ö';

function share(
  id: string,
  uncRoot: string,
  creds: { username?: string; blob?: string } = {},
): NetworkShare & { blob: string | null } {
  return {
    id,
    uncRoot,
    username: creds.username ?? null,
    hasPassword: creds.blob !== undefined,
    createdAt: 0,
    updatedAt: 0,
    blob: creds.blob ?? null,
  };
}

const NAS = share('s1', '\\\\nas\\backup', { username: 'NAS\\backup', blob: 'BLOB1' });
const OTHER = share('s2', '\\\\files\\data', { username: 'svc', blob: 'BLOB2' });
const OPEN = share('s3', '\\\\public\\open'); // no credentials: process identity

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
  script: 'connect' | 'disconnect';
  env: Record<string, string>;
}

/** A runner that answers per script; records every call. */
function recordingRunner(
  answer: (call: Call) => { code: number | null; stdout: string } = (c) => ({
    code: 0,
    stdout: c.script === 'connect' ? 'SV-SMB created' : 'SV-SMB removed',
  }),
): { run: SmbRunner; calls: Call[] } {
  const calls: Call[] = [];
  const run: SmbRunner = async (script, env) => {
    const call: Call = {
      script: script === SMB_CONNECT_SCRIPT ? 'connect' : 'disconnect',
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
  registry = new ShareConnectionRegistry(),
): ReturnType<typeof createShareConnector> {
  return createShareConnector({
    platform: 'win32',
    run,
    shares: store(shares),
    secrets,
    registry,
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
    for (const script of [SMB_CONNECT_SCRIPT, SMB_DISCONNECT_SCRIPT]) {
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

  it('removes only by remote path, forced, without touching the profile', () => {
    expect(SMB_DISCONNECT_SCRIPT).toContain('Remove-SmbMapping -RemotePath');
    expect(SMB_DISCONNECT_SCRIPT).toContain('-Force');
    expect(SMB_DISCONNECT_SCRIPT).toContain('-UpdateProfile:$false');
    expect(SMB_DISCONNECT_SCRIPT).not.toContain('-LocalPath');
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

  it('needsConnect answers synchronously: only paths on a credentialed share', () => {
    const c = connector(recordingRunner().run);
    expect(c.needsConnect(['\\\\NAS\\backup\\x', 'D:\\x'])).toBe(true);
    expect(c.needsConnect(['\\\\public\\open\\x', 'D:\\x', '\\\\other\\s'])).toBe(false);
    const linux = createShareConnector({
      platform: 'linux',
      run: recordingRunner().run,
      shares: store([NAS]),
      secrets,
      registry: new ShareConnectionRegistry(),
    });
    expect(linux.needsConnect(['\\\\nas\\backup\\x'])).toBe(false);
  });

  it('makes no call for a share without credentials or for local paths', async () => {
    const { run, calls } = recordingRunner();
    const lease = await connector(run).acquireForPaths([
      '\\\\public\\open\\x',
      'D:\\praxisdaten',
      '\\\\unregistered\\share\\x',
    ]);
    await lease.release();
    expect(calls).toEqual([]);
  });

  it('reuses a connection that exists already and does not remove it afterwards', async () => {
    const { run, calls } = recordingRunner((c) => ({
      code: 0,
      stdout: c.script === 'connect' ? 'SV-SMB existing' : 'SV-SMB removed',
    }));
    const lease = await connector(run).acquireForPaths(['\\\\nas\\backup\\x']);
    await lease.release();
    expect(calls.map((c) => c.script)).toEqual(['connect']);
  });

  it('ref-counts two concurrent runs on one share: one connect, one removal after the last', async () => {
    const { run, calls } = recordingRunner();
    const registry = new ShareConnectionRegistry();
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
    const registry = new ShareConnectionRegistry();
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
    const registry = new ShareConnectionRegistry();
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
      registry: new ShareConnectionRegistry(),
    });
    expect(c.supported).toBe(false);
    await (await c.acquireForPaths(['\\\\nas\\backup\\a'])).release();
    expect(calls).toEqual([]);
  });

  it('a password that cannot be decrypted is NETWORK_SHARE_SECRET_UNREADABLE, nothing run', async () => {
    const { run, calls } = recordingRunner();
    const c = createShareConnector({
      platform: 'win32',
      run,
      shares: store([NAS]),
      secrets: { unprotect: () => Promise.reject(new Error('Key not valid for use')) },
      registry: new ShareConnectionRegistry(),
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
      SV_SMB_USER: 'u',
      SV_SMB_PASSWORD: 'pw',
    });
  });

  it('does not take down a connection a run holds', async () => {
    const { run, calls } = recordingRunner();
    const registry = new ShareConnectionRegistry();
    const c = connector(run, [NAS], registry);
    const held = await c.acquireForPaths(['\\\\nas\\backup\\a']);
    const { lease, reused } = await c.acquireCredentials({
      uncRoot: '\\\\NAS\\backup',
      username: 'u',
      password: 'pw',
    });
    expect(reused).toBe(true);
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
