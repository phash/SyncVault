// ---------------------------------------------------------------------------
// SyncVault — FilePathPolicy (SEC-C2)
// ---------------------------------------------------------------------------
// Central path validator. Rejects traversal sequences, device paths, null
// bytes, and OS-critical directories unconditionally. Optionally enforces a
// user-configurable allowlist of root directories.
//
// UNC (WP10): a plain `\\server\share\…` path (`unc-path.ts`) is structurally
// fine on Windows; at run time it is admitted only below an allowlisted UNC
// root — registering a network share puts its root there. A UNC path is never
// dereferenced (no network I/O) unless the allowlist names its share (SEC-7:
// a realpath of `\\attacker\x` makes the machine account authenticate
// there). POSIX hosts refuse every UNC spelling (mount the share instead).
//
// Allowlist semantics:
//   allowedRoots = undefined   → skip allowlist check (structural checks still apply)
//   allowedRoots = []          → reject ALL paths (no roots configured)
//   allowedRoots = [...paths]  → only allow paths inside one of the listed roots
//
// The "undefined = skip" rule keeps backward compatibility when callers have
// not yet migrated to providing an explicit allowlist.
// ---------------------------------------------------------------------------

import path from 'node:path';

/** `path.win32` or `path.posix` — whichever the policy's host uses. */
type PlatformPath = typeof path.posix;
import fs from 'node:fs';
import os from 'node:os';
import { z } from 'zod';
import { SyncVaultError } from './errors.js';
import { isUncPathWithin, parseUncPath } from './unc-path.js';
import { uncConnections } from './unc-connections.js';
import { createConsoleLogger, type StructuredLogger } from '../logging/structured-logger.js';

// ── Error classes ──────────────────────────────────────────────────────────

/**
 * Thrown when a path contains a traversal sequence, UNC prefix, device prefix,
 * null byte, or other structurally dangerous pattern.
 */
export class PathTraversalError extends SyncVaultError {
  constructor(message: string) {
    super(message, 'PATH_TRAVERSAL', {});
    this.name = 'PathTraversalError';
  }
}

/**
 * Thrown when a structurally valid path is outside the configured allowlist or
 * falls inside an always-denied OS-critical location.
 */
export class PathNotAllowedError extends SyncVaultError {
  constructor(message: string) {
    super(message, 'PATH_NOT_ALLOWED', {});
    this.name = 'PathNotAllowedError';
  }
}

// ── Options ────────────────────────────────────────────────────────────────

export interface PathPolicyOptions {
  /**
   * Explicit allowlist of root directories.
   * - undefined (default): skip allowlist check — only structural checks apply.
   * - [] (empty array): reject every path — no roots are permitted.
   * - [...paths]: only allow paths inside one of these roots.
   */
  allowedRoots?: string[];
  /**
   * WP10: admit a plain `\\server\share\…` path WITHOUT an allowlist. Off by
   * default — a UNC path without an allowlist is refused, so no caller that
   * does I/O on the result (a probe, a mkdir) can be made to contact a server
   * a client named (SEC-7). Opt in only where the result is never touched:
   * the structural Zod refines and the allowlist checks. With `allowedRoots`
   * the registered-root gate decides instead and this flag is not needed.
   * Never dereferenced without an allowlist; device paths and admin shares
   * stay refused either way.
   */
  allowUnc?: boolean;
  /**
   * WP10 10c: a path below an allowlisted share that THIS process has not
   * connected with credentials is refused (`PathNotAllowedError`) — any
   * filesystem call there would authenticate the computer account. With
   * `uncLexical` such a path is answered in its lexical form instead, without
   * a single filesystem call. Only for callers that never touch the result
   * (the folder check of the job builder). A connected share is dereferenced
   * as usual either way.
   */
  uncLexical?: boolean;
}

export interface WritePathPolicyOptions extends PathPolicyOptions {
  /**
   * When set, the canonical write target must lie inside the canonical form
   * of this directory — the job's destination root. A symlinked subfolder
   * inside the destination that points elsewhere (even somewhere allowed)
   * is refused, because the sync plan was computed for `root`, not for the
   * link target.
   */
  root?: string;
}

/**
 * Everything the policy needs from the machine it runs on. Production code
 * uses `nodePathPolicyHost()`; specs inject a fake so the Windows rules run
 * with `path.win32` semantics on a Linux host (TST-3).
 */
export interface PathPolicyHost {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  homedir: () => string;
  /** `fs.realpathSync.native` semantics: throws when the path is missing. */
  realpath: (p: string) => string;
  /** True only when `p` itself (not its target) is a symlink / junction. */
  isSymbolicLink: (p: string) => boolean;
  /**
   * WP10 10c: true when the share `p` lies on is connected with credentials
   * in this process (`unc-connections.ts`). Absent: never — fails closed.
   */
  uncShareConnected?: (p: string) => boolean;
  /**
   * WP10 10d: what `p` ITSELF is, without following it (lstat, then
   * readlink for a link): `missing` (or unreadable), `plain`, or a symlink /
   * junction with its raw target (null when it cannot be read). With it, the
   * policy walks a local path one component at a time before any realpath
   * and refuses a link whose target is a network path — a realpath through
   * it would open an SMB session as the process identity. Absent: no walk.
   */
  linkTarget?: (p: string) => LinkProbe;
}

/**
 * Review N1: thrown by the synchronous host shim of the async policy when an
 * answer it needs has not been fetched yet. Never escapes this module; every
 * `catch` in the policy that guards a host call rethrows it.
 */
class PolicyIoPending extends Error {
  constructor(
    readonly op: 'realpath' | 'linkTarget',
    readonly target: string,
  ) {
    super(`path policy lookup pending: ${op} ${target}`);
  }
}

/** One path component as {@link PathPolicyHost.linkTarget} sees it. */
export type LinkProbe =
  { kind: 'missing' } | { kind: 'plain' } | { kind: 'link'; target: string | null };

export interface PathPolicy {
  resolveSafePath(input: string, options?: PathPolicyOptions): string;
  resolveSafeWritePath(input: string, options?: WritePathPolicyOptions): string;
  resolveSafeReadPath(input: string, options?: WritePathPolicyOptions): string;
  isPathWithinRoot(child: string, root: string): boolean;
  /**
   * Review N2: a run policy walks the components of its roots once; this
   * makes the next call walk them again (the executors call it before every
   * delete batch). A no-op for a one-shot policy, which walks every call.
   */
  refreshRootWalks(): void;
}

/** The real process host. Read live on every call — env can change in tests. */
export function nodePathPolicyHost(): PathPolicyHost {
  return {
    platform: process.platform,
    env: process.env,
    homedir: () => os.homedir(),
    realpath: (p) => fs.realpathSync.native(p),
    isSymbolicLink: (p): boolean => {
      try {
        return fs.lstatSync(p).isSymbolicLink();
      } catch {
        return false;
      }
    },
    uncShareConnected: (p) => uncConnections.isConnected(p),
    linkTarget: (p): LinkProbe => {
      let isLink: boolean;
      try {
        isLink = fs.lstatSync(p).isSymbolicLink();
      } catch {
        return { kind: 'missing' };
      }
      if (!isLink) return { kind: 'plain' };
      try {
        return { kind: 'link', target: fs.readlinkSync(p) };
      } catch {
        return { kind: 'link', target: null };
      }
    },
  };
}

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * Relative paths under every user profile that are denied, not just under
 * the profile of the process. The service runs as LocalSystem / a virtual
 * account whose own USERPROFILE is `…\system32\config\systemprofile`, so a
 * denylist built from the process's profile used to protect nobody (SEC-8).
 */
const WIN_PER_PROFILE_DENIED = [
  '.ssh',
  '.gnupg',
  'AppData\\Roaming\\Microsoft\\Crypto',
  'AppData\\Roaming\\Microsoft\\Protect',
  // A file written here runs at the user's next logon.
  'AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup',
  // Packaged app data (productName) AND the dev-mode package-name dir —
  // before v0.10 only the dev `@syncvault` one was denied.
  'AppData\\Roaming\\SyncVault',
  'AppData\\Roaming\\@syncvault',
  // electron-updater's download cache: overwrite the staged installer and
  // the next "install update" click runs attacker code.
  'AppData\\Local\\syncvault-updater',
];

interface DeniedSet {
  /** Absolute locations denied with everything below them. */
  roots: string[];
  /** Profiles root + per-profile relative suffixes (Windows only). */
  profilesRoot?: string;
  perProfile: string[];
}

/**
 * Returns the OS-critical locations that are always denied regardless of the
 * configured allowlist.
 *
 * Extended in v0.2.2 for FILE-POLICY-H1: the pre-v0.2.2 version only populated
 * Windows paths which left Linux / macOS users with zero OS-level protection.
 * A fresh Linux install could use `source=/etc` without rejection.
 *
 * Windows system locations come from %SystemRoot% / %ProgramFiles% /
 * %ProgramData% (SEC-8): a Windows installed on D: used to get a denylist of
 * `C:\…` folders and no protection at all. The C: defaults stay as a floor.
 */
function getAlwaysDenied(host: PathPolicyHost): DeniedSet {
  const p = pathFor(host);
  const env = host.env;
  const roots: string[] = [];
  const dataDirOverride = env['SYNCVAULT_DATA_DIR'];
  if (dataDirOverride && p.isAbsolute(dataDirOverride)) roots.push(dataDirOverride);

  if (host.platform === 'win32') {
    const systemDrive = env['SystemDrive'] || 'C:';
    roots.push(
      'C:\\Windows',
      'C:\\Program Files',
      'C:\\Program Files (x86)',
      'C:\\ProgramData',
      `${systemDrive}\\Windows`,
      `${systemDrive}\\Program Files`,
      `${systemDrive}\\Program Files (x86)`,
      `${systemDrive}\\ProgramData`,
    );
    for (const key of [
      'SystemRoot',
      'windir',
      'ProgramFiles',
      'ProgramFiles(x86)',
      'ProgramW6432',
      'ProgramData',
    ]) {
      const value = env[key];
      if (value && p.isAbsolute(value)) roots.push(value);
    }
    // The process's own profile, for the case where it does not sit under
    // the shared profiles root (roaming / redirected profiles).
    const userProfile = env['USERPROFILE'];
    if (userProfile) {
      for (const rel of WIN_PER_PROFILE_DENIED) roots.push(p.join(userProfile, rel));
    }
    const appData = env['APPDATA'];
    if (appData) {
      roots.push(p.join(appData, 'SyncVault'), p.join(appData, '@syncvault'));
      roots.push(p.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'));
    }
    const localAppData = env['LOCALAPPDATA'];
    if (localAppData) roots.push(p.join(localAppData, 'syncvault-updater'));

    // Profiles root without touching the registry: %PUBLIC% lives directly
    // in it (`C:\Users\Public`); otherwise `%SystemDrive%\Users`.
    const pub = env['PUBLIC'];
    const profilesRoot = pub && p.isAbsolute(pub) ? p.dirname(pub) : `${systemDrive}\\Users`;
    return {
      roots: roots.map((r) => p.normalize(r)),
      profilesRoot: p.normalize(profilesRoot),
      perProfile: WIN_PER_PROFILE_DENIED,
    };
  }

  // POSIX (Linux, macOS) system directories
  roots.push(
    '/etc',
    '/boot',
    '/proc',
    '/sys',
    '/dev',
    '/root',
    '/var/lib/sudo',
    '/private/etc', // macOS /etc is a symlink to /private/etc — deny the real one too
    '/private/var/db',
  );
  // User-scoped sensitive directories (via os.homedir() rather than $HOME
  // because Electron can clear HOME in some launch modes)
  const home = host.homedir();
  if (home) {
    roots.push(p.join(home, '.ssh'));
    roots.push(p.join(home, '.gnupg'));
    // SyncVault own app-data dir (Linux + macOS userData location)
    roots.push(p.join(home, '.config', 'SyncVault'));
    roots.push(p.join(home, '.local', 'share', 'SyncVault'));
    // Service data dir (`service/src/paths.ts` resolveDataDir)
    roots.push(p.join(home, '.local', 'state', 'syncvault'));
    roots.push(p.join(home, 'Library', 'Application Support', 'SyncVault')); // macOS
    roots.push(p.join(home, 'Library', 'Keychains'));
  }
  const xdgState = env['XDG_STATE_HOME'];
  if (xdgState && p.isAbsolute(xdgState)) roots.push(p.join(xdgState, 'syncvault'));
  const xdgConfig = env['XDG_CONFIG_HOME'];
  if (xdgConfig && p.isAbsolute(xdgConfig)) roots.push(p.join(xdgConfig, 'SyncVault'));

  return { roots: roots.map((r) => p.normalize(r)), perProfile: [] };
}

function pathFor(host: PathPolicyHost): PlatformPath {
  return host.platform === 'win32' ? path.win32 : path.posix;
}

/**
 * Case folding is a property of the filesystem, not of string comparison.
 * NTFS and (default) APFS are case-insensitive, so `C:\WINDOWS` IS
 * `C:\Windows` and must be denied. ext4 is not: folding there made an
 * allowlist root `/home/a/Docs` admit the unrelated `/home/a/docs` (CORE-27).
 * macOS stays folded — a case-sensitive APFS volume only costs a false
 * denial, while an unfolded default volume would be a denylist bypass.
 */
function foldFor(host: PathPolicyHost): (s: string) => string {
  return host.platform === 'win32' || host.platform === 'darwin'
    ? (s): string => s.toLowerCase()
    : (s): string => s;
}

/**
 * The always-denied folders that are SyncVault's OWN data (its database, logs,
 * config and update cache), as opposed to the user's secrets and the OS.
 * Per profile on Windows, like {@link WIN_PER_PROFILE_DENIED}.
 */
const WIN_PER_PROFILE_OWN_DATA = [
  'AppData\\Roaming\\SyncVault',
  'AppData\\Roaming\\@syncvault',
  'AppData\\Local\\syncvault-updater',
];

/**
 * True when `input` lies in SyncVault's own data folders — a subset of the
 * always-denied list (review 2026-11-12 #7).
 *
 * A NAME for a refusal, never a permission: whether a path may be used is
 * decided by `resolveSafePath` alone. The workflow executor uses it to tell a
 * backup of a whole profile that left out the app's own live database (by
 * design, said at info level) from one that left out the user's `.ssh` (a
 * Warning). Lexical on purpose: it is asked about paths the policy already
 * refused, without touching the disk again.
 */
export function isOwnAppDataPath(
  input: string,
  host: PathPolicyHost = nodePathPolicyHost(),
): boolean {
  const p = pathFor(host);
  const fold = foldFor(host);
  const env = host.env;
  const key = fold(p.resolve(input));
  const roots: string[] = [];
  const dataDir = env['SYNCVAULT_DATA_DIR'];
  if (dataDir && p.isAbsolute(dataDir)) roots.push(dataDir);
  if (host.platform === 'win32') {
    const appData = env['APPDATA'];
    if (appData) roots.push(p.join(appData, 'SyncVault'), p.join(appData, '@syncvault'));
    const localAppData = env['LOCALAPPDATA'];
    if (localAppData) roots.push(p.join(localAppData, 'syncvault-updater'));
    const systemDrive = env['SystemDrive'] || 'C:';
    const pub = env['PUBLIC'];
    const profilesRoot = pub && p.isAbsolute(pub) ? p.dirname(pub) : `${systemDrive}\\Users`;
    const profilesKey = fold(p.normalize(profilesRoot));
    if (key !== profilesKey && isWithinOrEqual(p, key, profilesKey)) {
      const profileName = p.relative(profilesKey, key).split(p.sep)[0] ?? '';
      for (const rel of WIN_PER_PROFILE_OWN_DATA) {
        if (isWithinOrEqual(p, key, fold(p.join(profilesKey, profileName, rel)))) return true;
      }
    }
  } else {
    const home = host.homedir();
    if (home) {
      roots.push(
        p.join(home, '.config', 'SyncVault'),
        p.join(home, '.local', 'share', 'SyncVault'),
        p.join(home, '.local', 'state', 'syncvault'),
        p.join(home, 'Library', 'Application Support', 'SyncVault'),
      );
    }
    const xdgState = env['XDG_STATE_HOME'];
    if (xdgState && p.isAbsolute(xdgState)) roots.push(p.join(xdgState, 'syncvault'));
    const xdgConfig = env['XDG_CONFIG_HOME'];
    if (xdgConfig && p.isAbsolute(xdgConfig)) roots.push(p.join(xdgConfig, 'SyncVault'));
  }
  return roots.some((root) => isWithinOrEqual(p, key, fold(p.normalize(root))));
}

/**
 * Returns true if `child` is equal to `parent` or nested within it. Both
 * arguments must already be folded with the host's case rule.
 */
function isWithinOrEqual(p: PlatformPath, child: string, parent: string): boolean {
  // A share root reads `\\nas\s` or `\\nas\s\` depending on who spelt it
  // (realpath keeps the separator); `path.relative` sees no relation between
  // the two. Drive roots (`c:\`) keep theirs — `c:` alone means "cwd on c:".
  if (p === path.win32) {
    child = trimUncSeparator(child);
    parent = trimUncSeparator(parent);
  }
  if (child === parent) return true;
  // path.relative returns '..' if child is above parent
  const rel = p.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !p.isAbsolute(rel);
}

function trimUncSeparator(s: string): string {
  return s.startsWith('\\\\') ? s.replace(/\\+$/, '') : s;
}

/** A lexical, already-structural path in UNC form (Windows hosts only reach here). */
function isUncForm(lexical: string): boolean {
  return lexical.startsWith('\\\\');
}

/**
 * The comparison form of a UNC path WITHOUT touching the network: the
 * normalised spelling from `unc-path.ts`. Roots and containment use it, so
 * only the checked path itself is ever dereferenced — and only once the
 * allowlist names its share.
 */
function uncLexicalKey(lexical: string): string {
  const parsed = parseUncPath(lexical);
  return parsed.ok ? parsed.value.path : lexical;
}

/**
 * Windows-only structural checks on the input AND on its `path.win32`
 * resolution (SEC-7). The pre-v0.10 check only looked for a literal `\\` or
 * `//` prefix, but `\/srv/share` and `/\.\pipe\x` resolve to the same UNC /
 * device paths — which `realpathSync` then opened, making the machine
 * account authenticate against an attacker-chosen SMB server. Everything
 * here runs before any filesystem call.
 */
function assertWindowsStructure(input: string, lexical: string): void {
  const raw = input.replace(/\//g, '\\');
  if (raw.startsWith('\\\\') || raw.startsWith('\\??\\') || /\\globalroot(\\|$)/i.test(raw)) {
    throw new PathTraversalError(`UNC/device paths are not allowed: ${input}`);
  }
  if (lexical.startsWith('\\\\') || !/^[A-Za-z]:\\/.test(lexical)) {
    throw new PathTraversalError(`UNC/device paths are not allowed: ${input}`);
  }
  // A `:` after the drive letter names an alternate data stream
  // (`file.txt::$DATA`, `file.txt:hidden`) — a second file the allowlist
  // never sees.
  if (lexical.slice(2).includes(':')) {
    throw new PathTraversalError(`Alternate data streams are not allowed: ${input}`);
  }
  // Win32 strips trailing dots and spaces from every segment, so
  // `C:\Windows.\System32` opens `C:\Windows\System32` while the string
  // comparison against the denylist sees a different folder.
  for (const segment of lexical.slice(3).split('\\')) {
    if (segment.endsWith('.') || segment.endsWith(' ')) {
      throw new PathTraversalError(`Path segment with a trailing dot or space: ${input}`);
    }
  }
}

/**
 * More reparse hops than Windows follows itself (63): a longer chain cannot
 * be opened by anyone, so the walk stops there and nothing is looked up.
 */
const MAX_LINK_HOPS = 64;

/**
 * A raw link target in the form the walk compares: the `\\?\` / `\??\`
 * prefixes of NT and Win32 file names dropped (`\\?\UNC\srv\s` →
 * `\\srv\s`, `\??\C:\x` → `C:\x`). A volume GUID path stays as it is.
 */
function plainLinkTarget(target: string): string {
  const t = target.replace(/\//g, '\\');
  const m = /^(?:\\\\\?\\|\\\?\?\\)(.*)$/.exec(t);
  if (m === null) return t;
  const rest = m[1] ?? '';
  if (/^unc\\/i.test(rest)) return `\\\\${rest.slice(4)}`;
  if (/^[A-Za-z]:(\\|$)/.test(rest)) return rest;
  // `\??\Volume{…}\` is how a mount point stores its volume.
  if (/^volume\{/i.test(rest)) return `\\\\?\\${rest}`;
  return t;
}

/** A local volume without a drive letter (`\\?\Volume{…}\`) — a mount folder. */
function isVolumeGuidPath(t: string): boolean {
  return /^\\\\\?\\volume\{[0-9a-f-]+\}(\\|$)/i.test(t);
}

/**
 * Review A1: the prefix SyncVault uses for a link target it refuses to
 * follow. It starts with `\\` so `refuseUncResult` refuses it and no
 * comparison key can ever match it — the walk answers with it instead of
 * letting realpath follow the link.
 */
const REFUSED_LINK_PREFIX = '\\\\?\\syncvault-refused-link\\';

/**
 * Review A1 (fail closed): the only link targets the walk follows are a
 * relative path (no root, no drive) and a plain drive path `X:\…` — after
 * `plainLinkTarget` dropped the `\\?\` / `\??\` prefix — plus a local
 * volume GUID path. Everything else (`\Device\Mup\…`, `\GLOBAL??\UNC\…`,
 * `\??\GLOBALROOT\…`, `\DosDevices\…`, a rooted `\x` without a drive, a
 * drive-relative `C:x`) may name a network redirector and is a network hop.
 */
function isFollowableTarget(t: string): boolean {
  if (/^[A-Za-z]:\\/.test(t) || isVolumeGuidPath(t)) return true;
  return !t.startsWith('\\') && !t.includes(':');
}

/** Where a link walk stands: the resolved local folder reached so far. */
interface WalkState {
  current: string;
  hops: number;
}

/** The end of a link walk over some components. */
type WalkResult =
  { kind: 'hop'; hop: string } | { kind: 'stopped' } | { kind: 'done'; state: WalkState };

/** `abs` as its root and the components below it. */
function splitWin(abs: string): { root: string; rest: string[] } {
  const root = path.win32.parse(abs).root;
  return {
    root,
    rest: abs
      .slice(root.length)
      .split('\\')
      .filter((s) => s !== ''),
  };
}

/**
 * WP10 10d: walk the components `rest` from `state.current` one at a time,
 * never following anything — each `linkTarget` call lstat's a component whose
 * parents are all known to be plain folders. A link is replaced by its target
 * and the walk goes on there; the first hop onto a network path (or a device)
 * ends it (`hop`: that network path with the rest of the input appended). A
 * missing component ends it as `stopped` (nothing below can be opened
 * either), and so does a chain longer than {@link MAX_LINK_HOPS}.
 *
 * Review A1: a target that is not followable ({@link isFollowableTarget})
 * or cannot be read is answered as `REFUSED_LINK_PREFIX` + target — never
 * left to realpath, which would follow it through the redirector.
 */
function walkLinks(
  host: PathPolicyHost,
  state: WalkState,
  components: string[],
  onBoundary?: (consumed: number, state: WalkState) => void,
): WalkResult {
  const linkTarget = host.linkTarget;
  if (linkTarget === undefined) return { kind: 'stopped' };
  const p = path.win32;
  let current = state.current;
  let rest = [...components];
  let hops = state.hops;
  // How many of `components` are still ahead: the walk stands at the end of
  // an input prefix whenever exactly that many entries are left in `rest`.
  let ahead = components.length;
  while (rest.length > 0) {
    if (rest.length === ahead) ahead -= 1;
    const segment = rest.shift() ?? '';
    const next = p.join(current, segment);
    const probe = linkTarget(next);
    if (probe.kind === 'missing') return { kind: 'stopped' };
    if (probe.kind === 'plain') {
      current = next;
      if (rest.length === ahead) onBoundary?.(components.length - ahead, { current, hops });
      continue;
    }
    if (probe.target === null) {
      return { kind: 'hop', hop: `${REFUSED_LINK_PREFIX}unreadable target of ${next}` };
    }
    hops += 1;
    if (hops > MAX_LINK_HOPS) return { kind: 'stopped' };
    const target = plainLinkTarget(probe.target);
    if (target.startsWith('\\\\') && !isVolumeGuidPath(target) && parseUncPath(target).ok) {
      return { kind: 'hop', hop: rest.length === 0 ? target : p.join(target, ...rest) };
    }
    if (!isFollowableTarget(target)) {
      return { kind: 'hop', hop: `${REFUSED_LINK_PREFIX}${probe.target}` };
    }
    const resolved = p.isAbsolute(target) ? p.resolve(target) : p.resolve(current, target);
    const there = splitWin(resolved);
    current = there.root;
    rest = [...there.rest, ...rest];
    if (rest.length === ahead) onBoundary?.(components.length - ahead, { current, hops });
  }
  return { kind: 'done', state: { current, hops } };
}

/**
 * The whole walk of `lexical` from its drive root: the network hop, or null
 * when there is none. Review A6: in a one-shot policy every component is
 * lstat'ed on every call; a run policy (review N2) starts below a root it
 * walked before — see `createPathPolicy`.
 */
function networkHopOf(host: PathPolicyHost, lexical: string): string | null {
  const start = splitWin(lexical);
  const result = walkLinks(host, { current: start.root, hops: 0 }, start.rest);
  return result.kind === 'hop' ? result.hop : null;
}

/**
 * Dereference symlinks along a path by walking upward to the longest existing
 * ancestor, calling realpath on it, then re-appending the trailing
 * non-existing segments.
 *
 * Returns the resolved path even if the path does not exist at all (in which
 * case the deepest resolvable ancestor is dereferenced). Never throws.
 *
 * This is the core of the SEC-M4 fix. Without it, `resolveSafePath` was
 * purely lexical and could be bypassed with a symlink / junction inside an
 * allowed root.
 */
function dereferenceSymlinks(host: PathPolicyHost, absolutePath: string): string {
  const p = pathFor(host);
  // Walk up to the longest ancestor we can successfully realpath.
  //
  // We catch ALL errors from realpath (not just ENOENT) and walk up. Two
  // reasons:
  //   1. ENOENT — the segment doesn't exist (e.g. the user passed a
  //      brand-new destination path). Walk up until we find the parent.
  //   2. EACCES / EPERM / EIO — we can't stat this segment. Falling back
  //      to the LEXICAL path (via walk-up) is safe because the outer
  //      allowlist + denylist check runs on the returned string; the
  //      worst case is a symlink under an unreadable segment is missed,
  //      which is the pre-v0.2.2 behaviour — no regression.
  //
  // CLEAN-08: bounded walk-up depth (defense against a pathological path with
  // an absurd number of segments). 1024 is far beyond any real filesystem depth.
  const MAX_PATH_TRAVERSAL_DEPTH = 1024;
  let existingAncestor = absolutePath;
  const trailingSegments: string[] = [];
  for (let i = 0; i < MAX_PATH_TRAVERSAL_DEPTH; i++) {
    try {
      const real = host.realpath(existingAncestor);
      return trailingSegments.length === 0 ? real : p.join(real, ...trailingSegments.reverse());
    } catch (err) {
      if (err instanceof PolicyIoPending) throw err;
      // Any error — pop the last segment and try the parent. See the
      // comment block above for why we treat EACCES like ENOENT here.
      const parent = p.dirname(existingAncestor);
      if (parent === existingAncestor) {
        // Reached the filesystem root and we still couldn't realpath.
        // Return the lexical path as-is — nothing left to dereference.
        return absolutePath;
      }
      trailingSegments.push(p.basename(existingAncestor));
      existingAncestor = parent;
    }
  }
  return absolutePath;
}

/**
 * Builds a policy bound to `host`. The module-level `resolveSafePath` /
 * `resolveSafeWritePath` / `isPathWithinRoot` exports are this, bound to the
 * real process — kept as plain functions so the many existing call sites
 * stay unchanged.
 */
export function createPathPolicy(
  host: PathPolicyHost,
  tuning: { cacheRoots?: boolean } = {},
): PathPolicy {
  const p = pathFor(host);
  const fold = foldFor(host);

  // Review 2026-11-12 #28 — see `createRunPathPolicy`. Only ROOTS are
  // remembered (the denylist, the canonical key of each allowed / write root,
  // the share a drive letter maps to); the path being checked is resolved
  // fresh on every call, so a link re-pointed mid-run still fails closed.
  const cache = tuning.cacheRoots === true;
  let deniedMemo: DeniedSet | undefined;
  const deniedOf = (): DeniedSet =>
    cache ? (deniedMemo ??= getAlwaysDenied(host)) : getAlwaysDenied(host);
  const rootKeys = new Map<string, string>();
  const rootKeyOf = (root: string): string => {
    const hit = cache ? rootKeys.get(root) : undefined;
    if (hit !== undefined) return hit;
    const lexicalRoot = p.resolve(root);
    // A UNC root (a registered share) is compared lexically: no network I/O
    // for roots, ever. A share that answers with another name (DFS) then
    // falls outside the root — refused, never widened.
    const key = fold(
      host.platform === 'win32' && isUncForm(lexicalRoot)
        ? uncLexicalKey(lexicalRoot)
        : canonicalOf(lexicalRoot, [root]),
    );
    if (cache) rootKeys.set(root, key);
    return key;
  };
  const driveShares = new Map<string, string | null>();
  const shareOf = (drive: string): string | null => {
    if (cache && driveShares.has(drive)) return driveShares.get(drive) ?? null;
    let share: string | null;
    try {
      share = host.realpath(drive);
    } catch (err) {
      if (err instanceof PolicyIoPending) throw err;
      share = null;
    }
    // Only a successful lookup is remembered: one failure (a NAS still
    // waking up) would otherwise refuse every later path on the drive for
    // the rest of the run.
    if (cache && share !== null) driveShares.set(drive, share);
    return share;
  };

  /**
   * Mapped network drives (`net use M: \\nas\backup`). `realpathSync.native`
   * answers a path on such a drive in its UNC form, so the canonical result
   * of `M:\vaultBackup` used to be `\\nas\backup\vaultBackup` — and the next
   * validation of that result, which every destination gets
   * (`mkdirAndReverify`), refused it as a UNC input. Every backup to a
   * network drive failed, however it was granted.
   *
   * A UNC result that lies below the share the drive letter itself maps to is
   * given back in the drive-letter form, so the policy accepts its own
   * output. Anything else is returned unchanged: a UNC result that is NOT
   * below the drive's own mapping came through a link, and `canonicalise`
   * refuses it.
   */
  function keepDriveForm(lexical: string, real: string): string {
    if (host.platform !== 'win32' || !real.startsWith('\\\\')) return real;
    if (!/^[A-Za-z]:\\/.test(lexical)) return real;
    const drive = `${lexical.charAt(0).toUpperCase()}:\\`;
    // Cached per run (#28): a drive re-mapped mid-run makes the fresh `real`
    // fall outside the cached share, so it stays UNC and is refused.
    const share = shareOf(drive);
    if (share === null) return real;
    const shareRoot = share.replace(/\\+$/, '');
    if (!shareRoot.startsWith('\\\\')) return real;
    const key = fold(real);
    const shareKey = fold(shareRoot);
    if (key === shareKey) return drive;
    if (key.startsWith(shareKey + '\\')) return drive + real.slice(shareRoot.length + 1);
    return real;
  }

  /**
   * WP10 10d: the realpath of a local path follows every link on it — one
   * onto `\\server\share` opens an SMB session as the process identity
   * (the computer account in service mode) before anything here could refuse
   * the answer. The path is walked first ({@link networkHopOf}); a network
   * hop is returned as is, never looked up, and `refuseUncResult` refuses
   * it. Skipped on a mapped drive: its links are the server's (remote-to-
   * remote / remote-to-local evaluation is off by default), and every lstat
   * there would be a round trip.
   */
  function dereference(lexical: string, roots: readonly string[] = []): string {
    if (host.platform === 'win32' && host.linkTarget !== undefined && !isUncForm(lexical)) {
      if (!onMappedDrive(lexical)) {
        if (cache) for (const root of roots) primeRootWalk(root);
        const result = walkBelowKnownRoot(lexical, false);
        if (result.kind === 'hop') return result.hop;
      }
    }
    return dereferenceSymlinks(host, lexical);
  }

  function onMappedDrive(lexical: string): boolean {
    const drive = /^[A-Za-z]:\\/.test(lexical) ? `${lexical.charAt(0).toUpperCase()}:\\` : null;
    return drive !== null && (shareOf(drive)?.startsWith('\\\\') ?? false);
  }

  // Review N2: in a run policy the walk state at the end of every prefix of a
  // ROOT's components (allowed roots, the write / read root) is remembered,
  // keyed by the folded lexical prefix; a checked path starts its walk at the
  // longest remembered prefix and lstat's only the components below it —
  // fresh on every call. Only root walks write here, so a component below a
  // root is never taken from memory. `refreshRootWalks` forgets it all.
  const prefixWalks = new Map<string, WalkState>();
  const primedRoots = new Set<string>();

  /** The link walk of `lexical`, from the longest remembered root prefix. */
  function walkBelowKnownRoot(lexical: string, record: boolean): WalkResult {
    const { root, rest } = splitWin(lexical);
    let start = 0;
    let state: WalkState = { current: root, hops: 0 };
    if (cache) {
      for (let i = rest.length; i > 0; i--) {
        const hit = prefixWalks.get(fold(path.win32.join(root, ...rest.slice(0, i))));
        if (hit !== undefined) {
          start = i;
          state = hit;
          break;
        }
      }
    }
    const onBoundary =
      cache && record
        ? (consumed: number, reached: WalkState): void => {
            prefixWalks.set(
              fold(path.win32.join(root, ...rest.slice(0, start + consumed))),
              reached,
            );
          }
        : undefined;
    return walkLinks(host, state, rest.slice(start), onBoundary);
  }

  /** Walks a root's components once per run (until `refreshRootWalks`). */
  function primeRootWalk(root: string): void {
    const lexicalRoot = path.win32.resolve(root);
    const key = fold(lexicalRoot);
    if (primedRoots.has(key)) return;
    if (isUncForm(lexicalRoot) || !/^[A-Za-z]:\\/.test(lexicalRoot)) return;
    if (onMappedDrive(lexicalRoot)) return;
    // A root that is missing (not created yet) or leads onto a share is not
    // marked: it is walked again on the next call.
    if (walkBelowKnownRoot(lexicalRoot, true).kind === 'done') primedRoots.add(key);
  }

  /** Symlink dereference (SEC-M4) in the form every comparison here uses. */
  function canonicalOf(lexical: string, roots: readonly string[] = []): string {
    return keepDriveForm(lexical, dereference(lexical, roots));
  }

  /** Steps 1–2: structural checks only; returns the lexical absolute path. */
  function structural(input: string, options: PathPolicyOptions): string {
    // ── 1. Structural: empty & null bytes ───────────────────────────────────
    if (!input || typeof input !== 'string') {
      throw new PathTraversalError('Path must be a non-empty string');
    }
    if (input.includes('\0')) {
      throw new PathTraversalError('Path contains a null byte');
    }

    // ── 2. Structural: UNC and device paths ─────────────────────────────────
    // Windows device paths (\\?\, \\.\) and the forward-slash spelling
    // //server/share are refused. A plain \\server\share\… (WP10) passes on
    // Windows only — the allowlist decides at run time; `parseUncPath`
    // refuses admin shares (C$, ADMIN$, IPC$, PRINT$) and device namespaces.
    if (input.startsWith('//')) {
      throw new PathTraversalError(`UNC/device paths are not allowed: ${input}`);
    }
    if (input.startsWith('\\\\')) {
      if (host.platform !== 'win32') {
        throw new PathTraversalError(
          `UNC paths are only supported on Windows (mount the share and use the mount path): ${input}`,
        );
      }
      const unc = parseUncPath(input);
      if (!unc.ok) {
        throw new PathTraversalError(`UNC/device paths are not allowed (${unc.reason}): ${input}`);
      }
      // Default refusal: only an allowlist (checked lexically before any
      // lookup) or an explicit opt-in admits a share path.
      if (options.allowedRoots === undefined && options.allowUnc !== true) {
        throw new PathTraversalError(`UNC paths are not allowed here: ${input}`);
      }
      return unc.value.path;
    }
    const lexical = p.resolve(input);
    if (host.platform === 'win32') assertWindowsStructure(input, lexical);
    return lexical;
  }

  /**
   * A canonical result on a network share is refused unless the input was a
   * plain UNC path itself (WP10) and the result is one too.
   */
  function refuseUncResult(input: string, lexical: string, resolved: string): void {
    // A local path whose link leads onto a network share: the UNC rule of
    // step 2 applies to where a path goes, not only to how it is spelt.
    // Refused here, up front, rather than by the next validation of the
    // result in the middle of a run.
    if (host.platform === 'win32' && resolved.startsWith(REFUSED_LINK_PREFIX)) {
      throw new PathTraversalError(
        `Path goes through a link that is not a local folder (refused): ${input} -> ${resolved.slice(REFUSED_LINK_PREFIX.length)}`,
      );
    }
    if (host.platform === 'win32' && resolved.startsWith('\\\\')) {
      if (isUncForm(lexical) && parseUncPath(resolved).ok) return;
      throw new PathTraversalError(
        `Path resolves to a network share (UNC), which is not allowed: ${input} -> ${resolved}`,
      );
    }
  }

  /**
   * WP10 / SEC-7: a UNC path is dereferenced only when the allowlist names
   * its share — checked LEXICALLY first, so an unlisted server is never
   * contacted. Without an allowlist (the structural Zod refines) a UNC path
   * is not dereferenced at all. 10c: and only once this process connected
   * the share with its credentials — before that, any lookup authenticates
   * the computer account (refused, or lexical with `uncLexical`). True when
   * the path may be dereferenced.
   */
  function uncMayDereference(lexical: string, options: PathPolicyOptions): boolean {
    if (host.platform !== 'win32' || !isUncForm(lexical)) return true;
    const { allowedRoots } = options;
    if (allowedRoots === undefined) return false;
    if (!allowedRoots.some((root) => isUncPathWithin(lexical, root))) {
      throw new PathNotAllowedError(`Path is not within any allowed root: ${lexical}`);
    }
    if (host.uncShareConnected?.(lexical) === true) return true;
    if (options.uncLexical === true) return false;
    throw new PathNotAllowedError(
      `Network share is not connected (its credentials are needed first): ${lexical}`,
    );
  }

  /** Steps 1–3: structural checks, then lexical resolve + symlink deref. */
  function canonicalise(input: string, options: PathPolicyOptions): string {
    const roots = options.allowedRoots ?? [];
    const lexical = structural(input, options);
    if (!uncMayDereference(lexical, options)) return lexical;

    // ── 3. Canonicalise — symlink dereference (SEC-M4) ──────────────────────
    // SEC-M4: before v0.2.2 we only did `path.resolve()` (purely lexical). A
    // symlink at `~/Documents/evil → /etc` (Linux) or an NTFS junction
    // pointing at `C:\Windows` passed the lexical resolve AND the allowlist
    // check, then the scanner read the contents of the target. Realpath on
    // the longest existing ancestor also expands 8.3 short names.
    const resolved = canonicalOf(lexical, roots);
    refuseUncResult(input, lexical, resolved);
    return resolved;
  }

  /** Steps 4–5: denylist and allowlist on an already canonical path. */
  function assertAllowed(resolved: string, options: PathPolicyOptions): void {
    const key = fold(resolved);

    // ── 4. Always-denied check ──────────────────────────────────────────────
    const denied = deniedOf();
    for (const root of denied.roots) {
      if (isWithinOrEqual(p, key, fold(root))) {
        throw new PathNotAllowedError(`Path is in a protected system location: ${resolved}`);
      }
    }
    if (denied.profilesRoot !== undefined) {
      const profilesKey = fold(denied.profilesRoot);
      if (key !== profilesKey && isWithinOrEqual(p, key, profilesKey)) {
        const profileName = p.relative(profilesKey, key).split(p.sep)[0] ?? '';
        const profileKey = p.join(profilesKey, profileName);
        for (const rel of denied.perProfile) {
          if (isWithinOrEqual(p, key, fold(p.join(profileKey, rel)))) {
            throw new PathNotAllowedError(`Path is in a protected system location: ${resolved}`);
          }
        }
      }
    }

    // ── 5. Allowlist check ──────────────────────────────────────────────────
    // undefined  → skip (backward compat)
    // []         → reject all
    // [...roots] → must be inside one of the roots
    //
    // The allowlist roots are also dereferenced — otherwise a user who put
    // `/home/alice/Documents` in their allowlist but whose Documents is a
    // symlink to a mounted external drive would see false rejections.
    const { allowedRoots } = options;
    if (allowedRoots !== undefined) {
      const allowed =
        allowedRoots.length > 0 &&
        allowedRoots.some((root) => isWithinOrEqual(p, key, rootKeyOf(root)));
      if (!allowed) {
        throw new PathNotAllowedError(`Path is not within any allowed root: ${resolved}`);
      }
    }
  }

  /**
   * CORE-16 (write) / review 2026-11-12 #2 (read): resolve the PARENT, never
   * the leaf. `resolveSafePath` follows a symlink planted at the leaf and
   * validates its target — the write (or read) then reaches wherever the link
   * points. Here the leaf is taken literally and refused outright if it is a
   * link, and the result must stay inside the canonical `root`.
   */
  function literalLeaf(
    input: string,
    options: WritePathPolicyOptions,
    kind: 'read' | 'write',
  ): string {
    // Structural checks run on the whole input first, so the parent / leaf
    // split below only ever sees a sane absolute path. The leaf itself is
    // never dereferenced (#28: one realpath less per call) — it is checked
    // for being a link below, and a link is refused whatever it points at.
    const lexical = structural(input, options);
    const leaf = p.basename(lexical);
    const mayTouch = uncMayDereference(lexical, options);
    const roots = [
      ...(options.root === undefined ? [] : [options.root]),
      ...(options.allowedRoots ?? []),
    ];
    const parent = mayTouch ? canonicalOf(p.dirname(lexical), roots) : p.dirname(lexical);
    refuseUncResult(input, lexical, parent);
    const target = p.join(parent, leaf);
    assertAllowed(target, options);
    // 10c: no lstat on a share this process has not connected.
    if (mayTouch && host.isSymbolicLink(target)) {
      throw new PathNotAllowedError(`Refusing to ${kind} through a symbolic link: ${target}`);
    }
    if (options.root !== undefined) {
      if (!isWithinOrEqual(p, fold(target), rootKeyOf(options.root))) {
        throw new PathNotAllowedError(
          kind === 'write'
            ? `Path escapes the destination root: ${target}`
            : `Path leaves the folder it is read from (a link?): ${target}`,
        );
      }
    }
    return target;
  }

  return {
    resolveSafePath(input, options = {}): string {
      const resolved = canonicalise(input, options);
      assertAllowed(resolved, options);
      return resolved;
    },

    resolveSafeWritePath(input, options = {}): string {
      return literalLeaf(input, options, 'write');
    },

    resolveSafeReadPath(input, options = {}): string {
      return literalLeaf(input, options, 'read');
    },

    // WHERE the files are, not how the path is spelt: the dereferenced form,
    // UNC for a mapped drive. Two drive letters can name one share, and
    // compared in the drive form a mirror from N:\docs into M:\data (both on
    // \\nas\share) passed the overlap guard and deleted its own source.
    // A UNC path is compared lexically (case-insensitive): no network I/O
    // for an overlap check, which runs on paths not yet allowlist-checked.
    isPathWithinRoot(child, root): boolean {
      const keyOf = (x: string): string => {
        const lexical = p.resolve(x);
        return fold(
          host.platform === 'win32' && isUncForm(lexical)
            ? uncLexicalKey(lexical)
            : dereference(lexical),
        );
      };
      return isWithinOrEqual(p, keyOf(child), keyOf(root));
    },

    refreshRootWalks(): void {
      prefixWalks.clear();
      primedRoots.clear();
    },
  };
}

/**
 * Review 2026-11-12 #28: a policy for ONE sync run. The executor validates
 * every target several times per file, and each validation used to
 * re-canonicalise every allowed root and the write root — about ten blocking
 * realpaths per call, over SMB for a NAS destination. This policy resolves
 * each root (and each mapped drive's share) once for its lifetime and the
 * checked path's parent fresh on every call. It fails closed: a root or a
 * drive re-pointed mid-run makes the fresh parent fall outside the cached
 * key and the path is refused. Create one per run, never share it across
 * runs (an allowlist change between runs must take effect).
 * Review N2: the link walk of each root's components is remembered too
 * (walked at the first call of the run, again after `refreshRootWalks`);
 * the components below a root are walked fresh on every call.
 */
export function createRunPathPolicy(host: PathPolicyHost = nodePathPolicyHost()): PathPolicy {
  return createPathPolicy(host, { cacheRoots: true });
}

// ── Async policy (review N1) ───────────────────────────────────────────────

/**
 * {@link PathPolicyHost} with every filesystem call answered by a promise —
 * for code on the main / service event loop, where a synchronous realpath on
 * a sleeping NAS (a mapped drive) freezes the app until the server wakes up.
 */
export interface AsyncPathPolicyHost extends Omit<
  PathPolicyHost,
  'realpath' | 'isSymbolicLink' | 'linkTarget'
> {
  /** `fs.promises.realpath` semantics (native): rejects when the path is missing. */
  realpath: (p: string) => Promise<string>;
  /** As {@link PathPolicyHost.linkTarget}; never rejects. Absent: no walk. */
  linkTarget?: (p: string) => Promise<LinkProbe>;
}

/** The real process host, async (libuv thread pool — the event loop stays free). */
export function nodeAsyncPathPolicyHost(): AsyncPathPolicyHost {
  return {
    platform: process.platform,
    env: process.env,
    homedir: () => os.homedir(),
    realpath: (p) => fs.promises.realpath(p),
    uncShareConnected: (p) => uncConnections.isConnected(p),
    linkTarget: async (p): Promise<LinkProbe> => {
      let isLink: boolean;
      try {
        isLink = (await fs.promises.lstat(p)).isSymbolicLink();
      } catch {
        return { kind: 'missing' };
      }
      if (!isLink) return { kind: 'plain' };
      try {
        return { kind: 'link', target: await fs.promises.readlink(p) };
      } catch {
        return { kind: 'link', target: null };
      }
    },
  };
}

/** More lookups than any real path needs (depth × link hops). */
const MAX_ASYNC_LOOKUPS = 4096;

/**
 * Review N1: runs the SYNCHRONOUS policy code `run` against a host whose
 * answers are fetched asynchronously. Each pass runs `run` until it asks for
 * an answer not fetched yet (`PolicyIoPending`); that one is awaited and the
 * pass starts over. The policy therefore makes exactly the calls it makes
 * synchronously, in the same order — the link walk before any realpath (A2)
 * — and the event loop is never blocked by the filesystem. Every answer is
 * fetched once per call, so all passes see the same filesystem.
 */
async function withAsyncHost<T>(
  host: AsyncPathPolicyHost,
  run: (h: PathPolicyHost) => T,
): Promise<T> {
  type Answer = { ok: true; value: string } | { ok: false; error: unknown };
  const reals = new Map<string, Answer>();
  const probes = new Map<string, LinkProbe>();
  const asyncLink = host.linkTarget;
  const probeOf = (p: string): LinkProbe => {
    const hit = probes.get(p);
    if (hit === undefined) throw new PolicyIoPending('linkTarget', p);
    return hit;
  };
  const shim: PathPolicyHost = {
    platform: host.platform,
    env: host.env,
    homedir: host.homedir,
    ...(host.uncShareConnected === undefined ? {} : { uncShareConnected: host.uncShareConnected }),
    realpath: (p) => {
      const hit = reals.get(p);
      if (hit === undefined) throw new PolicyIoPending('realpath', p);
      if (hit.ok) return hit.value;
      throw hit.error;
    },
    isSymbolicLink: (p) => asyncLink !== undefined && probeOf(p).kind === 'link',
    ...(asyncLink === undefined ? {} : { linkTarget: probeOf }),
  };
  for (let i = 0; i < MAX_ASYNC_LOOKUPS; i++) {
    try {
      return run(shim);
    } catch (err) {
      if (!(err instanceof PolicyIoPending)) throw err;
      if (err.op === 'realpath') {
        try {
          reals.set(err.target, { ok: true, value: await host.realpath(err.target) });
        } catch (error) {
          reals.set(err.target, { ok: false, error });
        }
      } else if (asyncLink !== undefined) {
        probes.set(err.target, await asyncLink(err.target));
      }
    }
  }
  throw new PathTraversalError('Path needs too many filesystem lookups');
}

/**
 * Review N1: `resolveSafePath` without blocking the event loop — the same
 * checks, the same answer, every filesystem call made through promises. For
 * the main process / service loop (watch roots, the folders a Sicherung
 * writes to); the executors keep the synchronous run policy.
 */
export function resolveSafePathAsync(
  input: string,
  options: PathPolicyOptions = {},
  host: AsyncPathPolicyHost = nodeAsyncPathPolicyHost(),
): Promise<string> {
  return withAsyncHost(host, (h) => createPathPolicy(h).resolveSafePath(input, options));
}

/** Review N1: {@link linkLeadsOntoShare} without blocking the event loop. */
export function linkLeadsOntoShareAsync(
  input: string,
  host: AsyncPathPolicyHost = nodeAsyncPathPolicyHost(),
): Promise<boolean> {
  return withAsyncHost(host, (h) => linkLeadsOntoShare(input, h));
}

// ── Public API ─────────────────────────────────────────────────────────────

/**
 * Returns true when `child` resolves to `root` itself or to something nested
 * inside it.
 *
 * Shares containment and symlink dereferencing with the allowlist check in
 * `resolveSafePath`, deliberately: this is what the allowed-roots settings UI
 * uses to tell the user which jobs a root removal would break. A second
 * containment implementation that disagreed with the allowlist by one edge
 * case (a trailing separator, a name prefix, letter case) would produce a
 * warning dialog that lies.
 *
 * Unlike `resolveSafePath` this applies NO denylist and NO structural checks —
 * it answers containment only. A caller that needs "may this path be used"
 * wants `resolveSafePath`.
 */
export function isPathWithinRoot(child: string, root: string): boolean {
  return createPathPolicy(nodePathPolicyHost()).isPathWithinRoot(child, root);
}

/**
 * Review P1: true when touching `input` would follow a LOCAL link onto a
 * network share (or through a link the policy refuses: an NT-namespace or an
 * unreadable target) — answered by the policy's own link walk, one lstat /
 * readlink per component, never a realpath through the link. For callers
 * that touch a configured folder before the policy does (an async `stat`
 * follows every link, and on a share that is an SMB session as the process
 * identity). False for a UNC spelling (the caller decides those itself), on
 * a mapped drive (its links are the server's, as in the policy) and on POSIX.
 */
export function linkLeadsOntoShare(
  input: string,
  host: PathPolicyHost = nodePathPolicyHost(),
): boolean {
  if (host.platform !== 'win32' || host.linkTarget === undefined) return false;
  if (input.startsWith('\\\\') || input.startsWith('//')) return false;
  const lexical = path.win32.resolve(input);
  if (isUncForm(lexical)) return false;
  if (/^[A-Za-z]:\\/.test(lexical)) {
    try {
      if (host.realpath(`${lexical.charAt(0).toUpperCase()}:\\`).startsWith('\\\\')) return false;
    } catch (err) {
      if (err instanceof PolicyIoPending) throw err;
      // An unreadable drive root: walk anyway — the walk only lstats.
    }
  }
  return networkHopOf(host, lexical) !== null;
}

/**
 * True for a network share written as a UNC path (`\\server\share`,
 * `//server/share`) — not a device path (`\\?\`, `\\.\`).
 *
 * It names a REASON only (review 2026-11-12 #52: the UI tells the user to
 * connect the share as a drive letter instead of calling it "protected by the
 * system"). Whether a path may be used is decided by `resolveSafePath`, which
 * refuses UNC and device paths alike.
 */
export function isNetworkSharePath(input: string): boolean {
  if (!input.startsWith('\\\\') && !input.startsWith('//')) return false;
  const third = input.charAt(2);
  return third !== '' && third !== '?' && third !== '.';
}

/**
 * Canonicalises `input` and validates it against the path safety policy.
 *
 * Structural checks (always applied):
 * - Rejects empty strings, null bytes
 * - Rejects UNC paths (`\\server\share`) and device paths (`\\?\`, `\\.\`),
 *   in every slash spelling that resolves to one (Windows)
 * - Rejects alternate data streams and trailing-dot/space aliases (Windows)
 * - Rejects OS-critical directories unconditionally
 *
 * Allowlist check (applied only when `options.allowedRoots` is not `undefined`):
 * - If `allowedRoots` is `[]`, every path is rejected.
 * - If `allowedRoots` is a non-empty array, only paths inside one of the roots pass.
 *
 * Returns the resolved (canonicalised) absolute path on success. Note that
 * the leaf is dereferenced: for a path you are about to WRITE, use
 * `resolveSafeWritePath`.
 *
 * @throws {PathTraversalError} for structural violations (UNC, device, null byte, empty)
 * @throws {PathNotAllowedError} for OS-critical or allowlist violations
 */
export function resolveSafePath(input: string, options: PathPolicyOptions = {}): string {
  return createPathPolicy(nodePathPolicyHost()).resolveSafePath(input, options);
}

/**
 * Like `resolveSafePath`, for a path that is about to be written, renamed
 * onto or deleted (CORE-16). Resolves the parent only, refuses a leaf that is
 * a symlink / junction, and — when `options.root` is given — refuses a target
 * whose canonical form leaves the canonical root. Call it immediately before
 * the filesystem operation; validating once at plan time leaves the window
 * open for a link planted in between.
 */
export function resolveSafeWritePath(input: string, options: WritePathPolicyOptions = {}): string {
  return createPathPolicy(nodePathPolicyHost()).resolveSafeWritePath(input, options);
}

/**
 * The read-side twin of {@link resolveSafeWritePath} (review 2026-11-12 #2):
 * for a file the engine is about to READ from a job root. Resolves the parent
 * only, refuses a leaf that is a symlink / junction, and — with
 * `options.root` — refuses a canonical path outside the canonical root. A
 * folder swapped for a link after the scan can then no longer make the
 * (possibly privileged) engine copy a file from outside the job's folders.
 */
export function resolveSafeReadPath(input: string, options: WritePathPolicyOptions = {}): string {
  return createPathPolicy(nodePathPolicyHost()).resolveSafeReadPath(input, options);
}

/**
 * Returns the default set of allowed root directories based on the current
 * user's home directory. Used as the initial value when the user has not
 * yet configured a custom allowlist.
 *
 * Extended in v0.2.2 for FILE-POLICY-H1: the pre-v0.2.2 version only read
 * `USERPROFILE` (Windows-only), so on Linux this function returned `[]`
 * and — because `executeSync` used to interpret an empty default as "skip
 * allowlist" — Linux users had ZERO allowlist enforcement on fresh
 * installs. Now uses `os.homedir()` which returns `$HOME` on POSIX.
 *
 * Only includes directories that actually exist — nothing worse than an
 * allowlist entry that points at a folder the user doesn't have.
 */
export function getDefaultAllowedRoots(home: string = os.homedir()): string[] {
  // Review B4: `service install` passes the desktop app user's home — the
  // app's defaults, not those of whoever runs the elevated CLI.
  if (!home) return [];

  const candidates = [
    path.join(home, 'Documents'),
    path.join(home, 'Pictures'),
    path.join(home, 'Music'),
    path.join(home, 'Videos'),
    path.join(home, 'Desktop'),
    // Linux XDG-style entries — only matter when the folders exist
    path.join(home, 'Downloads'),
  ];

  return candidates.filter((dir) => {
    try {
      if (!fs.statSync(dir).isDirectory()) return false;
      // A default must be grantable: under the service's virtual account the
      // home is C:\Windows\ServiceProfiles\<svc>, inside the OS denylist. A
      // default the policy refuses made PUT /settings/allowed-roots reject
      // every full list the app sent (`root-not-usable`).
      resolveSafePath(dir);
      return true;
    } catch {
      return false;
    }
  });
}

// ── Settings helper ────────────────────────────────────────────────────────

/** Shape validator for the stored `file_path_allowed_roots` JSON blob. */
const AllowedRootsJsonSchema = z.array(z.string().min(1));

/**
 * Safely parse the JSON-serialised allowlist from settings storage.
 *
 * Returns `undefined` ONLY when the stored value is malformed JSON or wrong
 * shape — a signal to the caller to fall back to its own default. All other
 * cases (`null` / `undefined` / empty string / missing entry) behave like
 * "not configured" and return `undefined` the same way.
 *
 * The caller decides what "undefined" means for the security posture. See
 * `resolveAllowedRootsForSync` below — that's the production entry point
 * used by the sync engine, and it defaults to `getDefaultAllowedRoots()`
 * rather than `undefined` (= skip allowlist).
 *
 * Never throws — a bad settings value must not crash sync runs. A warning is
 * emitted via the injected logger so operators can notice and fix the
 * setting. When no logger is provided, falls back to a prefixed console
 * logger (CODE-C2).
 */
export function parseAllowedRootsFromSettings(
  stored: string | null | undefined,
  logger: StructuredLogger = createConsoleLogger('file-path-policy'),
): string[] | undefined {
  if (!stored) return undefined;
  try {
    const parsed: unknown = JSON.parse(stored);
    return AllowedRootsJsonSchema.parse(parsed);
  } catch (err) {
    logger.warn(
      'Invalid file_path_allowed_roots in settings — falling back to undefined (skip allowlist)',
      { error: err instanceof Error ? err.message : String(err) },
    );
    return undefined;
  }
}

/**
 * Production helper used by the sync engine to decide the effective
 * allowlist for a sync run (FILE-POLICY-H1 fix).
 *
 * Before v0.2.2, `SyncEngineService.executeSync` passed
 * `parseAllowedRootsFromSettings(stored)` directly to `resolveSafePath`,
 * which meant that a fresh install (no stored setting) got `undefined`
 * back and the allowlist check was silently skipped. On Linux — where
 * the OS-critical denylist was also empty — this gave the renderer a
 * first-use bypass against `source=/etc`.
 *
 * New semantics:
 *   - stored setting present and valid  → use stored
 *   - stored setting missing             → fall back to `getDefaultAllowedRoots()`
 *   - stored setting malformed           → fall back to `getDefaultAllowedRoots()` (safer than skip)
 *
 * The allowlist returned by this function is ALWAYS an array. Callers
 * should not pass `undefined` to `resolveSafePath` after v0.2.2 — use
 * this helper and get the safe default.
 */
export function resolveAllowedRootsForSync(
  stored: string | null | undefined,
  logger: StructuredLogger = createConsoleLogger('file-path-policy'),
): string[] {
  const parsed = parseAllowedRootsFromSettings(stored, logger);
  if (parsed !== undefined) return parsed;
  // Fall back to the safe default rather than `undefined` (= skip).
  const defaults = getDefaultAllowedRoots();
  if (defaults.length === 0) {
    logger.warn(
      'No stored allowlist and default allowed roots are empty — sync will reject every path until the user configures a root',
      {},
    );
  }
  return defaults;
}
