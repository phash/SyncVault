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
 * the configured allowlist. Paths are lowercased for case-insensitive matching.
 */
function getAlwaysDeniedPaths(): string[] {
  const denied: string[] = [
    'C:\\Windows',
    'C:\\Program Files',
    'C:\\Program Files (x86)',
    'C:\\ProgramData',
  ];

  const appData = process.env['APPDATA'];
  if (appData) {
    denied.push(path.join(appData, '@syncvault'));
  }

  const userProfile = process.env['USERPROFILE'];
  if (userProfile) {
    denied.push(path.join(userProfile, '.ssh'));
    denied.push(path.join(userProfile, 'AppData', 'Roaming', 'Microsoft', 'Crypto'));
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

  // ── 3. Canonicalise ───────────────────────────────────────────────────────
  const resolved = path.resolve(input);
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
  const { allowedRoots } = options;
  if (allowedRoots !== undefined) {
    const allowed =
      allowedRoots.length > 0 &&
      allowedRoots.some((root) => {
        const rootResolved = path.resolve(root);
        const rootLower = rootResolved.toLowerCase();
        return resolvedLower === rootLower || isWithin(resolvedLower, rootLower);
      });

    if (!allowed) {
      throw new PathNotAllowedError(`Path is not within any allowed root: ${resolved}`);
    }
  }

  return resolved;
}

/**
 * Returns the default set of allowed root directories based on the current
 * user's home directory. Used as the initial value when the user has not
 * yet configured a custom allowlist.
 */
export function getDefaultAllowedRoots(): string[] {
  const roots: string[] = [];
  const home = process.env['USERPROFILE'];
  if (home) {
    roots.push(
      path.join(home, 'Documents'),
      path.join(home, 'Pictures'),
      path.join(home, 'Music'),
      path.join(home, 'Videos'),
      path.join(home, 'Desktop'),
    );
  }
  return roots;
}

// ── Settings helper ────────────────────────────────────────────────────────

/** Shape validator for the stored `file_path_allowed_roots` JSON blob. */
const AllowedRootsJsonSchema = z.array(z.string().min(1));

/**
 * Safely parse the JSON-serialised allowlist from settings storage.
 *
 * Returns `undefined` (= skip allowlist, backward compat) in all failure cases:
 * - `null` / `undefined` / empty string input
 * - Malformed JSON (SyntaxError)
 * - Valid JSON but wrong shape (not an array, array containing non-strings,
 *   legacy formats, etc.)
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
