// ---------------------------------------------------------------------------
// SyncVault — Windows ACL building blocks (virtual service account, SEC-6)
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import {
  ACL_READ_TIMEOUT_MS,
  aclReadFailureCause,
  aclReportScript,
  readAclReportRetrying,
  ownedFileReadScript,
  parseOwnedFileRead,
  createProtectedDirectoryScript,
  grantServiceAccessArgs,
  revokeServiceAccessArgs,
  grantsModify,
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
    expect(script).toContain(`foreach ($sid in 'S-1-5-18', 'S-1-5-32-544') {`);
    expect(script).toContain(`foreach ($sid in '${sid}') {`);
  });

  // F9 (review 2026-10-04): the service SID held FullControl — including
  // WRITE_DAC and WRITE_OWNER — on its own data dir, so a compromised service
  // could re-permission the directory it is meant to be confined to. Modify is
  // all it needs; FullControl stays with SYSTEM and Administrators.
  it('gives the extra SIDs Modify, never FullControl (F9)', () => {
    const sid = serviceSid();
    for (const script of [
      protectedDirectoryAclScript('C:\\ProgramData\\SyncVault', [sid]),
      createProtectedDirectoryScript([sid]),
    ]) {
      const extra =
        new RegExp(`foreach \\(\\$sid in '${sid}'\\) \\{[^}]*\\}`).exec(script)?.[0] ?? '';
      expect(extra).toContain("'Modify'");
      expect(extra).not.toContain('FullControl');
      const admins =
        /foreach \(\$sid in 'S-1-5-18', 'S-1-5-32-544'\) \{[^}]*\}/.exec(script)?.[0] ?? '';
      expect(admins).toContain("'FullControl'");
    }
  });

  it('builds the ACL the same way whether it creates or re-applies (F11)', () => {
    const sid = serviceSid();
    const apply = protectedDirectoryAclScript('C:\\x', [sid]).split('; ');
    const create = createProtectedDirectoryScript([sid]).split('; ');
    // Everything but the last statement (Set-Acl vs CreateDirectory) is shared.
    expect(apply.slice(0, -1)).toEqual(create.slice(0, -1));
    expect(create.at(-1)).toContain('CreateDirectory($env:SV_DIR, $acl)');
  });

  it('no extra foreach at all without extra SIDs', () => {
    expect(protectedDirectoryAclScript('C:\\x').match(/foreach/g)).toHaveLength(1);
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

  // Field feedback 2026-12 #8: a folder that is only read gets Read & execute.
  // Review B1 (pre-0.12.0): ADDITIVE `/grant`, never `/grant:r` — `/grant:r`
  // replaced the SID's explicit ACE and so stripped a Modify another use of
  // the folder (photo destination, config backup) needed.
  it('grants read & execute for a read-only folder, additively (never /grant:r)', () => {
    expect(grantServiceAccessArgs('E:\\T2medBackup', 'S-1-5-80-1-2-3-4-5', 'read')).toEqual([
      'E:\\T2medBackup',
      '/grant',
      '*S-1-5-80-1-2-3-4-5:(OI)(CI)RX',
      '/C',
      '/L',
      '/Q',
    ]);
  });

  // An upgrade to Modify must never be blocked or reduced by an RX ACE: a
  // plain `/grant` adds (icacls merges it into the SID's ACE).
  it('modify is additive, never /grant:r, never /T', () => {
    const args = grantServiceAccessArgs('D:\\Backups', 'S-1-5-80-1-2-3-4-5', 'modify');
    expect(args[1]).toBe('/grant');
    expect(args).not.toContain('/T');
    for (const right of ['read', 'modify'] as const) {
      expect(grantServiceAccessArgs('D:\\x', 'S-1-5-80-1-2-3-4-5', right)).not.toContain(
        '/grant:r',
      );
    }
    expect(grantServiceAccessArgs('D:\\x', 'S-1-5-80-1-2-3-4-5', 'read')).not.toContain('/T');
  });
});

// Review 2026-11-12 #190: a real uninstall left the service SID's inheritable
// Modify ACE on every granted job folder.
describe('revokeServiceAccessArgs', () => {
  it('removes the service SID grant, never walking with /T, never through a link', () => {
    const args = revokeServiceAccessArgs('D:\\Daten', 'S-1-5-80-1-2-3-4-5');
    expect(args).toEqual(['D:\\Daten', '/remove:g', '*S-1-5-80-1-2-3-4-5', '/C', '/L', '/Q']);
    expect(args).not.toContain('/T');
  });

  it('refuses anything that is not a SID', () => {
    expect(() => revokeServiceAccessArgs('D:\\Daten', 'Everyone')).toThrow();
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

// F10 (review 2026-10-04): classifyFolders counted ANY Allow ACE of the
// service SID as "granted" — a read-only ACE included — and the switch then
// broke every backup INTO that folder.
describe('grantsModify', () => {
  const sid = serviceSid();
  it('accepts what grantServiceAccessArgs grants: (OI)(CI) Modify', () => {
    // FileSystemRights Modify|Synchronize as Get-Acl reports it, inheritance 3.
    expect(grantsModify({ sid, type: 'Allow', rights: 0x1301bf, inheritance: 3 })).toBe(true);
    expect(grantsModify({ sid, type: 'Allow', rights: 0x1f01ff, inheritance: 3 })).toBe(true);
    expect(grantsModify({ sid, type: 'Allow', rights: 0x10000000, inheritance: 3 })).toBe(true);
  });

  it('refuses read-only, deny, inherit-only and non-inheritable ACEs', () => {
    expect(grantsModify({ sid, type: 'Allow', rights: 0x1200a9, inheritance: 3 })).toBe(false);
    expect(grantsModify({ sid, type: 'Deny', rights: 0x1301bf, inheritance: 3 })).toBe(false);
    expect(
      grantsModify({ sid, type: 'Allow', rights: 0x1301bf, inheritance: 3, inheritOnly: true }),
    ).toBe(false);
    expect(grantsModify({ sid, type: 'Allow', rights: 0x1301bf, inheritance: 0 })).toBe(false);
    expect(grantsModify({ sid, type: 'Allow' })).toBe(false);
  });

  it('reads the inheritance flags from the ACL report', () => {
    const report = parseAclReport(
      ['OWNER S-1-5-32-544', 'PROTECTED False', `ACE ${sid} Allow 1245631 0 3`].join('\n'),
    );
    expect(report?.aces[0]).toEqual({
      sid,
      type: 'Allow',
      rights: 1245631,
      inheritOnly: false,
      inheritance: 3,
    });
    expect(aclReportScript()).toContain('InheritanceFlags');
  });
});

describe('aclReportScript / protectedDirectoryAclScript docs (F11)', () => {
  it('has no duplicated comment lines in the report script source', () => {
    const src = readFileSync(new URL('./windows-acl.ts', import.meta.url), 'utf8');
    const block = src.slice(
      src.indexOf('export function aclReportScript'),
      src.indexOf('export interface AclReport'),
    );
    const comments = block
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('//'));
    expect(new Set(comments).size).toBe(comments.length);
    expect(block).not.toMatch(
      /mask; `1` when the ACE is inherit-only[\s\S]*mask; `1` when the ACE is inherit-only/,
    );
    expect(src).not.toMatch(/`'` is\s*\n?\s*\*?\s*doubled/);
  });
});

// Security review 2026-10-04: checking a file's owner and then reading it by
// path is a TOCTOU — the file can be swapped in between. One handle answers
// both questions.
describe('ownedFileReadScript', () => {
  it('reads owner and content through ONE open handle, path from the environment', () => {
    const script = ownedFileReadScript();
    expect(script).toContain('$env:SV_ACL_TARGET');
    expect(script).toContain('[System.IO.File]::Open(');
    expect(script).toContain('.GetAccessControl()');
    // Read from the same stream, never re-opened by path.
    expect(script).not.toMatch(/Get-Content|ReadAllText|Get-Acl/);
  });

  it('parses owner and base64 content', () => {
    const content = Buffer.from('{"clientId":"c","token":"t"}', 'utf8').toString('base64');
    expect(parseOwnedFileRead(`OWNER S-1-5-32-544\r\nCONTENT ${content}\r\n`)).toEqual({
      owner: 'S-1-5-32-544',
      content: '{"clientId":"c","token":"t"}',
    });
  });

  it('is null for anything incomplete', () => {
    expect(parseOwnedFileRead('OWNER S-1-5-18\n')).toBeNull();
    expect(parseOwnedFileRead('CONTENT e30=\n')).toBeNull();
    expect(parseOwnedFileRead('')).toBeNull();
  });
});

// 0.12.0 VM smoke: under load the Get-Acl PowerShell timed out and the data
// dir was refused as "can be renamed … by a standard user". The cause is named.
describe('aclReadFailureCause', () => {
  it('names a timeout (execFileSync kills the child: ETIMEDOUT)', () => {
    const err = Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), {
      code: 'ETIMEDOUT',
      signal: 'SIGTERM',
      status: null,
    });
    expect(aclReadFailureCause(err)).toBe('timeout');
  });

  it('names the PowerShell exit code', () => {
    expect(aclReadFailureCause(Object.assign(new Error('failed'), { status: 1 }))).toBe(
      'PowerShell exit 1',
    );
  });

  it('names a spawn error code, and falls back to "error"', () => {
    expect(aclReadFailureCause(Object.assign(new Error('x'), { code: 'ENOENT' }))).toBe('ENOENT');
    expect(aclReadFailureCause('weird')).toBe('error');
  });
});

// VM before 0.12.0: under host load the 30 s Get-Acl read timed out, `service
// install` refused the data dir (`security-unreadable`) and the service stayed
// registered but stopped. 90 s and ONE retry on a timeout; still fails closed.
describe('readAclReportRetrying', () => {
  const REPORT = 'OWNER S-1-5-32-544\nPROTECTED True\nACE S-1-5-18 Allow 2032127 0 3\n';
  const timedOut = (): never => {
    throw Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), {
      code: 'ETIMEDOUT',
      status: null,
    });
  };

  it('allows each read 90 s', () => {
    expect(ACL_READ_TIMEOUT_MS).toBe(90_000);
    const seen: number[] = [];
    readAclReportRetrying((t) => {
      seen.push(t);
      return REPORT;
    });
    expect(seen).toEqual([90_000]);
  });

  it('retries once after a timeout and accepts the second answer', () => {
    let calls = 0;
    const result = readAclReportRetrying(() => (++calls === 1 ? timedOut() : REPORT));
    expect(calls).toBe(2);
    expect(result.failure).toBeNull();
    expect(result.report?.owner).toBe('S-1-5-32-544');
  });

  it('fails closed after two timeouts (the caller refuses: security-unreadable)', () => {
    let calls = 0;
    const result = readAclReportRetrying(() => {
      calls++;
      return timedOut();
    });
    expect(calls).toBe(2);
    expect(result).toEqual({ report: null, failure: 'timeout' });
  });

  it('never retries a real error', () => {
    let calls = 0;
    const result = readAclReportRetrying(() => {
      calls++;
      throw Object.assign(new Error('failed'), { status: 1 });
    });
    expect(calls).toBe(1);
    expect(result).toEqual({ report: null, failure: 'PowerShell exit 1' });
  });

  it('never retries an unreadable answer', () => {
    let calls = 0;
    const result = readAclReportRetrying(() => {
      calls++;
      return 'garbage';
    });
    expect(calls).toBe(1);
    expect(result).toEqual({ report: null, failure: 'unreadable answer' });
  });
});
