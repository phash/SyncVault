// ---------------------------------------------------------------------------
// SyncVault — Windows ACL building blocks (virtual service account, SEC-6)
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import {
  aclReportScript,
  grantServiceAccessArgs,
  isLockedDown,
  parseAclReport,
  protectedDirectoryAclScript,
  SERVICE_ACCOUNT,
  serviceSid,
} from './windows-acl.js';

describe('serviceSid', () => {
  it('matches the SID Windows itself gives a known service', () => {
    // `sc showsid TrustedInstaller` on any Windows — a published constant.
    expect(serviceSid('TrustedInstaller')).toBe(
      'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464',
    );
  });

  it('is case-insensitive in the service name, like the SCM', () => {
    expect(serviceSid('SYNCVAULT.EXE')).toBe(serviceSid('syncvault.exe'));
  });

  it('names the virtual account after the SCM key', () => {
    expect(SERVICE_ACCOUNT).toBe('NT SERVICE\\syncvault.exe');
  });
});

describe('protectedDirectoryAclScript with the service account', () => {
  it('grants exactly SYSTEM, Administrators and the extra SIDs', () => {
    const sid = serviceSid();
    const script = protectedDirectoryAclScript('C:\\ProgramData\\SyncVault', [sid]);
    expect(script).toContain(`foreach ($sid in 'S-1-5-18', 'S-1-5-32-544', '${sid}')`);
  });

  it('refuses anything that is not a SID — it runs with full privileges', () => {
    expect(() =>
      protectedDirectoryAclScript('C:\\x', ["S-1-5-18'; Remove-Item C:\\ ;'"]),
    ).toThrow();
  });
});

describe('grantServiceAccessArgs', () => {
  it('grants modify, inheritable, to the service SID only', () => {
    expect(grantServiceAccessArgs('D:\\Backups', 'S-1-5-80-1-2-3-4-5')).toEqual([
      'D:\\Backups',
      '/grant',
      '*S-1-5-80-1-2-3-4-5:(OI)(CI)M',
      '/C',
      '/L',
      '/Q',
    ]);
  });
});

describe('ACL verification for the unprivileged service', () => {
  const sid = serviceSid();
  const good = [
    'OWNER S-1-5-32-544',
    'PROTECTED True',
    'ACE S-1-5-18 Allow',
    `ACE ${sid} Allow`,
  ].join('\r\n');

  it('accepts the directory `service install` leaves behind', () => {
    const report = parseAclReport(good);
    expect(report).not.toBeNull();
    expect(isLockedDown(report!, ['S-1-5-18', 'S-1-5-32-544', sid])).toBe(true);
  });

  it('refuses an inherited ACL, a foreign owner or an extra ACE', () => {
    const allowed = ['S-1-5-18', 'S-1-5-32-544', sid];
    const inherited = parseAclReport(good.replace('PROTECTED True', 'PROTECTED False'))!;
    const userOwned = parseAclReport(
      good.replace('OWNER S-1-5-32-544', 'OWNER S-1-5-21-1-2-3-1001'),
    )!;
    const usersAce = parseAclReport(`${good}\r\nACE S-1-5-32-545 Allow`)!;
    expect(isLockedDown(inherited, allowed)).toBe(false);
    expect(isLockedDown(userOwned, allowed)).toBe(false);
    expect(isLockedDown(usersAce, allowed)).toBe(false);
  });

  it('treats unreadable output as not verified', () => {
    expect(parseAclReport('Get-Acl : Access is denied')).toBeNull();
  });

  it('takes the path from the environment, not from the script text', () => {
    // Never spliced in: the path is read from the environment.
    expect(aclReportScript()).toContain('-LiteralPath $env:SV_ACL_TARGET');
  });
});
