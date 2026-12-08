// ---------------------------------------------------------------------------
// SyncVault — a network share on THIS machine is refused (WP10 10b)
// ---------------------------------------------------------------------------
// `\\localhost\c` or `\\<own name>\windows` would let a client reach folders
// the OS denylist refuses (C:\Windows, other profiles) through the UNC back
// door: the path policy compares the UNC spelling, never the local folder
// behind it.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import {
  checkShareServer,
  isThisMachineShare,
  resolveShareAddresses,
  type MachineIdentity,
} from './network-share-self.js';

const HOST: MachineIdentity = {
  names: ['PRAXIS-PC', 'praxis-pc.praxis.local'],
  addresses: ['192.168.1.5', 'fe80::1c2b:3aff:fe4d:5e6f'],
};

describe('isThisMachineShare', () => {
  it.each([
    '\\\\localhost\\share',
    '\\\\LOCALHOST\\share',
    '\\\\localhost.\\share',
    '\\\\foo.localhost\\share',
    '\\\\127.0.0.1\\share',
    '\\\\127.1.2.3\\share',
    '\\\\127.1\\share',
    '\\\\2130706433\\share',
    '\\\\0x7f.1\\share',
    '\\\\0.0.0.0\\share',
    '\\\\0\\share',
    '\\\\--1.ipv6-literal.net\\share',
    '\\\\0--1.ipv6-literal.net\\share',
    '\\\\0-0-0-0-0-0-0-1.ipv6-literal.net\\share',
    '\\\\--.ipv6-literal.net\\share',
    '\\\\--ffff-7f00-1.ipv6-literal.net\\share',
    '\\\\praxis-pc\\share',
    '\\\\PRAXIS-PC\\share',
    '\\\\praxis-pc.praxis.local\\share',
    '\\\\Praxis-PC.other.suffix\\share',
    '\\\\192.168.1.5\\share',
    '\\\\fe80--1c2b-3aff-fe4d-5e6f.ipv6-literal.net\\share',
    '\\\\.\\share',
    '\\\\?\\UNC\\localhost\\share',
    '\\\\.\\C:\\Windows',
  ])('refuses %s', (root) => {
    expect(isThisMachineShare(root, HOST)).toBe(true);
  });

  it.each([
    '\\\\nas\\backup',
    '\\\\NAS.praxis.local\\backup',
    '\\\\192.168.1.44\\backup',
    '\\\\praxis-pc2\\share',
    '\\\\128.0.0.1\\share',
    '\\\\localhostx\\share',
  ])('allows %s', (root) => {
    expect(isThisMachineShare(root, HOST)).toBe(false);
  });
});

// Security review on 10b: the literal check misses a NAME that resolves to
// this machine (hosts file, a DNS record for 127.0.0.1 or an own address).
describe('checkShareServer (name resolution)', () => {
  const lookupOf = (...addresses: string[]) =>
    vi.fn(async (_host: string) => addresses.map((address) => ({ address })));

  it('a literal loopback / own name is this machine without any lookup', async () => {
    const lookup = lookupOf('10.0.0.1');
    await expect(checkShareServer('\\\\localhost\\x', { lookup, machine: HOST })).resolves.toBe(
      'this-machine',
    );
    expect(lookup).not.toHaveBeenCalled();
  });

  it('an IP literal of another machine needs no lookup', async () => {
    const lookup = lookupOf('127.0.0.1');
    await expect(checkShareServer('\\\\192.168.1.20\\x', { lookup, machine: HOST })).resolves.toBe(
      'remote',
    );
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each([
    ['127.0.0.1'],
    ['127.5.5.5'],
    ['::1'],
    ['0.0.0.0'],
    ['::'],
    ['::ffff:127.0.0.1'],
    ['192.168.1.5'],
    ['FE80::1C2B:3AFF:FE4D:5E6F'],
  ])('a name resolving to %s is this machine', async (address) => {
    await expect(
      checkShareServer('\\\\nas\\x', { lookup: lookupOf('192.168.1.20', address), machine: HOST }),
    ).resolves.toBe('this-machine');
  });

  it('a name resolving only to other machines is remote, asked with the server name', async () => {
    const lookup = lookupOf('192.168.1.20', 'fd00::20');
    await expect(checkShareServer('\\\\NAS\\x', { lookup, machine: HOST })).resolves.toBe('remote');
    expect(lookup).toHaveBeenCalledWith('nas');
  });

  it('a name that does not resolve (error, empty, timeout) is unresolvable', async () => {
    await expect(
      checkShareServer('\\\\nohost\\x', {
        lookup: vi.fn(async () => {
          throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
        }),
        machine: HOST,
      }),
    ).resolves.toBe('unresolvable');
    await expect(
      checkShareServer('\\\\nohost\\x', { lookup: lookupOf(), machine: HOST }),
    ).resolves.toBe('unresolvable');
    await expect(
      checkShareServer('\\\\slow\\x', {
        lookup: () => new Promise(() => undefined),
        machine: HOST,
        timeoutMs: 5,
      }),
    ).resolves.toBe('unresolvable');
  });
});

// Review A8: an IPv4-mapped IPv6 answer (`::ffff:192.168.1.5`) was compared
// in its IPv6 form against the machine's IPv4 address and passed as remote.
describe('IPv4-mapped IPv6 addresses (review A8)', () => {
  const lookupOf = (...addresses: string[]) =>
    vi.fn(async (_host: string) => addresses.map((address) => ({ address })));

  it.each([['::ffff:192.168.1.5'], ['::FFFF:c0a8:105'], ['::ffff:0:192.168.1.5']])(
    'a name resolving to %s (this machine, mapped) is this machine',
    async (address) => {
      await expect(
        checkShareServer('\\\\nas\\x', { lookup: lookupOf(address), machine: HOST }),
      ).resolves.toBe('this-machine');
    },
  );

  it('a mapped literal of this machine is this machine', () => {
    expect(isThisMachineShare('\\\\--ffff-c0a8-105.ipv6-literal.net\\x', HOST)).toBe(true);
  });
});

// Review A5: the identity of a share's server for the duplicate check.
describe('resolveShareAddresses (review A5)', () => {
  const lookupOf = (...addresses: string[]) =>
    vi.fn(async (_host: string) => addresses.map((address) => ({ address })));

  it('answers the canonical addresses a name resolves to (mapped IPv4 unmapped)', async () => {
    await expect(
      resolveShareAddresses('\\\\NAS\\s', {
        lookup: lookupOf('192.168.1.20', '::ffff:192.168.1.20', 'FD00::20'),
      }),
    ).resolves.toEqual(['192.168.1.20', '[fd00::20]']);
  });

  it('answers an address literal without a lookup', async () => {
    const lookup = lookupOf('10.0.0.1');
    await expect(resolveShareAddresses('\\\\192.168.1.20\\s', { lookup })).resolves.toEqual([
      '192.168.1.20',
    ]);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('answers undefined when the name does not resolve', async () => {
    await expect(
      resolveShareAddresses('\\\\nohost\\s', { lookup: lookupOf() }),
    ).resolves.toBeUndefined();
    await expect(
      resolveShareAddresses('\\\\nohost\\s', {
        lookup: vi.fn(async () => {
          throw new Error('ENOTFOUND');
        }),
      }),
    ).resolves.toBeUndefined();
  });
});
