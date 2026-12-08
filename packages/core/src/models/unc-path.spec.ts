// ---------------------------------------------------------------------------
// SyncVault — plain UNC paths (WP10, network shares)
// ---------------------------------------------------------------------------
// Pure string logic, no filesystem: runs the same on every host. The policy
// (`file-path-policy.ts`) and the share registry both build on it.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { parseUncPath, parseUncRoot, isUncPathWithin, findShareFor } from './unc-path.js';

describe('parseUncPath', () => {
  it('splits a plain share path into server, share and tail', () => {
    const r = parseUncPath('\\\\NAS\\Backup\\Praxis\\2026');
    expect(r).toEqual({
      ok: true,
      value: {
        server: 'NAS',
        share: 'Backup',
        root: '\\\\NAS\\Backup',
        key: '\\\\nas\\backup',
        path: '\\\\NAS\\Backup\\Praxis\\2026',
      },
    });
  });

  it.each([
    ['host name', '\\\\nas-01.local\\data'],
    ['NetBIOS name with underscore', '\\\\PRAXIS_NAS\\data'],
    ['IPv4', '\\\\192.168.178.44\\backup'],
    ['IPv6 literal', '\\\\fe80--1s4.ipv6-literal.net\\backup'],
    ['hidden user share', '\\\\nas\\daten$'],
    ['trailing separator', '\\\\nas\\data\\'],
    ['forward slashes after the prefix', '\\\\nas\\data/sub/dir'],
  ])('accepts a %s', (_label, input) => {
    expect(parseUncPath(input).ok).toBe(true);
  });

  it('normalises the tail (dot segments collapse, never above the share)', () => {
    const r = parseUncPath('\\\\nas\\data\\a\\..\\..\\..\\b');
    expect(r.ok && r.value.path).toBe('\\\\nas\\data\\b');
  });

  it.each([
    ['a drive path', 'C:\\Users', 'not-unc'],
    ['a POSIX path', '/srv/share', 'not-unc'],
    ['the forward-slash spelling', '//nas/data', 'not-unc'],
    ['a mixed spelling', '\\/nas/data', 'not-unc'],
    ['Win32 file namespace', '\\\\?\\C:\\x', 'device-path'],
    ['Win32 file namespace UNC', '\\\\?\\UNC\\nas\\data', 'device-path'],
    ['Win32 device namespace', '\\\\.\\PHYSICALDRIVE0', 'device-path'],
    ['a server without share', '\\\\nas', 'bad-share'],
    ['an empty server', '\\\\\\data', 'bad-server'],
    ['a server with a space', '\\\\my nas\\data', 'bad-server'],
    ['a server with a colon', '\\\\nas:445\\data', 'bad-server'],
    ['a server label starting with a hyphen', '\\\\-nas\\data', 'bad-server'],
    ['an administrative drive share', '\\\\nas\\C$', 'admin-share'],
    ['ADMIN$', '\\\\nas\\admin$', 'admin-share'],
    ['IPC$', '\\\\nas\\IPC$\\x', 'admin-share'],
    ['print$', '\\\\nas\\PRINT$', 'admin-share'],
    ['a share with a reserved character', '\\\\nas\\da*ta', 'bad-share'],
    ['a share with a trailing dot', '\\\\nas\\data.', 'bad-share'],
    ['an alternate data stream', '\\\\nas\\data\\file.txt:hidden', 'bad-segment'],
    ['a segment with a trailing space', '\\\\nas\\data\\dir \\x', 'bad-segment'],
    ['a null byte', '\\\\nas\\data\\a\0b', 'bad-segment'],
  ])('refuses %s', (_label, input, reason) => {
    expect(parseUncPath(input)).toEqual({ ok: false, reason });
  });
});

describe('parseUncRoot', () => {
  it('accepts a share root, with or without trailing separator', () => {
    expect(parseUncRoot('\\\\nas\\data')).toMatchObject({
      ok: true,
      value: { root: '\\\\nas\\data' },
    });
    expect(parseUncRoot('\\\\nas\\data\\')).toMatchObject({
      ok: true,
      value: { root: '\\\\nas\\data' },
    });
  });

  it('refuses a folder below the share', () => {
    expect(parseUncRoot('\\\\nas\\data\\sub')).toEqual({ ok: false, reason: 'below-share' });
  });

  it('passes the path refusals through', () => {
    expect(parseUncRoot('\\\\nas\\C$')).toEqual({ ok: false, reason: 'admin-share' });
  });
});

describe('isUncPathWithin', () => {
  it('compares server and share case-insensitively', () => {
    expect(isUncPathWithin('\\\\NAS\\S\\a\\b', '\\\\nas\\s\\a')).toBe(true);
    expect(isUncPathWithin('\\\\nas\\s\\a', '\\\\NAS\\S\\a')).toBe(true);
    expect(isUncPathWithin('\\\\nas\\s', '\\\\nas\\s\\')).toBe(true);
  });

  it('does not take a name prefix for a parent', () => {
    expect(isUncPathWithin('\\\\nas\\s\\ab', '\\\\nas\\s\\a')).toBe(false);
    expect(isUncPathWithin('\\\\nas\\s2\\a', '\\\\nas\\s')).toBe(false);
    expect(isUncPathWithin('\\\\nas2\\s\\a', '\\\\nas\\s')).toBe(false);
  });

  it('is false for anything that is not a plain UNC path', () => {
    expect(isUncPathWithin('C:\\x', '\\\\nas\\s')).toBe(false);
    expect(isUncPathWithin('\\\\nas\\s\\x', 'C:\\')).toBe(false);
    expect(isUncPathWithin('\\\\?\\UNC\\nas\\s\\x', '\\\\nas\\s')).toBe(false);
  });
});

describe('findShareFor', () => {
  const shares = [
    { id: 'a', uncRoot: '\\\\nas\\backup' },
    { id: 'b', uncRoot: '\\\\NAS\\Fotos' },
  ];

  it('finds the registered share a path lies under', () => {
    expect(findShareFor('\\\\Nas\\fotos\\2026\\x.jpg', shares)?.id).toBe('b');
    expect(findShareFor('\\\\nas\\backup', shares)?.id).toBe('a');
  });

  it('answers undefined for an unregistered share or a local path', () => {
    expect(findShareFor('\\\\nas\\other\\x', shares)).toBeUndefined();
    expect(findShareFor('M:\\backup', shares)).toBeUndefined();
  });
});
