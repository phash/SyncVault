// ---------------------------------------------------------------------------
// SyncVault — a network share on THIS machine is refused (WP10 10b)
// ---------------------------------------------------------------------------
// `\\localhost\c` or `\\<own name>\windows` would let a client reach folders
// the OS denylist refuses (C:\Windows, other profiles) through the UNC back
// door: the path policy compares the UNC spelling, never the local folder
// behind it.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { isThisMachineShare, type MachineIdentity } from './network-share-self.js';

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
