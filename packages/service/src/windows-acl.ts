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

/**
 * A real user account SID: local or Active Directory (`S-1-5-21-…`) or
 * Microsoft Entra ID (`S-1-12-1-…`, cloud-joined machines). Well-known SIDs
 * (SYSTEM, groups) are refused: a pairing is for a person.
 */
const USER_SID = /^(S-1-5-21-\d+-\d+-\d+-\d+|S-1-12-1-\d+-\d+-\d+-\d+)$/;

export function isUserSid(sid: string): boolean {
  return USER_SID.test(sid);
}

/**
 * `s` as a PowerShell single-quoted literal, for scripts that run with full
 * privileges. PowerShell treats FIVE characters as a single quote — the
 * ASCII apostrophe and U+2018, U+2019, U+201A, U+201B — and ends the literal
 * at any of them; doubling only `'` let a folder named with a typographic
 * quote break out (security review 2026-10-03). Each is doubled, which is
 * how PowerShell escapes all five.
 */
export function psSingleQuoted(s: string): string {
  return `'${s.replace(/['\u2018\u2019\u201A\u201B]/g, (q) => q + q)}'`;
}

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
 * The right the service account gets on a job folder (field feedback 2026-12
 * #8): `read` = Read & execute for a folder every job only reads (a backup
 * source), `modify` for one any job writes. See `folder-rights.ts`.
 */
export type FolderRight = 'read' | 'modify';

/**
 * icacls arguments that let the service account reach `dir` and everything
 * below it. `(OI)(CI)` makes it inheritable, so existing children that
 * inherit pick it up and new ones get it. Nothing else is changed.
 *
 * Both rights are a plain, ADDITIVE `/grant` (icacls merges the SID's ACE):
 * a folder that becomes a destination later is upgraded, never blocked, and
 * (review B1, pre-0.12.0) an RX grant can never strip a Modify the folder
 * already holds — `/grant:r` did, and a photo or config-backup destination
 * the role table does not know lost its write access. Least privilege so
 * holds for new grants only: a folder granted Modify earlier keeps it.
 */
export function grantServiceAccessArgs(
  dir: string,
  sid: string = serviceSid(),
  right: FolderRight = 'modify',
): string[] {
  if (!SID_PATTERN.test(sid)) throw new Error(`Not a SID: ${sid}`);
  // `/L`: if `dir` is swapped for a junction after the caller vetted it,
  // the ACE lands on the junction object, never on whatever it points to.
  const mask = right === 'read' ? 'RX' : 'M';
  return [dir, '/grant', `*${sid}:(OI)(CI)${mask}`, '/C', '/L', '/Q'];
}

/**
 * Review 2026-11-12 #190: the inverse of {@link grantServiceAccessArgs}, for a
 * real uninstall. Removes only the service SID's granted ACE. No `/T`: the
 * grant is inheritable on the folder itself, so removing it there is enough;
 * `/L` acts on a junction object, never on its target.
 */
export function revokeServiceAccessArgs(dir: string, sid: string = serviceSid()): string[] {
  if (!SID_PATTERN.test(sid)) throw new Error(`Not a SID: ${sid}`);
  return [dir, '/remove:g', `*${sid}`, '/C', '/L', '/Q'];
}

/**
 * The environment variable that carries the path into `aclReportScript`.
 * The script is a CONSTANT: the paths it reads come from job configurations
 * other users may have written, and are never spliced into PowerShell source
 * (security review 2026-10-04).
 */
export const ACL_TARGET_ENV = 'SV_ACL_TARGET';

/** PowerShell that reports the owner, protection flag and every ACE of `$env:SV_ACL_TARGET`. */
export function aclReportScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$a = Get-Acl -LiteralPath $env:${ACL_TARGET_ENV}`,
    "'OWNER ' + $a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value",
    "'PROTECTED ' + $a.AreAccessRulesProtected",
    // GetAccessRules with [SecurityIdentifier] returns SIDs directly — no
    // per-ACE name translation, which throws (and aborted the whole report)
    // for entries like APPLICATION PACKAGE AUTHORITY\…. Per ACE: rights as
    // the raw mask; `1` when it is inherit-only (children only, not this
    // object); the InheritanceFlags (1 = containers, 2 = files, 3 = both).
    'foreach ($r in $a.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) { ' +
      "'ACE ' + $r.IdentityReference.Value + ' ' + $r.AccessControlType + ' ' + [int]$r.FileSystemRights + ' ' + [int](($r.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) + ' ' + [int]$r.InheritanceFlags }",
  ].join('; ');
}

/**
 * Review 2026-11-12 #93: how many folders below one job folder the readiness
 * walk looks at. A folder tree larger than this is reported as not fully
 * checked (a blocker), never as safe.
 */
export const SUBFOLDER_WALK_LIMIT = 20_000;

/**
 * PowerShell that walks the folders below `$env:SV_ACL_TARGET` (read-only)
 * and reports every folder whose permissions are PROTECTED (inheritance
 * turned off), with its ACEs in the {@link aclReportScript} form. An
 * `(OI)(CI)` grant on the job folder does not reach such a folder. Reparse
 * points (junctions, links) are never entered. Paths are output only, base64
 * (UTF-8); the input path travels as an environment variable. Lines:
 * `PROTECTED <b64>` + `ACE …`, `UNREADABLE <b64>` (its ACL could not be read),
 * `UNLISTED <b64>` (its subfolders could not be listed), then `DONE`, or
 * `INCOMPLETE` once {@link SUBFOLDER_WALK_LIMIT} folders were seen.
 */
export function protectedSubfolderScript(limit: number = SUBFOLDER_WALK_LIMIT): string {
  const max = Math.max(1, Math.floor(limit));
  const b64 = (v: string): string =>
    `[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(${v}))`;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$stack = New-Object System.Collections.Stack`,
    `$stack.Push((New-Object System.IO.DirectoryInfo $env:${ACL_TARGET_ENV}))`,
    '$n = 0',
    'while ($stack.Count -gt 0) { ' +
      '$d = $stack.Pop(); ' +
      `try { $subs = $d.GetDirectories() } catch { 'UNLISTED ' + ${b64('$d.FullName')}; continue }; ` +
      'foreach ($s in $subs) { ' +
      'if (($s.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { continue }; ' +
      '$n++; ' +
      `if ($n -gt ${max}) { 'INCOMPLETE'; return }; ` +
      `try { $a = $s.GetAccessControl() } catch { 'UNREADABLE ' + ${b64('$s.FullName')}; continue }; ` +
      'if ($a.AreAccessRulesProtected) { ' +
      `'PROTECTED ' + ${b64('$s.FullName')}; ` +
      'foreach ($r in $a.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) { ' +
      "'ACE ' + $r.IdentityReference.Value + ' ' + $r.AccessControlType + ' ' + [int]$r.FileSystemRights + ' ' + [int](($r.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) + ' ' + [int]$r.InheritanceFlags } }; " +
      '$stack.Push($s) } }',
    "'DONE'",
  ].join('; ');
}

/** What {@link protectedSubfolderScript} found below one folder. */
export interface SubfolderReport {
  protectedDirs: Array<{ path: string; aces: AclReport['aces'] }>;
  /** Folders whose ACL could not be read. */
  unchecked: string[];
  /**
   * Folders whose subfolders could not be listed (a path too long for
   * PowerShell 5.1, a listing error) — reported apart: they only warn.
   */
  unlisted: string[];
  /** The walk stopped at its limit, or did not finish. */
  incomplete: boolean;
}

/** Parse {@link protectedSubfolderScript}'s output. */
export function parseSubfolderReport(out: string): SubfolderReport {
  const report: SubfolderReport = {
    protectedDirs: [],
    unchecked: [],
    unlisted: [],
    incomplete: true,
  };
  const decode = (v: string): string => Buffer.from(v, 'base64').toString('utf8');
  let current: { path: string; aces: AclReport['aces'] } | undefined;
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('PROTECTED ')) {
      current = { path: decode(line.slice(10)), aces: [] };
      report.protectedDirs.push(current);
    } else if (line.startsWith('ACE ') && current !== undefined) {
      const [sid = '', type = '', rights, inheritOnly, inheritance] = line.slice(4).split(' ');
      current.aces.push({
        sid,
        type,
        ...(rights === undefined ? {} : { rights: Number(rights) }),
        ...(inheritOnly === undefined ? {} : { inheritOnly: inheritOnly === '1' }),
        ...(inheritance === undefined ? {} : { inheritance: Number(inheritance) }),
      });
    } else if (line.startsWith('UNREADABLE ')) {
      current = undefined;
      report.unchecked.push(decode(line.slice(line.indexOf(' ') + 1)));
    } else if (line.startsWith('UNLISTED ')) {
      current = undefined;
      report.unlisted.push(decode(line.slice(line.indexOf(' ') + 1)));
    } else if (line === 'DONE') {
      report.incomplete = false;
    } else if (line === 'INCOMPLETE') {
      report.incomplete = true;
      break;
    }
  }
  return report;
}

/**
 * Owner and content of `$env:SV_ACL_TARGET`, read through ONE open handle
 * (security review 2026-10-04): checking the owner by path and then reading
 * by path again lets the file be swapped in between. Read-only, sharing
 * read only, so nobody can rewrite it while it is open. Output:
 * `OWNER <sid>` and `CONTENT <base64>`. Run with the caller's own rights.
 */
export function ownedFileReadScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$fs = [System.IO.File]::Open($env:${ACL_TARGET_ENV}, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)`,
    'try { ' +
      "'OWNER ' + $fs.GetAccessControl().GetOwner([System.Security.Principal.SecurityIdentifier]).Value; " +
      '$ms = New-Object System.IO.MemoryStream; $fs.CopyTo($ms); ' +
      "'CONTENT ' + [Convert]::ToBase64String($ms.ToArray()) " +
      '} finally { $fs.Dispose() }',
  ].join('; ');
}

/** Parse {@link ownedFileReadScript}'s output; null unless both parts are there. */
export function parseOwnedFileRead(out: string): { owner: string; content: string } | null {
  let owner: string | undefined;
  let content: string | undefined;
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('OWNER ')) owner = line.slice(6);
    else if (line.startsWith('CONTENT '))
      content = Buffer.from(line.slice(8), 'base64').toString('utf8');
  }
  return owner !== undefined && owner !== '' && content !== undefined ? { owner, content } : null;
}

export interface AclReport {
  owner: string;
  protected: boolean;
  /**
   * `rights` is the FileSystemRights mask; `inheritOnly` ACEs skip this
   * object; `inheritance` is the InheritanceFlags value (3 = `(OI)(CI)`).
   */
  aces: Array<{
    sid: string;
    type: string;
    rights?: number;
    inheritOnly?: boolean;
    inheritance?: number;
  }>;
}

/**
 * Rights that let a holder replace an entry: delete it (or a child), or take
 * over its permissions. GenericAll/GenericWrite cover the mapped forms.
 */
const REPLACE_RIGHTS = 0x10000 | 0x40 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000;

/** Whether `ace` lets its holder delete, re-own or re-permission the object. */
export function grantsReplace(ace: AclReport['aces'][number]): boolean {
  return (
    ace.type === 'Allow' && ace.inheritOnly !== true && ((ace.rights ?? 0) & REPLACE_RIGHTS) !== 0
  );
}

/** WriteData/CreateFiles | AppendData/CreateDirectories | GenericAll | GenericWrite. */
const CREATE_CHILD_RIGHTS = 0x2 | 0x4 | 0x10000000 | 0x40000000;
/** InheritanceFlags.ContainerInherit — the ACE reaches new subfolders. */
const CONTAINER_INHERIT = 1;

/**
 * Whether `ace` lets its holder create a file or folder in the object — or
 * will, in a subfolder created there later (a container-inheriting ACE, even
 * an inherit-only one). An inherit-only ACE whose inheritance flags were not
 * reported counts: no proof is no pass (fix run 5).
 */
export function grantsCreateChild(ace: AclReport['aces'][number]): boolean {
  if (ace.type !== 'Allow' || ((ace.rights ?? 0) & CREATE_CHILD_RIGHTS) === 0) return false;
  if (ace.inheritOnly !== true) return true;
  return ace.inheritance === undefined || (ace.inheritance & CONTAINER_INHERIT) !== 0;
}

/** FileSystemRights.Modify — what `grantServiceAccessArgs`' `M` grants. */
const MODIFY_RIGHTS = 0x301bf;
const GENERIC_ALL = 0x10000000;
/** ContainerInherit | ObjectInherit — `(OI)(CI)`. */
const INHERIT_BOTH = 3;

/**
 * Whether `ace` gives its holder what `grantServiceAccessArgs` grants: Modify
 * (or more), on the folder itself, inherited by files and subfolders (F10).
 * Any Allow ACE used to count — a read-only one too — and the account switch
 * then broke every backup INTO that folder. An ACE whose inheritance flags
 * were not reported is not proof either.
 */
export function grantsModify(ace: AclReport['aces'][number]): boolean {
  if (ace.type !== 'Allow' || ace.inheritOnly === true) return false;
  if (ace.inheritance !== INHERIT_BOTH) return false;
  const rights = ace.rights ?? 0;
  return (rights & GENERIC_ALL) !== 0 || (rights & MODIFY_RIGHTS) === MODIFY_RIGHTS;
}

/**
 * FileSystemRights.ReadAndExecute without Synchronize — what `RX` grants
 * (Modify includes it).
 */
const READ_EXECUTE_RIGHTS = 0x200a9;
const GENERIC_READ = 0x80000000;

/**
 * Whether `ace` gives its holder at least what a `read` grant gives: Read &
 * execute (or more), on the folder itself, inherited by files and
 * subfolders.
 */
export function grantsReadExecute(ace: AclReport['aces'][number]): boolean {
  if (ace.type !== 'Allow' || ace.inheritOnly === true) return false;
  if (ace.inheritance !== INHERIT_BOTH) return false;
  const rights = ace.rights ?? 0;
  return (
    (rights & (GENERIC_ALL | GENERIC_READ)) !== 0 ||
    (rights & READ_EXECUTE_RIGHTS) === READ_EXECUTE_RIGHTS
  );
}

/** WRITE_DAC | WRITE_OWNER | GenericAll — re-permission or re-own the object. */
const REPERMISSION_RIGHTS = 0x40000 | 0x80000 | GENERIC_ALL;

/** Whether `ace` lets its holder change the object's permissions or owner. */
export function grantsRepermission(ace: AclReport['aces'][number]): boolean {
  return ace.type === 'Allow' && ((ace.rights ?? 0) & REPERMISSION_RIGHTS) !== 0;
}

/**
 * 0.12.0 VM smoke: why a Get-Acl report could not be read — `timeout` (the
 * `execFileSync` timeout kills the child: code ETIMEDOUT), the PowerShell exit
 * code, or the spawn error code. Shown next to a refusal, so a slow machine
 * is not reported as an insecure folder.
 */
export function aclReadFailureCause(err: unknown): string {
  if (err === null || typeof err !== 'object') return 'error';
  const e = err as { code?: unknown; status?: unknown };
  if (e.code === 'ETIMEDOUT') return 'timeout';
  if (typeof e.status === 'number') return `PowerShell exit ${e.status}`;
  if (typeof e.code === 'string') return e.code;
  return 'error';
}

/**
 * 0.12.0 VM smoke: the owner / ACEs of `folder` could not be read (a
 * PowerShell timeout under load, an exit code). Fails closed like a wrong
 * owner, but says what happened — a slow machine is not an insecure folder.
 */
export class SecurityUnreadableError extends Error {
  readonly code = 'security-unreadable';
  constructor(
    readonly folder: string,
    readonly readFailure: string | null = null,
  ) {
    super(
      `The permissions of ${folder} could not be read` +
        `${readFailure === null ? '' : ` (${readFailure})`} — try again`,
    );
    this.name = 'SecurityUnreadableError';
  }
}

/** Time one Get-Acl read may take (VM before 0.12.0: 30 s timed out under host load). */
export const ACL_READ_TIMEOUT_MS = 90_000;

/**
 * One Get-Acl report via `runOnce` (the PowerShell call, given its timeout),
 * retried ONCE when it timed out — never after a real error or an unreadable
 * answer. Fails closed: `report: null` plus the cause
 * ({@link aclReadFailureCause}); the vetting then refuses
 * (`security-unreadable`).
 */
export function readAclReportRetrying(
  runOnce: (timeoutMs: number) => string,
  timeoutMs: number = ACL_READ_TIMEOUT_MS,
): { report: AclReport | null; failure: string | null } {
  for (let attempt = 1; ; attempt++) {
    try {
      const report = parseAclReport(runOnce(timeoutMs));
      return report === null
        ? { report: null, failure: 'unreadable answer' }
        : { report, failure: null };
    } catch (err) {
      const cause = aclReadFailureCause(err);
      if (cause !== 'timeout' || attempt >= 2) return { report: null, failure: cause };
    }
  }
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
      const [sid = '', type = '', rights, inheritOnly, inheritance] = line.slice(4).split(' ');
      aces.push({
        sid,
        type,
        ...(rights === undefined ? {} : { rights: Number(rights) }),
        ...(inheritOnly === undefined ? {} : { inheritOnly: inheritOnly === '1' }),
        ...(inheritance === undefined ? {} : { inheritance: Number(inheritance) }),
      });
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
 * The statements that build the protected DACL both scripts below write:
 * a fresh `DirectorySecurity` (no ACEs at all), protection on, owner
 * Administrators, FullControl for SYSTEM and Administrators — and Modify, NOT
 * FullControl, for `extraSids` (the service SID, F9): FullControl includes
 * WRITE_DAC and WRITE_OWNER, and the service must never be able to
 * re-permission the directory it is confined to. One builder, so creating a
 * directory and re-applying its ACL can never drift apart.
 */
function protectedAclStatements(extraSids: readonly string[]): string[] {
  // Interpolated into a command run with full privileges: SIDs only.
  for (const sid of extraSids) {
    if (!SID_PATTERN.test(sid)) throw new Error(`Not a SID: ${sid}`);
  }
  const rule = (rights: string): string =>
    '$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule(' +
    `[System.Security.Principal.SecurityIdentifier]$sid, '${rights}', ` +
    "'ContainerInherit,ObjectInherit', 'None', 'Allow')))";
  const list = (sids: readonly string[]): string => sids.map((sid) => `'${sid}'`).join(', ');
  return [
    "$ErrorActionPreference = 'Stop'",
    '$acl = New-Object System.Security.AccessControl.DirectorySecurity',
    '$acl.SetAccessRuleProtection($true, $false)',
    `$acl.SetOwner([System.Security.Principal.SecurityIdentifier]'${SID_ADMINISTRATORS.slice(1)}')`,
    // One statement per element: they are joined with "; " into a single
    // -Command line, so nothing may span elements.
    `foreach ($sid in ${list([SID_LOCAL_SYSTEM.slice(1), SID_ADMINISTRATORS.slice(1)])}) { ${rule('FullControl')} }`,
    ...(extraSids.length === 0
      ? []
      : [`foreach ($sid in ${list(extraSids)}) { ${rule('Modify')} }`]),
  ];
}

/**
 * One atomic `Set-Acl` that gives `dir` its owner and a PROTECTED DACL:
 * SYSTEM and Administrators with full control, `extraSids` with Modify, all
 * inheritable (see `protectedAclStatements`).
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
 * The path is interpolated into a command run as LocalSystem, so it goes
 * through `psSingleQuoted` (all five PowerShell quote characters doubled)
 * and `-LiteralPath` is used. `main()` has already refused a directory that
 * is a link.
 */
export function protectedDirectoryAclScript(
  dir: string,
  extraSids: readonly string[] = [],
): string {
  return [
    ...protectedAclStatements(extraSids),
    `Set-Acl -LiteralPath ${psSingleQuoted(dir)} -AclObject $acl`,
  ].join('; ');
}

/**
 * Create the directory named by `$env:SV_DIR` WITH a protected DACL in one
 * call ([IO.Directory]::CreateDirectory(path, security)): it never exists
 * with an inherited ACL, not even for the seconds a separate Set-Acl would
 * take. The path comes in as an environment variable — nothing is spliced
 * into the script. NOTE: CreateDirectory does nothing to a directory that
 * already exists; callers verify owner and protection afterwards.
 */
export function createProtectedDirectoryScript(extraSids: readonly string[] = []): string {
  return [
    ...protectedAclStatements(extraSids),
    '[void][System.IO.Directory]::CreateDirectory($env:SV_DIR, $acl)',
  ].join('; ');
}
