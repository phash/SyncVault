// ---------------------------------------------------------------------------
// SyncVault — run the Windows Service as a virtual account (SEC-6)
// ---------------------------------------------------------------------------
// Owner decision 2026-10-03: the service runs as `NT SERVICE\syncvault.exe`
// instead of LocalSystem. A local user who redirects one of its file
// operations (oplock + junction between check and use) then gets the rights
// of an account that can touch only the folders it was GRANTED — not every
// file on the machine.
//
// The account can grant itself nothing, so everything it needs is set up by
// the elevated CLI (`service install`, `service reconfigure`, `service
// grant`). This module only PLANS those commands — pure, so a Linux test can
// assert exactly what an administrator's prompt will run.
// ---------------------------------------------------------------------------

import path from 'node:path';
import { grantsFolderRight, rightFor, type FolderRights } from './folder-rights.js';
import {
  grantsCreateChild,
  grantsReplace,
  grantServiceAccessArgs,
  protectedDirectoryAclScript,
  SecurityUnreadableError,
  SERVICE_ACCOUNT,
  SERVICE_KEY,
  serviceSid,
  SID_ADMINISTRATORS,
  type AclReport,
  type SubfolderReport,
} from './windows-acl.js';

/** One process to spawn: absolute executable + arguments (+ extra env). */
export type PlannedCommand = {
  file: string;
  args: string[];
  label: string;
  env?: Record<string, string>;
};

/**
 * Written into the data directory once the recursive icacls walk succeeded
 * (by the LocalSystem service), so its later runs touch only
 * the directory itself. Trusted only when SYSTEM / Administrators own it and
 * it is not a link.
 */
export const TREE_HARDENED_MARKER = '.syncvault-acl-v2';

/**
 * Written ONLY by `reconfigure` after its own re-own + reset walks for the
 * virtual account. Distinct from {@link TREE_HARDENED_MARKER}: the LocalSystem
 * service writes that one after hardening for SYSTEM / Administrators, which
 * does not make the existing contents inherit the virtual account's grant
 * (undo trash renamed in from job folders, locked staging folders).
 */
export const VIRTUAL_TREE_RESET_MARKER = '.syncvault-acl-v3-virtual';

export interface TreeMarkerDeps {
  lstat: (p: string) => { isFile(): boolean; isSymbolicLink(): boolean; nlink: number } | null;
  /** Owner SID of `p`, or null when it cannot be read. */
  ownerSid: (p: string) => string | null;
  readdir: (dir: string) => string[];
}

/** Owners a marker may have: SYSTEM, Administrators. */
const MARKER_OWNERS: ReadonlySet<string> = new Set(['S-1-5-18', 'S-1-5-32-544']);

/**
 * Whether the tree marker `name` in `dataDir` proves the re-own + reset walk
 * already ran (fix run 5, R3 #64 follow-up). Ask only AFTER the data dir was
 * locked down — from then on nobody else can add, link or rename entries.
 *
 * - a regular file, never a link, with exactly ONE link: a user who could
 *   write into the directory before the lock-down can hard-link any admin-
 *   owned file there under the marker's name, and its owner reads as
 *   Administrators;
 * - owned by SYSTEM / Administrators;
 * - no top-level entry owned by anyone but SYSTEM, Administrators,
 *   TrustedInstaller or the service account itself (what the service
 *   creates) — an entry a user planted needs the walk that re-owns it.
 *
 * Any doubt — an unreadable owner, a listing that fails — is "not proven",
 * so the full walk runs.
 */
export function treeMarkerTrusted(dataDir: string, name: string, deps: TreeMarkerDeps): boolean {
  const p = pathFlavor(dataDir);
  const marker = p.join(dataDir, name);
  try {
    const stat = deps.lstat(marker);
    if (stat === null || stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) return false;
    const owner = deps.ownerSid(marker);
    if (owner === null || !MARKER_OWNERS.has(owner)) return false;
    const service = serviceSid();
    for (const entry of deps.readdir(dataDir)) {
      if (entry === name) continue;
      const sid = deps.ownerSid(p.join(dataDir, entry));
      if (sid === null || (!PRIVILEGED_OWNERS.has(sid) && sid !== service)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export interface ReconfigurePlanInput {
  dataDir: string;
  /** Existing job/workflow/allowlist folders the service must keep reaching. */
  folders: readonly string[];
  /** Whether the data dir already has entries (the icacls glob needs one). */
  dataDirHasChildren: boolean;
  /**
   * Review 2026-11-12 #64: the tree below already carries an administrator-
   * owned hardening marker (see service-main's TREE_HARDENED_MARKER) — the
   * re-own and reset walks are not repeated; the data dir's own ACL is.
   */
  treeHardened?: boolean;
  /**
   * Field feedback 2026-12 #8: the right each folder needs (`folderRights`);
   * a folder missing from it gets Modify.
   */
  rights?: FolderRights;
  sc: string;
  icacls: string;
  powershell: string;
}

/**
 * The full move to the virtual account, in order:
 *   1. the SCM runs the service as NT SERVICE\syncvault.exe;
 *   2. the data dir gets owner + a protected DACL of SYSTEM, Administrators
 *      and the service SID (one atomic Set-Acl), and everything below is
 *      re-owned and made to inherit it — which also repairs a 0.10.0 tree;
 *   3. every folder an existing job or the allowlist uses is granted, so an
 *      update does not turn every scheduled backup into "access denied".
 */
export function planReconfigure(input: ReconfigurePlanInput): PlannedCommand[] {
  const sid = serviceSid();
  const plan: PlannedCommand[] = [
    {
      label: `lock down ${input.dataDir}`,
      file: input.powershell,
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        protectedDirectoryAclScript(input.dataDir, [sid]),
      ],
    },
  ];
  if (input.dataDirHasChildren && input.treeHardened !== true) {
    const glob = `${input.dataDir}\\*`;
    plan.push(
      {
        label: 'take ownership of the data dir contents',
        file: input.icacls,
        args: [glob, '/setowner', SID_ADMINISTRATORS, '/T', '/C', '/L', '/Q'],
      },
      {
        label: 'data dir contents inherit the new permissions',
        file: input.icacls,
        args: [glob, '/reset', '/T', '/C', '/L', '/Q'],
      },
    );
  }
  for (const folder of uniqueFolders(input.folders)) {
    plan.push({
      label: `access to ${folder}`,
      file: input.icacls,
      args: grantServiceAccessArgs(folder, sid, rightFor(folder, input.rights ?? new Map())),
    });
  }
  return plan;
}

/**
 * The account switch itself — LAST, once the data dir and every folder are
 * ready, so a refusal leaves the service exactly as it was. `toVirtual:
 * false` is the rollback when the service does not start under it.
 */
export function planAccountSwitch(sc: string, toVirtual: boolean): PlannedCommand {
  return toVirtual
    ? {
        label: `service account → ${SERVICE_ACCOUNT}`,
        file: sc,
        // `obj=` / `password=` are separate tokens for sc.exe; a virtual
        // account has no password.
        args: ['config', SERVICE_KEY, 'obj=', SERVICE_ACCOUNT, 'password=', ''],
      }
    : {
        label: 'service account → LocalSystem (rollback)',
        file: sc,
        args: ['config', SERVICE_KEY, 'obj=', 'LocalSystem'],
      };
}

/**
 * What the service runs as, from `Win32_Service.StartName` (empty output: the
 * filter matched no service). Read BEFORE any change, so a rollback can go
 * back to it instead of always to LocalSystem (F5/F6).
 */
export type ServiceAccountKind = 'localsystem' | 'virtual' | 'other' | 'not-installed' | 'unknown';

export function classifyServiceAccount(startName: string): ServiceAccountKind {
  const name = startName.trim().toLowerCase();
  if (name === '') return 'not-installed';
  if (name === 'localsystem' || name === 'nt authority\\system' || name === '.\\localsystem') {
    return 'localsystem';
  }
  if (name === SERVICE_ACCOUNT.toLowerCase()) return 'virtual';
  return 'other';
}

/**
 * `sc config <key> start= demand` — after a failed switch on a FRESH install,
 * so the LocalSystem registration left behind does not start by itself at
 * the next boot (owner decision: a fresh install never runs as LocalSystem
 * because something failed).
 */
export function planDemandStart(sc: string): PlannedCommand {
  return {
    label: 'service start type → manual',
    file: sc,
    args: ['config', SERVICE_KEY, 'start=', 'demand'],
  };
}

/** Where each configured folder stands before the switch. */
export interface FolderReadiness {
  /** Already reachable for the service account (it holds an ACE). */
  granted: string[];
  /** Grantable by this administrator (vetted, admin-owned chain). */
  grantable: string[];
  /** Owned by a standard user: that user must grant it from the app. */
  needsUserGrant: string[];
  /**
   * UNC paths on no registered share, or on one without user and password
   * (WP10 10c: such a share is never used — its runs fail). They block.
   */
  network: string[];
  /**
   * WP10 10d: UNC paths below a share registered WITH user and password.
   * The run connects the share as that user, so no NTFS grant for the
   * service account is involved and they do not block the switch. Not
   * looked up here: the password is DPAPI-protected for the service's own
   * account (the elevated CLI cannot read it), and a lookup without it would
   * log on as this computer. The app's "Verbindung testen" checks them AS
   * the service.
   */
  networkShares: string[];
  /**
   * Review A4 / D3+: UNC paths below a share registered with credentials
   * whose password was protected for ANOTHER account (or an unknown one, a
   * row from before schema 19) than the service account `sid` — DPAPI makes
   * it unreadable there, so it must be entered again after the switch. Named,
   * never blocking: re-entering a password is easy, and blocking would keep
   * the service on LocalSystem. No cross-account re-protection.
   */
  sharePasswordAgain: string[];
  /**
   * Do not exist (yet). A destination the service must CREATE needs write
   * access to its parent — often a user's folder — so it blocks the switch
   * too rather than failing at the next run.
   */
  missing: string[];
  /**
   * Review 2026-11-12 #93: subfolders with inheritance turned off that the
   * account could not read after the switch (filled in by the caller's
   * walk, {@link assessSubfolders}).
   */
  protectedChildren: string[];
  /** Subfolders whose permissions could not be read (#93) — they block. */
  unchecked: string[];
  /**
   * Follow-up of #93: folders whose walk stopped at its limit or time, or
   * whose subfolders could not be listed. A warning, not a block: a large
   * tree could otherwise never be hardened, and an unreadable subfolder
   * found after the switch still ends its run as a Warning that names it.
   */
  notFullyChecked: string[];
}

/** A registered network share as the readiness check sees it (no secret). */
export interface RegisteredShareInfo {
  uncRoot: string;
  /** User name AND password stored (WP10 10c: required for any use). */
  hasCredentials: boolean;
  /** The account (SID) whose DPAPI scope protected the password; null: unknown. */
  secretScope: string | null;
}

export function classifyFolders(
  folders: readonly string[],
  deps: GrantVetDeps,
  sid: string = serviceSid(),
  rights: FolderRights = new Map(),
  shares: readonly RegisteredShareInfo[] = [],
): FolderReadiness {
  const out: FolderReadiness = {
    granted: [],
    grantable: [],
    needsUserGrant: [],
    network: [],
    networkShares: [],
    sharePasswordAgain: [],
    missing: [],
    protectedChildren: [],
    unchecked: [],
    notFullyChecked: [],
  };
  for (const folder of uniqueFolders(folders.filter(isAbsoluteWindowsPath))) {
    const security = deps.securityOf(folder);
    // F10: only a grant that really lets the account write — Modify (or
    // more), inherited by files and subfolders — counts; a read-only ACE
    // would let the switch break every backup INTO the folder. Field
    // feedback 2026-12 #8: a folder every job only reads needs no more than
    // an inherited Read & execute.
    const right = rightFor(folder, rights);
    if (security?.aces.some((ace) => ace.sid === sid && grantsFolderRight(ace, right))) {
      out.granted.push(folder);
      continue;
    }
    const refusal = vetFolderForGrant(folder, deps);
    if (refusal === null) out.grantable.push(folder);
    else if (refusal === 'missing') out.missing.push(folder);
    // Unreadable ACL (timeout): blocks like an unreadable subfolder — try again.
    else if (refusal === 'security-unreadable') out.unchecked.push(folder);
    else out.needsUserGrant.push(folder);
  }
  // WP10 10d: decided lexically — nothing on a share is ever looked up here.
  for (const folder of folders) {
    if (!isUncPath(folder)) continue;
    const key = uncShareKey(folder);
    const share = key === null ? undefined : shares.find((sh) => uncShareKey(sh.uncRoot) === key);
    if (share?.hasCredentials !== true) out.network.push(folder);
    else if (share.secretScope === sid) out.networkShares.push(folder);
    else out.sharePasswordAgain.push(folder);
  }
  return out;
}

/**
 * Groups in the token of `NT SERVICE\syncvault.exe` besides its own SID:
 * Everyone, Authenticated Users, Users, SERVICE (review 2026-11-12 #93).
 */
const VIRTUAL_ACCOUNT_GROUP_SIDS: readonly string[] = [
  'S-1-1-0',
  'S-1-5-11',
  'S-1-5-32-545',
  'S-1-5-6',
];

/** ReadData/ListDirectory — the least a scan of the folder needs. */
const LIST_DIRECTORY = 0x1;
/** ReadAttributes — the scan stats every entry. */
const READ_ATTRIBUTES = 0x80;
/**
 * What a scan needs: list the folder and read attributes. Traverse/Execute
 * (0x20) is NOT required — the service account holds the bypass-traverse
 * privilege, and icacls (R) (FileSystemRights.Read, 0x120089) has no 0x20
 * (follow-up of #93: such a folder was reported unreachable).
 */
const READ_FOR_SCAN = LIST_DIRECTORY | READ_ATTRIBUTES;
const GENERIC_READ = 0x80000000;
const GENERIC_ALL_RIGHTS = 0x10000000;

function grantsRead(ace: AclReport['aces'][number]): boolean {
  if (ace.type !== 'Allow' || ace.inheritOnly === true) return false;
  const rights = ace.rights ?? 0;
  return (
    (rights & GENERIC_ALL_RIGHTS) !== 0 ||
    (rights & GENERIC_READ) !== 0 ||
    (rights & READ_FOR_SCAN) === READ_FOR_SCAN
  );
}

/** Whether `prefix` is `p` or one of its parent folders (Windows, any case). */
function isSameOrBelow(p: string, prefix: string): boolean {
  const a = path.win32.resolve(p).toLowerCase();
  const b = path.win32.resolve(prefix).toLowerCase();
  return a === b || a.startsWith(b.endsWith('\\') ? b : `${b}\\`);
}

/**
 * Review 2026-11-12 #93: the subfolders the virtual account could not read
 * after the switch. A folder with inheritance turned off does not get the
 * job folder's `(OI)(CI)` grant; it is reachable only when one of its own
 * entries lets the service SID or a group in its token read it (a deny
 * entry for them on listing wins). Each unreachable subtree is named once,
 * at its top. Read access is checked, not Modify: a protected subfolder of a
 * DESTINATION that grants Users read only still fails its writes per file.
 */
export function assessSubfolders(
  report: SubfolderReport,
  sid: string = serviceSid(),
): { unreachable: string[]; unchecked: string[]; unlisted: string[]; incomplete: boolean } {
  const ours = new Set([sid, ...VIRTUAL_ACCOUNT_GROUP_SIDS]);
  const unreachable: string[] = [];
  const sorted = [...report.protectedDirs].sort((a, b) => a.path.length - b.path.length);
  for (const dir of sorted) {
    if (unreachable.some((top) => isSameOrBelow(dir.path, top))) continue;
    const denied = dir.aces.some(
      (ace) =>
        ace.type === 'Deny' &&
        ours.has(ace.sid) &&
        ace.inheritOnly !== true &&
        ((ace.rights ?? 0) & (LIST_DIRECTORY | GENERIC_READ | GENERIC_ALL_RIGHTS)) !== 0,
    );
    const allowed = dir.aces.some((ace) => ours.has(ace.sid) && grantsRead(ace));
    if (denied || !allowed) unreachable.push(dir.path);
  }
  const outside = (p: string): boolean => !unreachable.some((top) => isSameOrBelow(p, top));
  const unchecked = report.unchecked.filter(outside);
  const unlisted = report.unlisted.filter(outside);
  return { unreachable, unchecked, unlisted, incomplete: report.incomplete };
}

/** Case-insensitive de-duplication (Windows paths), first spelling kept. */
function uniqueFolders(folders: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const folder of folders) {
    const key = path.win32.resolve(folder).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(folder);
  }
  return out;
}

/** Config keys of jobs/workflow steps that name a local folder. */
const PATH_KEYS = new Set(['path', 'localPath', 'destPath', 'destDir', 'destination']);

/**
 * Round 3, T2: whether a job / workflow row (API JSON) is switched on. A row
 * stored with `enabled: false` — e.g. an unconfirmed entry of a foreign
 * database, imported switched off — gets no grant and blocks no readiness;
 * CLI reconfigure, `collectConfiguredFolders` and the app count switched-on
 * entries only.
 */
export function isSwitchedOn(entry: unknown): boolean {
  return !(
    entry !== null &&
    typeof entry === 'object' &&
    'enabled' in entry &&
    entry.enabled === false
  );
}

/**
 * Every local folder named anywhere in stored job/workflow JSON or the
 * allowlist setting (switched-off entries skipped, T2). Over-collecting is harmless (a grant on a folder no job
 * uses any more); missing one turns a scheduled backup into a failure.
 */
export function collectConfiguredFolders(sources: {
  jobs: readonly string[];
  workflows: readonly string[];
  allowedRoots: string | null;
}): string[] {
  const found: string[] = [];
  const visit = (value: unknown, key?: string): void => {
    if (typeof value === 'string') {
      if (
        key !== undefined &&
        PATH_KEYS.has(key) &&
        (isAbsoluteWindowsPath(value) || isUncPath(value))
      )
        found.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value !== null && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) visit(v, k);
    }
  };
  for (const raw of [...sources.jobs, ...sources.workflows]) {
    try {
      const entry = JSON.parse(raw) as unknown;
      if (isSwitchedOn(entry)) visit(entry);
    } catch {
      // A row that is not JSON names no folder.
    }
  }
  if (sources.allowedRoots !== null) {
    try {
      const roots: unknown = JSON.parse(sources.allowedRoots);
      if (Array.isArray(roots)) {
        for (const r of roots) if (typeof r === 'string' && isAbsoluteWindowsPath(r)) found.push(r);
      }
    } catch {
      // Unparseable allowlist: nothing to grant from it.
    }
  }
  return found;
}

/** `\\server\share…` (either slash). */
export function isUncPath(p: string): boolean {
  return /^(\\\\|\/\/)[^\\/]/.test(p);
}

/**
 * WP10 10d: `\\server\share` of a plain UNC path, lower-cased (SMB names
 * are case-insensitive) — or null for anything else: the forward-slash
 * spelling, device paths (`\\?\`, `\\.\`), and any `.` / `..` segment,
 * whose share is not what it reads like. Lexical only, no I/O, and without
 * the core barrel (this module is part of the light client entry). Errs
 * towards null: a folder it cannot place counts as unregistered and blocks.
 */
export function uncShareKey(p: string): string | null {
  if (!p.startsWith('\\\\')) return null;
  const parts = p.slice(2).split('\\');
  const [server, share] = parts;
  if (server === undefined || share === undefined) return null;
  if (server === '' || server === '?' || server === '.' || share === '') return null;
  if (parts.some((seg) => seg === '.' || seg === '..' || seg.includes('/'))) return null;
  return `\\\\${server}\\${share}`.toLowerCase();
}

/** `C:\…` only — no UNC (the machine account reaches shares), no relative. */
export function isAbsoluteWindowsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p);
}

/** Why a folder was not granted — printed, never silently skipped. */
export type GrantRefusal =
  | 'not-absolute'
  | 'protected'
  | 'missing'
  | 'not-a-folder'
  | 'link'
  | 'link-in-path'
  /**
   * A standard user owns the folder or an ancestor: an elevated grant is
   * refused. The user's own app grants it, with the user's own rights.
   */
  | 'user-owned'
  /**
   * 0.12.0 VM smoke: the owner / ACEs of an ancestor could not be read (a
   * PowerShell timeout under load). Refused all the same — but not reported
   * as a folder a standard user controls.
   */
  | 'security-unreadable'
  /**
   * WP10 10d: a UNC path. An NTFS grant on a NAS from this machine is never
   * made — a registered share is reached with its own user and password.
   */
  | 'network-share';

export interface GrantVetDeps {
  /** Structural checks + OS denylist (`resolveSafePath` without allowlist). */
  policyAllows: (p: string) => boolean;
  lstat: (p: string) => { isSymbolicLink(): boolean; isDirectory(): boolean } | null;
  realpath: (p: string) => string | null;
  /** Owner and ACEs of `p`, or null when they cannot be read. */
  securityOf: (p: string) => AclReport | null;
  /** Why the last `securityOf(p)` was null (`timeout`, …), when known. */
  securityFailure?: (p: string) => string | null;
}

/**
 * Owners under whom no standard user can rename, delete or replace an entry:
 * SYSTEM, Administrators, TrustedInstaller.
 */
const PRIVILEGED_OWNERS: ReadonlySet<string> = new Set([
  'S-1-5-18',
  'S-1-5-32-544',
  'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464',
]);

/**
 * Whether an ELEVATED caller may grant the service account access to
 * `folder`. Every grant runs as an administrator, so a folder that is — or
 * passes through — a junction a standard user planted would hand the
 * service account (which that user controls through the API) write access to
 * the junction's target: `C:\Windows\System32`, another user's profile. The
 * folder must be a real directory whose canonical path IS its path, and
 * outside the OS denylist. Folders read from the service database are vetted
 * the same way: the database is written through the API. Folders a standard
 * user owns (or sits below) are refused with `user-owned` — see the loop.
 */
export function vetFolderForGrant(folder: string, deps: GrantVetDeps): GrantRefusal | null {
  if (isUncPath(folder)) return 'network-share';
  if (!isAbsoluteWindowsPath(folder)) return 'not-absolute';
  if (!deps.policyAllows(folder)) return 'protected';
  const stat = deps.lstat(folder);
  if (stat === null) return 'missing';
  if (stat.isSymbolicLink()) return 'link';
  if (!stat.isDirectory()) return 'not-a-folder';
  const real = deps.realpath(folder);
  if (real === null) return 'missing';
  if (path.win32.resolve(real).toLowerCase() !== path.win32.resolve(folder).toLowerCase()) {
    return 'link-in-path';
  }
  // Vetting and icacls are two steps; `/L` protects only the LAST component.
  // Whoever owns an ancestor can swap it for a junction in between and steer
  // an administrator's grant into any directory. So an elevated grant needs
  // the whole chain owned by principals no standard user can act as.
  //
  // Owner alone is not enough: an Administrators-owned `D:\Data` with an
  // inherited `Authenticated Users: Modify` can be renamed and replaced by
  // any user. So no ancestor may give anyone but the privileged principals
  // the right to delete, re-own or re-permission it. The folder itself may
  // already carry the service account's own grant (a repeated grant).
  const target = path.win32.resolve(folder);
  for (let current = target; ;) {
    const security = deps.securityOf(current);
    // VM smoke before 0.12.0: unreadable (timeout) is not "user-owned".
    if (security === null) return 'security-unreadable';
    if (!PRIVILEGED_OWNERS.has(security.owner)) return 'user-owned';
    const exposed = security.aces.some(
      (ace) =>
        grantsReplace(ace) &&
        !PRIVILEGED_OWNERS.has(ace.sid) &&
        !(current === target && ace.sid === serviceSid()),
    );
    if (exposed) return 'user-owned';
    const parent = path.win32.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/** CREATOR OWNER: becomes the creating (privileged) account on a new child. */
const SID_CREATOR_OWNER = 'S-1-3-0';

export interface DataDirVetOptions {
  /**
   * The re-vet right before a privileged write (fix run 5): the chain was
   * created by then, so a missing ancestor is a refusal on its own.
   */
  requireExisting?: boolean;
}

/**
 * Review 2026-11-12 #62 (owner decision R3 #62): whether the data dir's
 * ANCESTORS may carry a privileged ACL write. Preparing the data dir runs
 * Set-Acl and `icacls … /setowner /T` + `/reset /T` as an administrator (or
 * as LocalSystem); an ancestor a standard user can rename — owned by them, or
 * Administrators-owned with an inherited `Authenticated Users: Modify` like
 * a data volume's root — lets them swap in a junction between the checks and
 * the writes and re-own `C:\Program Files\SyncVault`. The chain rule of
 * {@link vetFolderForGrant}, from the parent up; the data dir itself is
 * excluded (it is about to be hardened). Every existing ancestor must also
 * be its own canonical path (no junction anywhere above).
 *
 * Fix run 5: an ancestor that does not exist yet is created by the elevated
 * caller — unless a standard user creates it first, as a junction. So it
 * passes only when the nearest EXISTING ancestor gives no one but the
 * privileged principals the right to create a file or folder there (or, via
 * an inheriting ACE, in the new folder); otherwise it is `missing`. With
 * `requireExisting` (the re-vet before each privileged write) any missing
 * ancestor is `missing`.
 */
export function vetDataDirAncestors(
  dataDir: string,
  deps: GrantVetDeps,
  options: DataDirVetOptions = {},
): GrantRefusal | null {
  return findDataDirAncestorRefusal(dataDir, deps, options)?.refusal ?? null;
}

/** A refused data-dir chain: why, at which folder, and (unreadable ACL) the cause. */
export interface DataDirAncestorRefusal {
  refusal: GrantRefusal;
  folder: string;
  cause?: string;
}

/** {@link vetDataDirAncestors}, naming the folder (and cause) of the refusal. */
export function findDataDirAncestorRefusal(
  dataDir: string,
  deps: GrantVetDeps,
  options: DataDirVetOptions = {},
): DataDirAncestorRefusal | null {
  const p = pathFlavor(dataDir);
  const fold = (s: string): string => (p === path.win32 ? s.toLowerCase() : s);
  const target = p.resolve(dataDir);
  let missingBelow = false;
  for (let current = p.dirname(target); ;) {
    const stat = deps.lstat(current);
    if (stat === null) {
      if (options.requireExisting === true) return { refusal: 'missing', folder: current };
      missingBelow = true;
    } else {
      if (stat.isSymbolicLink()) return { refusal: 'link', folder: current };
      const real = deps.realpath(current);
      if (real === null || fold(p.resolve(real)) !== fold(current)) {
        return { refusal: 'link-in-path', folder: current };
      }
      const security = deps.securityOf(current);
      if (security === null) {
        const cause = deps.securityFailure?.(current) ?? null;
        return {
          refusal: 'security-unreadable',
          folder: current,
          ...(cause !== null ? { cause } : {}),
        };
      }
      if (
        !PRIVILEGED_OWNERS.has(security.owner) ||
        security.aces.some((ace) => grantsReplace(ace) && !PRIVILEGED_OWNERS.has(ace.sid))
      ) {
        return { refusal: 'user-owned', folder: current };
      }
      // The nearest existing ancestor of a missing one: nobody else may
      // create entries in it (or in the folder the caller creates there).
      if (
        missingBelow &&
        security.aces.some(
          (ace) =>
            grantsCreateChild(ace) &&
            !PRIVILEGED_OWNERS.has(ace.sid) &&
            ace.sid !== SID_CREATOR_OWNER,
        )
      ) {
        return { refusal: 'missing', folder: current };
      }
      missingBelow = false;
    }
    const parent = p.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  // No existing ancestor at all (a drive that is not there): nothing vetted.
  return missingBelow ? { refusal: 'missing', folder: p.dirname(target) } : null;
}

/**
 * Where winsw writes its own logs: inside the data dir, which the account
 * may write anyway. NOT winsw's folder under Program Files — the account
 * must never be able to modify the wrapper or its XML, which an
 * administrator executes again on the next `service install` (security
 * review 2026-10-03).
 */
export function winswLogDir(dataDir: string): string {
  return pathFlavor(dataDir).join(dataDir, 'logs', 'winsw');
}

/**
 * `path.win32` for a Windows path (always, in production); the host's own
 * `path` for a POSIX one — only the Linux specs hand these helpers POSIX temp
 * dirs, and `path.win32` would turn `/tmp/x` into a relative `\tmp\x`.
 */
function pathFlavor(p: string): typeof path.win32 {
  return p.startsWith('/') ? path.posix : path.win32;
}

/** `xml` with its `<logpath>` set to `dir` (replaced, or added before `</service>`). */
export function withWinswLogpath(xml: string, dir: string): string {
  const escaped = dir.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const element = `<logpath>${escaped}</logpath>`;
  if (/<logpath>[\s\S]*?<\/logpath>/.test(xml)) {
    return xml.replace(/<logpath>[\s\S]*?<\/logpath>/, element);
  }
  return xml.replace(/<\/service>\s*$/, `  ${element}\n</service>\n`);
}

/** What `ensureWinswLogDir` needs from the filesystem. */
export interface WinswLogDirFs {
  exists: (p: string) => boolean;
  isLink: (p: string) => boolean;
  /** One level, NOT recursive: a recursive mkdir follows a planted junction. */
  mkdir: (p: string) => void;
  securityOf: (p: string) => AclReport | null;
  /** Why the last `securityOf(p)` was null (`timeout`, …), when known. */
  securityFailure?: (p: string) => string | null;
}

export interface WinswLogFs extends WinswLogDirFs {
  read: (p: string) => string;
  write: (p: string, content: string) => void;
}

const SYSTEM_OR_ADMINS: ReadonlySet<string> = new Set(['S-1-5-18', 'S-1-5-32-544']);

/**
 * Create `<data>\logs\winsw` — winsw does not create its `<logpath>` and
 * refuses to start without it (F2: a service installed on the not-ready path
 * died with DirectoryNotFoundException). The data dir itself was vetted by
 * the caller. Below it, every level is created on its own and checked BEFORE
 * the next one is created inside it: the service account may write the data
 * dir, so `logs` could be a junction. Run while nothing runs as that account.
 */
export function ensureWinswLogDir(opts: { logDir: string; fs: WinswLogDirFs }): void {
  const { logDir, fs } = opts;
  const p = pathFlavor(logDir);
  const dataDir = p.dirname(p.dirname(logDir));
  for (const level of [p.join(dataDir, 'logs'), logDir]) {
    if (!fs.exists(level)) fs.mkdir(level);
    if (fs.isLink(level)) throw new Error(`${level} is a symbolic link`);
    const security = fs.securityOf(level);
    if (security === null)
      throw new SecurityUnreadableError(level, fs.securityFailure?.(level) ?? null);
    if (!SYSTEM_OR_ADMINS.has(security.owner)) {
      throw new Error(`${level} is not owned by SYSTEM or Administrators`);
    }
  }
}

/**
 * Point winsw's `<logpath>` at `logDir`, creating that folder first — winsw
 * does not create it and refuses to start without it (found in the Windows
 * 11 VM: `DirectoryNotFoundException ... syncvault.wrapper.log`). Returns a
 * `restore()` that puts the original XML back, for the rollback: without it
 * a failed switch left the service unable to start even as LocalSystem.
 * Null when there is no winsw XML to rewrite.
 */
export function pointWinswLogs(opts: {
  daemonDir: string;
  logDir: string;
  fs: WinswLogFs;
}): { restore: () => void } | null {
  const { daemonDir, logDir, fs } = opts;
  const xmlPath = pathFlavor(daemonDir).join(daemonDir, `${SERVICE_KEY.replace(/\.exe$/, '')}.xml`);
  if (!fs.exists(xmlPath)) return null;
  // A link here would make this administrator write elsewhere.
  if (fs.isLink(xmlPath)) throw new Error(`${xmlPath} is a symbolic link`);
  // If the service account could ever write here, the XML's content is not
  // ours any more (it names the executable the SCM starts): an administrator
  // must not read it back and re-save it. Refuse and ask for a reinstall.
  const sid = serviceSid();
  for (const target of [daemonDir, xmlPath]) {
    const security = fs.securityOf(target);
    if (security === null)
      throw new SecurityUnreadableError(target, fs.securityFailure?.(target) ?? null);
    if (!SYSTEM_OR_ADMINS.has(security.owner)) {
      throw new Error(`${target} is not owned by SYSTEM or Administrators`);
    }
    if (security.aces.some((ace) => ace.sid === sid)) {
      throw new Error(
        `${target} grants the service account access, so its content cannot be trusted. ` +
          'Run "syncvault service uninstall" and "syncvault service install".',
      );
    }
  }
  ensureWinswLogDir({ logDir, fs });
  const original = fs.read(xmlPath);
  const next = withWinswLogpath(original, logDir);
  if (next !== original) fs.write(xmlPath, next);
  return {
    restore: (): void => {
      if (next !== original) fs.write(xmlPath, original);
    },
  };
}
