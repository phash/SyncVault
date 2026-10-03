// ---------------------------------------------------------------------------
// SyncVault — Windows ACL building blocks shared by the service and the CLI
// ---------------------------------------------------------------------------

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
export function protectedDirectoryAclScript(dir: string): string {
  const literal = dir.replace(/'/g, "''");
  return [
    "$ErrorActionPreference = 'Stop'",
    '$acl = New-Object System.Security.AccessControl.DirectorySecurity',
    '$acl.SetAccessRuleProtection($true, $false)',
    `$acl.SetOwner([System.Security.Principal.SecurityIdentifier]'${SID_ADMINISTRATORS.slice(1)}')`,
    // One statement per element: they are joined with "; " into a single
    // -Command line, so nothing may span elements.
    `foreach ($sid in '${SID_LOCAL_SYSTEM.slice(1)}', '${SID_ADMINISTRATORS.slice(1)}') { ` +
      '$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule(' +
      "[System.Security.Principal.SecurityIdentifier]$sid, 'FullControl', " +
      "'ContainerInherit,ObjectInherit', 'None', 'Allow'))) }",
    `Set-Acl -LiteralPath '${literal}' -AclObject $acl`,
  ].join('; ');
}
