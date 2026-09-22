// ---------------------------------------------------------------------------
// SyncVault — FilePathPolicy (SEC-C2)
// ---------------------------------------------------------------------------
// Central path validator. Rejects traversal sequences, UNC/device paths,
// null bytes, and OS-critical directories unconditionally. Optionally enforces
// a user-configurable allowlist of root directories.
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
import fs from 'node:fs';
import os from 'node:os';
import { z } from 'zod';
import { SyncVaultError } from './errors.js';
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
}

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * Returns the list of OS-critical paths that are always denied regardless of
 * the configured allowlist. Paths are lowercased for case-insensitive matching
 * on Windows; POSIX entries are case-sensitive by filesystem convention but
 * we still lowercase them so the `isWithin` comparison is string-consistent
 * across the list.
 *
 * Extended in v0.2.2 for FILE-POLICY-H1: the pre-v0.2.2 version only populated
 * Windows paths which left Linux / macOS users with zero OS-level protection.
 * A fresh Linux install could use `source=/etc` without rejection.
 */
function getAlwaysDeniedPaths(): string[] {
  const denied: string[] = [];

  if (process.platform === 'win32') {
    // Windows system and program directories
    denied.push('C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData');
    const appData = process.env['APPDATA'];
    if (appData) {
      denied.push(path.join(appData, '@syncvault'));
    }
    const userProfile = process.env['USERPROFILE'];
    if (userProfile) {
      denied.push(path.join(userProfile, '.ssh'));
      denied.push(path.join(userProfile, '.gnupg'));
      denied.push(path.join(userProfile, 'AppData', 'Roaming', 'Microsoft', 'Crypto'));
    }
  } else {
    // POSIX (Linux, macOS) system directories
    denied.push(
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
    const home = os.homedir();
    if (home) {
      denied.push(path.join(home, '.ssh'));
      denied.push(path.join(home, '.gnupg'));
      // SyncVault own app-data dir (Linux + macOS userData location)
      denied.push(path.join(home, '.config', 'SyncVault'));
      denied.push(path.join(home, '.local', 'share', 'SyncVault'));
      denied.push(path.join(home, 'Library', 'Application Support', 'SyncVault')); // macOS
      denied.push(path.join(home, 'Library', 'Keychains'));
    }
  }

  return denied.map((p) => path.normalize(p).toLowerCase());
}

/**
 * Returns true if `child` is equal to `parent` or nested within it.
 * Uses case-insensitive comparison (paths already lowercased on entry).
 */
function isWithin(child: string, parent: string): boolean {
  // path.relative returns '..' if child is above parent
  const rel = path.relative(parent, child);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Returns true when `child` resolves to `root` itself or to something nested
 * inside it.
 *
 * Shares `isWithin` and `dereferenceSymlinks` with the allowlist check in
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
  const childResolved = dereferenceSymlinks(path.resolve(child)).toLowerCase();
  const rootResolved = dereferenceSymlinks(path.resolve(root)).toLowerCase();
  return childResolved === rootResolved || isWithin(childResolved, rootResolved);
}

// ── Public API ─────────────────────────────────────────────────────────────

/**
 * Canonicalises `input` and validates it against the path safety policy.
 *
 * Structural checks (always applied):
 * - Rejects empty strings, null bytes
 * - Rejects UNC paths (`\\server\share`) and device paths (`\\?\`, `\\.\`)
 * - Rejects OS-critical directories unconditionally
 *
 * Allowlist check (applied only when `options.allowedRoots` is not `undefined`):
 * - If `allowedRoots` is `[]`, every path is rejected.
 * - If `allowedRoots` is a non-empty array, only paths inside one of the roots pass.
 *
 * Returns the resolved (canonicalised) absolute path on success.
 *
 * @throws {PathTraversalError} for structural violations (UNC, device, null byte, empty)
 * @throws {PathNotAllowedError} for OS-critical or allowlist violations
 */
export function resolveSafePath(input: string, options: PathPolicyOptions = {}): string {
  // ── 1. Structural: empty & null bytes ─────────────────────────────────────
  if (!input || typeof input !== 'string') {
    throw new PathTraversalError('Path must be a non-empty string');
  }
  if (input.includes('\0')) {
    throw new PathTraversalError('Path contains a null byte');
  }

  // ── 2. Structural: UNC and device paths ───────────────────────────────────
  // Windows UNC: \\server\share  (also forward-slash variant //server/share)
  // Windows device paths: \\?\ or \\.\
  if (input.startsWith('\\\\') || input.startsWith('//')) {
    throw new PathTraversalError(`UNC/device paths are not allowed: ${input}`);
  }

  // ── 3. Canonicalise — lexical resolve + symlink dereference (SEC-M4) ──────
  // SEC-M4: before v0.2.2 we only did `path.resolve()` (purely lexical). A
  // symlink at `~/Documents/evil → /etc` (Linux) or an NTFS junction pointing
  // at `C:\Windows` passed the lexical resolve AND the allowlist check, then
  // the scanner read the contents of the target. Combined with ENGINE-B1
  // reverse-copy this was also a *write* escape vector.
  //
  // Fix: after lexical resolve, call `fs.realpathSync()` on the longest
  // existing ancestor and re-compose. This catches symlinks at any segment
  // and rejects paths that escape the allowlist after dereferencing. New
  // destinations (paths that do not exist yet) are handled by walking
  // upwards to the first existing ancestor.
  const lexical = path.resolve(input);
  const resolved = dereferenceSymlinks(lexical);
  const resolvedLower = resolved.toLowerCase();

  // ── 4. Always-denied check ────────────────────────────────────────────────
  for (const denied of getAlwaysDeniedPaths()) {
    if (resolvedLower === denied || isWithin(resolvedLower, denied)) {
      throw new PathNotAllowedError(`Path is in a protected system location: ${resolved}`);
    }
  }

  // ── 5. Allowlist check ────────────────────────────────────────────────────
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
      allowedRoots.some((root) => {
        const rootDereffed = dereferenceSymlinks(path.resolve(root));
        const rootLower = rootDereffed.toLowerCase();
        return resolvedLower === rootLower || isWithin(resolvedLower, rootLower);
      });

    if (!allowed) {
      throw new PathNotAllowedError(`Path is not within any allowed root: ${resolved}`);
    }
  }

  return resolved;
}

/**
 * Dereference symlinks along a path by walking upward to the longest existing
 * ancestor, calling `fs.realpathSync()` on it, then re-appending the trailing
 * non-existing segments.
 *
 * Returns the resolved path even if the path does not exist at all (in which
 * case the deepest resolvable ancestor is dereferenced). Never throws for a
 * non-existent input; only re-throws errors from realpathSync on ancestors
 * that exist but are unreadable.
 *
 * This is the core of the SEC-M4 fix. Without it, `resolveSafePath` was
 * purely lexical and could be bypassed with a symlink / junction inside an
 * allowed root.
 */
function dereferenceSymlinks(absolutePath: string): string {
  // Walk up to the longest ancestor we can successfully realpath.
  //
  // We catch ALL errors from `realpathSync.native` (not just ENOENT) and
  // walk up. Two reasons:
  //   1. ENOENT — the segment doesn't exist (e.g. the user passed a
  //      brand-new destination path). Walk up until we find the parent.
  //   2. EACCES / EPERM / EIO — we can't stat this segment. Falling back
  //      to the LEXICAL path (via walk-up) is safe because the outer
  //      allowlist + denylist check runs on the returned string; the
  //      worst case is a symlink under an unreadable segment is missed,
  //      which is the pre-v0.2.2 behaviour — no regression.
  //
  // Never throws. The caller always receives either a realpath-dereffed
  // path or (in the worst case) the lexical input itself.
  // CLEAN-08: bounded walk-up depth (defense against a pathological path with
  // an absurd number of segments). 1024 is far beyond any real filesystem depth.
  const MAX_PATH_TRAVERSAL_DEPTH = 1024;
  let existingAncestor = absolutePath;
  const trailingSegments: string[] = [];
  for (let i = 0; i < MAX_PATH_TRAVERSAL_DEPTH; i++) {
    try {
      const real = fs.realpathSync.native(existingAncestor);
      return trailingSegments.length === 0 ? real : path.join(real, ...trailingSegments.reverse());
    } catch {
      // Any error — pop the last segment and try the parent. See the
      // comment block above for why we treat EACCES like ENOENT here.
      const parent = path.dirname(existingAncestor);
      if (parent === existingAncestor) {
        // Reached the filesystem root and we still couldn't realpath
        // (on Linux `dirname('/')` is `'/'`, on Windows `dirname('C:\\')`
        // is `'C:\\'`). Return the lexical path as-is — there's nothing
        // left to dereference.
        return absolutePath;
      }
      trailingSegments.push(path.basename(existingAncestor));
      existingAncestor = parent;
    }
  }
  // Safety fallback if we somehow walked 1024 segments without finding an
  // accessible ancestor (should not happen in reality).
  return absolutePath;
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
export function getDefaultAllowedRoots(): string[] {
  const home = os.homedir();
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
      return fs.statSync(dir).isDirectory();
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
