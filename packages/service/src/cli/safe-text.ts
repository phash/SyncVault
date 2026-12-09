// ---------------------------------------------------------------------------
// SyncVault — console-safe text for the CLI (security review S3)
// ---------------------------------------------------------------------------
// Paths and names from a database or the API are printed to an
// administrator's console. Controls (C0/C1: ESC sequences, CR; DEL), format
// characters (bidi overrides, isolates and marks, zero-width characters, BOM,
// tags) and the line / paragraph separators can erase, overwrite, hide or
// reorder what the console shows — e.g. hide a line of the list an
// administrator confirms with "y".
// Every such string is printed through `shown`; a list that is CONFIRMED
// refuses entries for which `hasUnsafeChars` is true instead of listing them.
// ---------------------------------------------------------------------------

/** Cc (C0 incl. TAB/LF/CR, DEL, C1), Cf (bidi, zero-width, BOM, tags), Zl, Zp. */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** True when `text` holds a character a console could act on instead of show. */
export function hasUnsafeChars(text: string): boolean {
  UNSAFE.lastIndex = 0;
  const found = UNSAFE.test(text);
  UNSAFE.lastIndex = 0;
  return found;
}

/**
 * `text` quoted, every unsafe character written as `\uXXXX` (`\u{XXXXX}`
 * beyond the BMP) and `"` as `\"`
 * — what the console shows is exactly what the string holds. Backslashes stay
 * as they are, so a Windows path stays readable. For display only.
 */
export function shown(text: string): string {
  const escaped = text.replace(/"/g, '\\"').replace(UNSAFE, (c) => {
    const code = c.codePointAt(0) ?? 0;
    return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, '0')}`;
  });
  return `"${escaped}"`;
}
