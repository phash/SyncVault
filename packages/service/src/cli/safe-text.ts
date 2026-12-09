// ---------------------------------------------------------------------------
// SyncVault — console-safe text for the CLI (security review S3)
// ---------------------------------------------------------------------------
// Paths and names from a database or the API are printed to an
// administrator's console. C0/C1 controls (ESC sequences, CR), DEL and the
// bidi overrides/isolates can erase, overwrite or reorder what the console
// shows — e.g. hide a line of the list an administrator confirms with "y".
// Every such string is printed through `shown`; a list that is CONFIRMED
// refuses entries for which `hasUnsafeChars` is true instead of listing them.
// ---------------------------------------------------------------------------

/** C0 (incl. TAB/LF/CR), DEL, C1, bidi embeddings/overrides and isolates. */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const UNSAFE = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;

/** True when `text` holds a character a console could act on instead of show. */
export function hasUnsafeChars(text: string): boolean {
  UNSAFE.lastIndex = 0;
  const found = UNSAFE.test(text);
  UNSAFE.lastIndex = 0;
  return found;
}

/**
 * `text` quoted, every unsafe character written as `\uXXXX` and `"` as `\"`
 * — what the console shows is exactly what the string holds. Backslashes stay
 * as they are, so a Windows path stays readable. For display only.
 */
export function shown(text: string): string {
  const escaped = text
    .replace(/"/g, '\\"')
    .replace(UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return `"${escaped}"`;
}
