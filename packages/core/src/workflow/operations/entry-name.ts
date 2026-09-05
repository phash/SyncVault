// ---------------------------------------------------------------------------
// SyncVault — archive entry names
// ---------------------------------------------------------------------------
// Turns "where this file sits under its source root" into "what it is called
// inside the artifact". One module, because three writers need the identical
// answer: the ZIP/TAR entry name, the 7-Zip staging tree, and the unpacked
// run folder. When they disagreed, the same file landed in two different
// places depending on the format the user picked.
//
// TWO THINGS THIS FIXES, both of which were real:
//
//  1. ZIP-SLIP IN THE ARCHIVES WE PRODUCE. `path.sep` is `/` on Linux and
//     macOS, and a backslash is a perfectly LEGAL character in a POSIX
//     filename. A file called `..\..\..\Startup\evil.exe` is therefore ONE
//     path component: the old escape guard split on `path.sep`, saw a single
//     segment that is not `..`, and passed it through verbatim into the ZIP
//     local/central headers and the TAR name field. Any Windows extractor
//     treats `\` as a separator and writes two levels ABOVE the extraction
//     directory. SyncVault ships an AppImage and a `.deb`, so the producing
//     host is reachable, and archives get handed around. An attacker needs
//     nothing more than the ability to create a file inside a folder the user
//     backs up.
//
//  2. SILENT COLLISIONS. Every file in the `_unzugeordnet` bucket maps to its
//     bare basename, and nothing de-duplicated the result. Two `report.pdf`
//     from different folders produced two entries with the same name; the ZIP
//     and TAR writers wrote both and the extractor kept one. Silent data loss
//     inside an artifact the ledger calls complete — exactly what the module
//     header of `backup.ts` forbids.
//
// SANITISE, DO NOT DROP. A pathological name is not a reason to leave a file
// out of a backup: the bytes are what the user asked us to keep, and the
// sanitised name is the only name that could exist on a Windows restore
// target anyway (`\` and C0 controls are illegal in an NTFS filename). Every
// rewrite is reported so the run log says which file was renamed and why.
// ---------------------------------------------------------------------------

import path from 'node:path';

/**
 * Characters that may never appear INSIDE one entry component.
 *
 * Both separators (a `\` in a POSIX filename is the zip-slip vector above; a
 * `/` cannot occur in a POSIX component but can survive a Windows-shaped
 * relative path) plus the C0 controls and DEL. The controls are here for the
 * same reason: `\n` in a filename breaks the 7-Zip list file (newline
 * delimited) and injects lines into `app-*.log`, and none of them is a legal
 * NTFS filename character, so nothing is lost by folding them.
 *
 * Deliberately NOT included: `* ? " < > |`. They are illegal on Windows but
 * ordinary on POSIX and carry no traversal meaning, so rewriting them would
 * rename legitimate files on a Linux-to-Linux backup for no safety gain.
 */
// eslint-disable-next-line no-control-regex
const UNSAFE_IN_COMPONENT = /[\\/\u0000-\u001f\u007f]/g;

/** `C:` / `c:` at the very start of a component — a drive-letter prefix. */
const DRIVE_PREFIX = /^([A-Za-z]):/;

/**
 * Trailing dots and spaces — the characters Win32 silently trims off the end
 * of every path component.
 *
 * S1, and it is the SAME finding as the zip-slip above wearing a different
 * spelling. Folding a component that *equals* `..` is not enough, because
 * `CreateFileW` normalises `.. ` and `...` to `..` before the filesystem ever
 * sees them. A POSIX source may hold a real directory called `.. ` (verified:
 * `mkdir '.. '` works, and zip, tar.gz and 7z all carried the name through),
 * so `Fotos/.. /.. /evil2.exe` reduces on a Windows extractor to
 * `Fotos\..\..\evil2.exe` — one level ABOVE the extraction directory, exactly
 * the harm this module exists to prevent.
 *
 * The same trim is why `report.pdf.` and `report.pdf` are ONE file on a
 * Windows restore target while being two distinct strings here: the L7
 * de-duplicator compares strings, so without this the second one would
 * silently overwrite the first on extraction. Stripping before the comparison
 * makes both map to `report.pdf`, which the de-duplicator then suffixes.
 *
 * Stripping renames a legitimate POSIX file called `notiz ` — deliberately,
 * and announced through `onEntryRenamed` like every other rewrite: the name
 * this module promises is a name that can exist on the restore target, and
 * `notiz ` cannot.
 */
const TRAILING_DOTS_AND_SPACES = /[. ]+$/;

/** Why an entry name is not simply its on-disk relative path. */
export type EntryRewriteReason = 'unsafe-characters' | 'duplicate';

export interface PlannedEntry {
  /** Absolute path of the file on disk. */
  file: string;
  /** Path relative to the group root, exactly as it exists on disk. */
  relative: string;
  /** Forward-slash path inside the group folder. Safe, and unique in the group. */
  entryName: string;
  /** Set when `entryName` is not the plain forward-slash form of `relative`. */
  reason: EntryRewriteReason | null;
}

/**
 * Make one path component safe to use as a single name inside an archive.
 *
 * Never returns an empty string, and never returns something an extractor
 * could read as a directory separator or as a traversal step — including
 * after Win32 has trimmed the trailing dots and spaces off it (S1).
 */
export function sanitiseComponent(component: string): string {
  let safe = component.replace(UNSAFE_IN_COMPONENT, '_');
  // A drive-letter prefix is the other way to leave the extraction directory:
  // `C:evil.exe` is a drive-relative path to some extractors. Only the
  // leading `<letter>:` form is touched — a `:` anywhere else in a POSIX
  // filename is ordinary and stays put.
  safe = safe.replace(DRIVE_PREFIX, '$1_');
  // S1. Trailing dots and spaces go FIRST, before the traversal comparison
  // below: Win32 trims them, so `.. `, `...` and `. ` are all `..` or `.` by
  // the time a Windows extractor writes them, and comparing the untrimmed
  // string would wave every one of those spellings through.
  const trimmed = safe.replace(TRAILING_DOTS_AND_SPACES, '');
  // Nothing left means the component was ONLY dots and/or spaces — `.`, `..`,
  // `...`, `.. `, `   `. All of those are traversal steps or unnameable on
  // Windows, so each character becomes an underscore. Doing it per character
  // rather than returning one fixed string keeps `.` → `_` and `..` → `__`
  // (the shapes the pre-S1 code produced, and the ones the run log and the
  // existing archives already show) and keeps distinct spellings distinct,
  // so the de-duplicator is not handed avoidable collisions.
  if (trimmed === '') return safe === '' ? '_' : '_'.repeat(safe.length);
  return trimmed;
}

/**
 * Convert an on-disk relative path into a safe forward-slash entry name.
 *
 * Splits on BOTH separators before sanitising, so a Windows-shaped relative
 * path keeps its directory structure while a POSIX filename that merely
 * CONTAINS a backslash is folded into one component. That asymmetry is the
 * whole point: on Windows `a\b` is two levels, on POSIX it is one file.
 */
export function sanitiseEntryPath(relative: string): string {
  const parts =
    path.sep === '\\' ? relative.split(/[\\/]/) : relative.split('/').filter((p) => p !== '');
  const safe = parts.filter((p) => p !== '').map(sanitiseComponent);
  if (safe.length === 0) return '_';
  return safe.join('/');
}

/** `dir/name_2.ext` from `dir/name.ext` — the artifact naming convention. */
function withSuffix(entryName: string, n: number): string {
  const slash = entryName.lastIndexOf('/');
  const dir = slash === -1 ? '' : entryName.slice(0, slash + 1);
  const base = slash === -1 ? entryName : entryName.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  // A leading dot is an extension-less dotfile (`.gitignore`), not a suffix.
  const stem = dot <= 0 ? base : base.slice(0, dot);
  const ext = dot <= 0 ? '' : base.slice(dot);
  return `${dir}${stem}_${n}${ext}`;
}

/**
 * Entry names for every file in one group: safe, and unique within the group.
 *
 * @param files      Absolute paths, in the order they should appear.
 * @param relativeOf Where each file sits under the group root, on disk.
 */
export function planEntryNames(
  files: readonly string[],
  relativeOf: (file: string) => string,
): PlannedEntry[] {
  const taken = new Set<string>();
  const planned: PlannedEntry[] = [];

  for (const file of files) {
    const relative = relativeOf(file);
    const plain = relative.split(path.sep).join('/');
    const safe = sanitiseEntryPath(relative);
    let reason: EntryRewriteReason | null = safe === plain ? null : 'unsafe-characters';

    let entryName = safe;
    // Case-insensitive uniqueness: the artifact may be extracted on Windows,
    // where `Report.pdf` and `report.pdf` are the same file. Colliding there
    // would lose one of them just as surely as colliding here.
    let key = entryName.toLowerCase();
    if (taken.has(key)) {
      for (let n = 2; ; n++) {
        const candidate = withSuffix(safe, n);
        if (!taken.has(candidate.toLowerCase())) {
          entryName = candidate;
          key = candidate.toLowerCase();
          break;
        }
      }
      reason = 'duplicate';
    }
    taken.add(key);
    planned.push({ file, relative, entryName, reason });
  }

  return planned;
}
