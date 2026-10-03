// ---------------------------------------------------------------------------
// SyncVault — Windows ACL building blocks shared by the service and the CLI
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';

/**
 * Well-known SIDs, used instead of account names.
 *
 * `icacls` resolves names through the local language pack — `Users` is
 * `Benutzer` on a German install and `Utilisateurs` on a French one — so a
 * name-based ACE silently fails to apply on most of the world's machines.
 * SIDs are the same everywhere; `*` is how icacls is told the string is one.
 */
export const SID_LOCAL_SYSTEM = '*S-1-5-18';
export const SID_ADMINISTRATORS = '*S-1-5-32-544';

const SID_PATTERN = /^S-1-\d+(-\d+)+$/;

/** The service's SCM key — node-windows derives it from the display name. */
export const SERVICE_KEY = 'syncvault.exe';

/**
 * The virtual account the service runs as (owner decision 2026-10-03): not
 * LocalSystem, so a local user who redirects one of its file operations
 * (oplock + junction) gets the rights of this account — the folders it was
 * granted — instead of the whole machine (SEC-6).
 */
export const SERVICE_ACCOUNT = `NT SERVICE\\${SERVICE_KEY}`;

/**
 * The per-service SID Windows gives `NT SERVICE\<name>`: S-1-5-80 followed by
 * the SHA-1 of the UPPER-CASED service name in UTF-16LE, read as five
 * little-endian 32-bit words. Computed, not looked up — `sc showsid` prints
 * localized text and needs the service to exist already.
 */
export function serviceSid(serviceName: string = SERVICE_KEY): string {
  const digest = createHash('sha1')
    .update(Buffer.from(serviceName.toUpperCase(), 'utf16le'))
    .digest();
  const words: number[] = [];
  for (let i = 0; i < 5; i++) words.push(digest.readUInt32LE(i * 4));
  return `S-1-5-80-${words.join('-')}`;
}

/**
 * icacls arguments that let the service account read and write `dir` and
 * everything below it. `(OI)(CI)` makes it inheritable, so existing children
 * that inherit pick it up and new ones get it. Nothing else is changed.
 */
export function grantServiceAccessArgs(dir: string, sid: string = serviceSid()): string[] {
  if (!SID_PATTERN.test(sid)) throw new Error(`Not a SID: ${sid}`);
  // `/L`: if `dir` is swapped for a junction after the caller vetted it,
  // the ACE lands on the junction object, never on whatever it points to.
  return [dir, '/grant', `*${sid}:(OI)(CI)M`, '/C', '/L', '/Q'];
}

/** PowerShell that reports `dir`'s owner, protection flag and every ACE. */
export function aclReportScript(dir: string): string {
  const literal = dir.replace(/'/g, "''");
  return [
    "$ErrorActionPreference = 'Stop'",
    `$a = Get-Acl -LiteralPath '${literal}'`,
    "'OWNER ' + $a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value",
    "'PROTECTED ' + $a.AreAccessRulesProtected",
    'foreach ($r in $a.Access) { ' +
      "'ACE ' + $r.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value + ' ' + $r.AccessControlType }",
  ].join('; ');
}

export interface AclReport {
  owner: string;
  protected: boolean;
  aces: Array<{ sid: string; type: string }>;
}

export function parseAclReport(out: string): AclReport | null {
  let owner: string | undefined;
  let isProtected: boolean | undefined;
  const aces: AclReport['aces'] = [];
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('OWNER ')) owner = line.slice(6);
    else if (line.startsWith('PROTECTED ')) isProtected = line.slice(10).toLowerCase() === 'true';
    else if (line.startsWith('ACE ')) {
      const [sid = '', type = ''] = line.slice(4).split(' ');
      aces.push({ sid, type });
    }
  }
  if (owner === undefined || isProtected === undefined) return null;
  return { owner, protected: isProtected, aces };
}

/**
 * Whether a directory is locked down the way `syncvault service install`
 * leaves it: protected (nothing inherited), owned by SYSTEM or
 * Administrators, and every ACE belongs to one of `allowedSids`.
 */
export function isLockedDown(report: AclReport, allowedSids: readonly string[]): boolean {
  const owners = [SID_LOCAL_SYSTEM.slice(1), SID_ADMINISTRATORS.slice(1)];
  return (
    report.protected &&
    owners.includes(report.owner) &&
    report.aces.every((ace) => allowedSids.includes(ace.sid))
  );
}

/**
 * One atomic `Set-Acl` that gives `dir` its owner and a PROTECTED DACL of
 * exactly two inheritable entries: SYSTEM and Administrators, full control.
 *
 * Atomic on purpose. The obvious icacls sequence — `/reset` to drop explicit
 * ACEs, then `/inheritance:r /grant:r` — re-enables inheritance in between,
 * and for that moment the directory carries ProgramData's
 * `Users:(CI)(AD)` again, on every start. A fresh `DirectorySecurity` object
 * has no ACEs at all, so writing it replaces whatever was there — including
 * an ACE a standard user planted on a directory they created before the
 * first start, which `/grant:r` would have kept — without ever passing
 * through an inherited state.
 *
 * NOT BUILTIN\Users, not even read: the database holds the service's auth
 * token, SMTP credentials and job configs, and reading it is control of a
 * SYSTEM service. SIDs, not names (`Administratoren` on a German install).
 * The path is interpolated into a command run as LocalSystem, so `'` is
 * doubled for the single-quoted literal and `-LiteralPath` is used — see
 * `ownerSidCommand`. `main()` has already refused a directory that is a link.
 */
export function protectedDirectoryAclScript(
  dir: string,
  extraSids: readonly string[] = [],
): string {
  const literal = dir.replace(/'/g, "''");
  // Interpolated into a command run with full privileges: SIDs only.
  for (const sid of extraSids) {
    if (!SID_PATTERN.test(sid)) throw new Error(`Not a SID: ${sid}`);
  }
  const sids = [SID_LOCAL_SYSTEM.slice(1), SID_ADMINISTRATORS.slice(1), ...extraSids]
    .map((sid) => `'${sid}'`)
    .join(', ');
  return [
    "$ErrorActionPreference = 'Stop'",
    '$acl = New-Object System.Security.AccessControl.DirectorySecurity',
    '$acl.SetAccessRuleProtection($true, $false)',
    `$acl.SetOwner([System.Security.Principal.SecurityIdentifier]'${SID_ADMINISTRATORS.slice(1)}')`,
    // One statement per element: they are joined with "; " into a single
    // -Command line, so nothing may span elements.
    `foreach ($sid in ${sids}) { ` +
      '$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule(' +
      "[System.Security.Principal.SecurityIdentifier]$sid, 'FullControl', " +
      "'ContainerInherit,ObjectInherit', 'None', 'Allow'))) }",
    `Set-Acl -LiteralPath '${literal}' -AclObject $acl`,
  ].join('; ');
}
