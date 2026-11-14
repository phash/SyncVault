// ---------------------------------------------------------------------------
// SyncVault — an archive name is a plain file name (security review 2026-11-13 #5)
// ---------------------------------------------------------------------------
// The pack step builds `path.join(destDir, name + ext)`. A name such as
// `../../Users/x/evil` wrote the archive outside the validated destination.
// One rule for the step schema and the writer's runtime guard.
// ---------------------------------------------------------------------------

/** Separators, drive colon, control characters (C0 + DEL). */
// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[\\/:\u0000-\u001f\u007f]/;

/**
 * Whether `name` (without extension) can only ever name a file directly in
 * the destination folder: not empty after trimming, no `/`, `\` or `:`, no
 * control characters, and not `.` / `..`.
 */
export function isSafeArchiveName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed !== '' && trimmed !== '.' && trimmed !== '..' && !FORBIDDEN.test(name);
}
