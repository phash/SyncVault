// ---------------------------------------------------------------------------
// SyncVault — Workflow Pack Operation
// ---------------------------------------------------------------------------
// Creates compressed archives. Supports zip, tar.gz, tar.bz2 (Brotli).
// 7z is NOT produced here — it needs the external 7-Zip binary and lives in
// `sevenzip.ts` / `createBackup`. A 7z request is rejected, never substituted.
//
// FUNC-M-07: the `tar.bz2` format selector actually runs the Brotli codec,
// so the written file is named `.tar.br` (a bzip2 decompressor would choke on
// a `.tar.bz2` that is really Brotli). TAR sizes of 8 GiB and more are
// written in GNU base-256 form (#107). The ZIP writer has no Zip64 (32-bit
// sizes/offsets, 65 535 entries); rather than silently emit a corrupt archive
// a loud error is thrown at those limits.
//
// Both writers STREAM (CORE-14): every input is opened, read in bounded chunks
// and written straight to the archive, so memory stays flat whatever the
// payload. Opening each input before its header is written is also the
// locked-file pre-check (CORE-6): a file another process holds open without
// read sharing fails the open, is reported through `onSkip`, and costs the
// archive exactly that one entry.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { PassThrough } from 'node:stream';
import type { FileHandle } from 'node:fs/promises';
import { SyncVaultError, WorkflowAbortedError } from '../../models/errors.js';
import { isSafeArchiveName } from '../../models/archive-name.js';
import { EXECUTOR_TEMP_INFIX } from '../../sync-engine/temp-files.js';

export type PackFormat = 'zip' | '7z' | 'tar.gz' | 'tar.bz2';

/**
 * FUNC-M-07b: the classic ustar header stores the size as an 11-digit octal
 * string + NUL. The largest value that form holds is 0o77777777777 =
 * 8 GiB − 1; written as octal, a larger size would overflow into the mtime
 * field and corrupt the header.
 *
 * Review 2026-11-12 #107: a larger size is written in GNU base-256 form
 * instead (see `writeTarSize`), so a tar.gz Sicherung of a folder holding a
 * 10 GB Outlook file or VM disk no longer fails every night.
 */
const TAR_OCTAL_SIZE_MAX = 8 * 1024 * 1024 * 1024 - 1; // 0o77777777777

/**
 * The size this writer still accepts for one TAR entry: every byte count up
 * to it is an exact JavaScript number. A sanity bound, far beyond any disk.
 */
const TAR_MAX_FILE_SIZE = Number.MAX_SAFE_INTEGER;

/**
 * FUNC-M-07c: the classic ZIP local/central headers store sizes and offsets
 * as unsigned 32-bit integers (no Zip64). Anything at or beyond 4 GiB cannot
 * be represented — neither a single 4 GiB entry nor a total archive offset
 * reaching 4 GiB.
 */
const ZIP_UINT32_MAX = 0xffffffff; // 4 GiB − 1

/**
 * The classic ZIP end-of-central-directory record counts entries in 16 bits.
 * CORE-26: entry 65 536 used to reach `writeUInt16LE` and die with a bare
 * `RangeError` AFTER the whole archive had been read — no code, no remedy.
 */
const ZIP_MAX_ENTRIES = 0xffff;

/** Bytes read per chunk. Bounded memory is the point, not the exact number. */
const READ_CHUNK_BYTES = 256 * 1024;

/**
 * Thrown when a file or archive exceeds the numeric limits of the chosen
 * archive format. A backup tool must never emit a silently-corrupt archive.
 */
export class PackTooLargeError extends SyncVaultError {
  constructor(message: string, context?: Record<string, unknown>) {
    super(message, 'PACK_TOO_LARGE', context);
    this.name = 'PackTooLargeError';
  }
}

/**
 * The reason handed to `PackOptions.onSkip` when an entry exists but is not a
 * regular file — there is no `errno` for that case, and the hook must never
 * be called with a bare `undefined` reason.
 */
export class PackEntrySkippedError extends SyncVaultError {
  constructor(absolutePath: string, reason: string) {
    super(`Skipped "${absolutePath}": ${reason}`, 'PACK_ENTRY_SKIPPED', { absolutePath, reason });
    this.name = 'PackEntrySkippedError';
  }
}

/**
 * Thrown when a ZIP would need more entries than the classic format can count.
 */
export class PackTooManyEntriesError extends SyncVaultError {
  constructor(entryCount: number) {
    super(
      `Cannot build ZIP archive: ${entryCount} files exceed the limit of ${ZIP_MAX_ENTRIES} ` +
        `entries of the classic ZIP format. Choose the 7z format for this backup — it has ` +
        `no such limit — or back up less at a time.`,
      'PACK_TOO_MANY_ENTRIES',
      { entryCount, limit: ZIP_MAX_ENTRIES },
    );
    this.name = 'PackTooManyEntriesError';
  }
}

/**
 * CORE-5: a TAR entry whose file SHRANK between the moment its header
 * committed to a size and the moment its body was read.
 *
 * The header is already in the compressed stream and cannot be taken back, so
 * the body is zero-padded to the promised size — that keeps every later entry
 * aligned and the rest of the archive readable — and this error marks the
 * entry as incomplete. It is reported, never swallowed: through `onSkip` when
 * the caller listens (the archive then holds a known-bad copy of that file and
 * the run is partial), and as a thrown error when nobody does.
 */
export class PackEntryIncompleteError extends SyncVaultError {
  /** Review 2026-11-12 #67: the read error that cut the body short, if any. */
  readonly readError: unknown;

  constructor(absolutePath: string, expected: number, actual: number, readError?: unknown) {
    const why =
      readError === undefined
        ? 'shrank while it was being archived'
        : `could not be read to the end (${readError instanceof Error ? readError.message : 'read error'})`;
    super(
      `"${absolutePath}" ${why} (${actual} of ${expected} bytes ` +
        `read). The copy inside the archive is incomplete — back it up again.`,
      'PACK_ENTRY_INCOMPLETE',
      {
        absolutePath,
        expected,
        actual,
        ...(readError === undefined ? {} : { readErrorCode: errorCodeOf(readError) }),
      },
    );
    this.name = 'PackEntryIncompleteError';
    this.readError = readError;
  }
}

function errorCodeOf(err: unknown): string | undefined {
  return err instanceof Error && 'code' in err && typeof err.code === 'string'
    ? err.code
    : undefined;
}

/**
 * `<destDir>/<outputName><ext>` — only when that is a file DIRECTLY in
 * `destDir` (security review 2026-11-13 #5). The schema refuses such names;
 * this guard covers workflows stored before it did. Throws
 * `PACK_NAME_INVALID` before anything is written.
 */
function archivePathIn(destDir: string, outputName: string, ext: string): string {
  const fileName = `${outputName}${ext}`;
  const archivePath = path.join(destDir, fileName);
  if (
    !isSafeArchiveName(outputName) ||
    path.basename(archivePath) !== fileName ||
    path.dirname(archivePath) !== path.join(destDir)
  ) {
    throw new SyncVaultError(
      `Invalid archive name ${JSON.stringify(outputName)}: it must be a plain file name, without a folder or drive`,
      'PACK_NAME_INVALID',
      { outputName },
    );
  }
  return archivePath;
}

export interface PackOptions {
  format: PackFormat;
  /** Output filename without extension. */
  outputName: string;
  /** Directory where the archive is written. */
  destDir: string;
  /**
   * Called for every entry the writer drops — one it cannot `stat` or open
   * (a file locked by another process, CORE-6), one that is not a regular
   * file, a ZIP entry whose read failed part-way — and for a TAR entry that
   * shrank mid-read (`PackEntryIncompleteError`, the entry is then present
   * but incomplete).
   *
   * Dropping such an entry is deliberate: a whole archive must not be lost to
   * a single bad path. Dropping it SILENTLY is the problem this hook closes.
   * Without it a zip/tar backup can finish, be recorded, and be one file
   * short with nobody told — while the 7-Zip path fails loudly on the same
   * input. Same input, same reporting, whichever format the user picked.
   *
   * Optional on purpose: callers that pass nothing (the legacy `pack`
   * workflow step) keep their exact previous behaviour.
   */
  onSkip?: (absolutePath: string, err: unknown) => void;
  /**
   * CORE-9: checked before every entry. A cancelled run used to keep packing
   * until the last file; now it stops at the next entry boundary, and the
   * half-written archive is removed like any other failure.
   */
  signal?: AbortSignal;
  /**
   * Reporting only (review 2026-11-12 #63): the writer STARTS entry `index` of
   * `total` (positions in the list handed to `packEntries`). Called before
   * the entry's bytes are read, also for an entry the writer then skips, so a
   * progress bar follows the real packing instead of jumping to the end.
   * A ZIP entry dropped already by the stat pass is not announced.
   */
  onEntry?: (absolutePath: string, index: number, total: number) => void;
  /**
   * Review 2026-11-12 #35: sizes the caller already measured, by absolute
   * path, for inputs it already proved to be regular files (a Sicherung's
   * pre-flight). The ZIP writer's limit pass uses them instead of stat-ing
   * each input again — on a network share one round trip per file. A path
   * missing from the map is stat-ed as before. Only a projection: the bytes
   * really read stay the authority for every header and the 4 GiB check.
   */
  knownSizes?: ReadonlyMap<string, number>;
}

/** A file plus the name it should carry inside the archive. */
export interface PackEntry {
  absolutePath: string;
  /** Forward-slash path inside the archive, e.g. `a/sub/file.txt`. */
  entryName: string;
}

/**
 * Pack an explicit list of (file, entry-name) pairs.
 *
 * `packFiles` is the convenience wrapper that derives entry names from one
 * `sourceRoot`. A Sicherung has several roots and needs the group level in
 * the entry names, so it calls this directly.
 */
export async function packEntries(entries: PackEntry[], options: PackOptions): Promise<string> {
  // A '7z' request reaching this module is a caller bug: 7z needs the external
  // binary driven by `sevenzip.ts`. Silently writing a ZIP under a .7z name was
  // the pre-v0.9 behaviour and is exactly the "silent misbehaviour" the
  // stability rules forbid — reject before creating anything on disk.
  if (options.format === '7z') {
    throw new SyncVaultError(
      'packEntries cannot produce 7z archives — use createBackup() instead',
      'PACK_FORMAT_UNSUPPORTED',
      { format: options.format },
    );
  }

  // Refused before the destination is even created (#5).
  archivePathIn(options.destDir, options.outputName, '');
  await fsp.mkdir(options.destDir, { recursive: true });

  if (options.format === 'zip') {
    return createZipFromEntries(entries, options);
  }

  // tar.gz or tar.bz2 (the latter actually runs Brotli — see FUNC-M-07).
  const compress = options.format === 'tar.gz' ? zlib.createGzip() : zlib.createBrotliCompress();
  return createTarFromEntries(entries, options, compress);
}

/**
 * Pack all `sourcePaths` into a single archive file.
 * Returns the path of the created archive.
 *
 * Entry names come from `sourceRoot` (or the basename when it is omitted);
 * `packEntries` is the entry point for callers that need to choose them.
 */
export async function packFiles(
  sourcePaths: string[],
  options: PackOptions,
  sourceRoot?: string,
): Promise<string> {
  // Same rejection as `packEntries`, but naming the function the caller
  // actually called — a `packEntries` message would send them hunting for a
  // call site that does not exist.
  if (options.format === '7z') {
    throw new SyncVaultError(
      'packFiles cannot produce 7z archives — use createBackup() instead',
      'PACK_FORMAT_UNSUPPORTED',
      { format: options.format },
    );
  }

  const entries: PackEntry[] = sourcePaths.map((absolutePath) => ({
    absolutePath,
    entryName: (sourceRoot
      ? path.relative(sourceRoot, absolutePath)
      : path.basename(absolutePath)
    ).replace(/\\/g, '/'),
  }));
  return packEntries(entries, options);
}

// ── Minimal TAR writer ─────────────────────────────────────────────────────

async function createTarFromEntries(
  entries: PackEntry[],
  options: PackOptions,
  compress: zlib.Gzip | zlib.BrotliCompress,
): Promise<string> {
  // FUNC-M-07a: name the Brotli output `.tar.br`, not `.tar.bz2`. The bytes are
  // Brotli; labelling them bzip2 produces an archive no bzip2 tool can open.
  const ext = options.format === 'tar.gz' ? '.tar.gz' : '.tar.br';
  const archivePath = archivePathIn(options.destDir, options.outputName, ext);
  // Review 2026-11-12 #12: written beside the archive and renamed onto it
  // only when complete — see `archiveTempPath`.
  const tmpPath = archiveTempPath(archivePath);
  const outStream = fs.createWriteStream(tmpPath, { flags: 'wx' });
  const pass = new PassThrough();
  const pipelinePromise = pipeline(pass, compress, outStream);

  try {
    await writeTarEntries(entries, pass, options.onSkip, options.signal, options.onEntry);
    pass.end();
    await pipelinePromise;
    await publishArchive(tmpPath, archivePath);
  } catch (err) {
    // Tear the pipeline down (otherwise `pipelinePromise` is left dangling as
    // an unhandled rejection and the write stream keeps the file open), then
    // delete the half-written temp file. Nothing partial may survive a throw,
    // and an archive a previous run left under the real name is untouched:
    // a rejection means "no NEW archive exists".
    pass.destroy();
    await pipelinePromise.catch(() => undefined);
    await fsp.rm(tmpPath, { force: true });
    throw err;
  }

  return archivePath;
}

/**
 * The temp file an archive is built in: same folder (so the final rename stays
 * on one volume), a name no run shares.
 *
 * Review 2026-11-12 #12: the legacy `pack` step writes the same
 * `<dest>/<outputName>.<ext>` every run. Opening that path with `'w'`
 * truncated the previous archive at the start of the write, and the cleanup
 * of a cancelled or failed run then deleted it — the user was left with no
 * archive at all, and a crash mid-write left a truncated one under the real
 * name.
 */
function archiveTempPath(archivePath: string): string {
  // The executor temp shape (`.svtmp-<uuid>`): a crash leaves this file in
  // the user's destination, where the scanner must not list it and the
  // startup sweep collects it — as for every other engine temp file.
  return `${archivePath}${EXECUTOR_TEMP_INFIX}${randomUUID()}`;
}

/**
 * Make a finished temp archive durable, then move it onto the real name.
 * Temp files are `datasync`ed before the rename (mirror-safety rule), so a
 * power loss after the rename cannot leave an archive whose bytes never
 * reached the disk.
 */
async function publishArchive(tmpPath: string, archivePath: string): Promise<void> {
  const handle = await fsp.open(tmpPath, 'r+');
  try {
    await handle.datasync();
  } finally {
    await handle.close();
  }
  await fsp.rename(tmpPath, archivePath);
}

/** Shared, never-written-to zero block for padding a short entry body. */
const ZERO_PAD_CHUNK = Buffer.alloc(64 * 1024);

async function writeTarEntries(
  entries: PackEntry[],
  output: PassThrough,
  onSkip?: PackOptions['onSkip'],
  signal?: AbortSignal,
  onEntry?: PackOptions['onEntry'],
): Promise<void> {
  let done = 0;
  for (const { absolutePath: filePath, entryName } of entries) {
    if (signal?.aborted) throw new WorkflowAbortedError(done, entries.length);
    onEntry?.(filePath, done, entries.length);
    done++;
    // CORE-6: OPEN first, measure the open handle second. Opening is the only
    // honest "can I read this" test — `stat` succeeds on a file Outlook holds
    // locked, and the old writer then failed the whole archive on the read.
    // Measuring the handle (not the path) also means the size and the bytes
    // come from the very same file even if the path is replaced meanwhile.
    let handle: FileHandle;
    try {
      handle = await fsp.open(filePath, 'r');
    } catch (err) {
      // Skip unreadable / missing / locked files — but never in silence when
      // the caller asked to hear about it (see `PackOptions.onSkip`).
      onSkip?.(filePath, err);
      continue;
    }
    try {
      let stat;
      try {
        stat = await handle.stat();
      } catch (err) {
        onSkip?.(filePath, err);
        continue;
      }
      if (!stat.isFile()) {
        onSkip?.(filePath, new PackEntrySkippedError(filePath, 'not a regular file'));
        continue;
      }

      // FUNC-M-07b / #107: 8 GiB and more go into the header as base-256.
      // Only a size no number can count exactly is refused — loudly, never
      // written as a header that lies about its body.
      if (stat.size > TAR_MAX_FILE_SIZE) {
        throw new PackTooLargeError(
          `Cannot pack "${filePath}" into a TAR archive: size ${stat.size} bytes ` +
            `is too large to record exactly.`,
          { filePath, size: stat.size, limit: TAR_MAX_FILE_SIZE },
        );
      }

      // TAR header (512 bytes), preceded by a GNU long-name entry when the
      // name does not fit the 100-byte `name` field (L10).
      for (const block of buildTarHeaderBlocks(entryName, stat.size, stat.mtime)) {
        output.write(block);
      }

      // CORE-5: the header has just committed to `stat.size`, so EXACTLY that
      // many bytes go into the body — never more. A log file that grows while
      // it is read used to stream its extra bytes past the declared size and
      // misalign every later header: the rest of the archive unreadable,
      // reported as a success. Bounding the read with `end` archives the file
      // as it was measured, a consistent snapshot.
      //
      // PERF-08: the body is streamed chunk by chunk, so a large file is
      // never buffered whole, and the read honours the compressor's
      // backpressure (`drain`). `output` stays open for the next entry.
      //
      // Review 2026-11-12 #67: a READ error (a byte-range lock, an SMB read
      // failing part-way) is a fault of THIS entry, not of the archive. With
      // a listener it is treated like a file that shrank: zero-padded below
      // and reported as incomplete, with the read error as its cause — the
      // ZIP writer already skipped just that file, while tar.gz failed the
      // whole Sicherung every night. Without a listener it is thrown as
      // before. An error on the archive side (`output`, the compressor), a
      // cancel and PackTooLargeError stay fatal.
      let written = 0;
      let readError: unknown;
      if (stat.size > 0) {
        const body = fs.createReadStream(filePath, {
          fd: handle.fd,
          start: 0,
          end: stat.size - 1,
          autoClose: false,
        });
        let archiveSideError: unknown;
        try {
          for await (const chunk of body as AsyncIterable<Buffer>) {
            if (signal?.aborted) throw new WorkflowAbortedError(done - 1, entries.length);
            written += chunk.length;
            if (!output.write(chunk)) {
              try {
                await drained(output, signal);
              } catch (err) {
                archiveSideError = err;
                throw err;
              }
            }
          }
        } catch (err) {
          body.destroy();
          if (archiveSideError !== undefined || err instanceof WorkflowAbortedError) throw err;
          if (!onSkip) throw err;
          readError = err;
        }
        if (signal?.aborted) throw new WorkflowAbortedError(done - 1, entries.length);
      }

      // CORE-5, the other direction: the file SHRANK (or, #67, its read
      // failed). Zero-pad to the size the header promised so every later
      // entry stays aligned, then report the entry as incomplete. Padding
      // SILENTLY was rejected (a file that restores with a zero tail and
      // nobody told); padding and reporting keeps the rest of the archive
      // and says exactly which file is bad.
      if (written < stat.size) {
        // In bounded chunks with backpressure: a locked multi-GB file fails
        // at byte 0, and one allocation of its size took the process down.
        let missing = stat.size - written;
        while (missing > 0) {
          if (signal?.aborted) throw new WorkflowAbortedError(done - 1, entries.length);
          const n = Math.min(missing, ZERO_PAD_CHUNK.length);
          missing -= n;
          const chunk =
            n === ZERO_PAD_CHUNK.length ? ZERO_PAD_CHUNK : ZERO_PAD_CHUNK.subarray(0, n);
          if (!output.write(chunk)) await drained(output, signal);
        }
        if (signal?.aborted) throw new WorkflowAbortedError(done - 1, entries.length);
        const incomplete = new PackEntryIncompleteError(filePath, stat.size, written, readError);
        if (!onSkip) throw incomplete;
        onSkip(filePath, incomplete);
      }

      // Padding to 512-byte boundary
      const remainder = stat.size % 512;
      if (remainder !== 0) {
        output.write(Buffer.alloc(512 - remainder));
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  // End-of-archive: two 512-byte zero blocks
  output.write(Buffer.alloc(1024));
}

/**
 * Wait until `output` takes more data. Rejects when the archive side fails
 * or closes first, so a broken compressor can never leave the writer
 * waiting forever; resolves on a cancel (the caller checks the signal).
 */
function drained(output: PassThrough, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      output.off('drain', onDrain);
      output.off('error', onError);
      output.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    const onDrain = (): void => {
      cleanup();
      resolve();
    };
    const onError = (err: unknown): void => {
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error('The archive stream closed before the entry was written'));
    };
    const onAbort = (): void => {
      cleanup();
      resolve();
    };
    if (output.destroyed) {
      reject(new Error('The archive stream closed before the entry was written'));
      return;
    }
    output.once('drain', onDrain);
    output.once('error', onError);
    output.once('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** The ustar `name` field: 100 bytes, and the last one has to be the NUL. */
const TAR_NAME_FIELD = 100;

/** GNU tar's marker for "the next entry's real name is in this entry's body". */
const GNU_LONGNAME_TYPEFLAG = 'L'.charCodeAt(0);
const GNU_LONGNAME_MARKER = '././@LongLink';

/**
 * Truncate to at most `maxBytes` UTF-8 bytes WITHOUT splitting a character.
 *
 * `String.prototype.slice` counts UTF-16 code units, which is neither what
 * the field measures nor safe: `name.slice(0, 99)` of a German or Japanese
 * name is up to 297 bytes, and `Buffer.write(str, 0, 'utf8')` defaults its
 * length to the whole remaining buffer — so those extra bytes overwrote the
 * mode, uid, gid, size and mtime fields and produced a corrupt archive.
 */
function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let out = '';
  let used = 0;
  // Iterating the string yields whole code points, so a surrogate pair is
  // never cut in half either.
  for (const char of value) {
    const width = Buffer.byteLength(char, 'utf8');
    if (used + width > maxBytes) break;
    out += char;
    used += width;
  }
  return out;
}

/**
 * The header blocks for one entry: a GNU long-name pair first when needed,
 * then the entry's own header.
 *
 * L10. `buildTarHeader` used to do `name.slice(0, 99)` and nothing else, so
 * two files whose names shared the first 99 characters produced two IDENTICAL
 * tar entries — a silent collision inside a backup, in a format the Sicherung
 * offers as one of three. Entry names now also carry a group prefix
 * (`fotos/…`), so deep trees cross 99 bytes routinely rather than
 * exceptionally.
 *
 * The remedy is GNU tar's long-name extension rather than a louder refusal:
 * refusing would mean a backup that cannot contain a file the user asked for,
 * over a name length. The extension is a pseudo-entry named `././@LongLink`
 * with typeflag `L` whose BODY is the real name; the real header follows and
 * keeps a truncated name for readers that do not understand `L`. It matches
 * the `ustar  \0` (GNU) magic this writer already emits and is understood by
 * GNU tar, bsdtar, 7-Zip and Windows' own tar.
 */
export function buildTarHeaderBlocks(name: string, size: number, mtime: Date): Buffer[] {
  const nameBytes = Buffer.from(name, 'utf8');
  if (nameBytes.length < TAR_NAME_FIELD) {
    return [buildTarHeader(name, size, mtime)];
  }

  // Body = the full name plus its terminating NUL, padded to a 512 boundary.
  const bodyLength = nameBytes.length + 1;
  const body = Buffer.alloc(Math.ceil(bodyLength / 512) * 512);
  nameBytes.copy(body, 0);
  return [
    buildTarHeader(GNU_LONGNAME_MARKER, bodyLength, new Date(0), GNU_LONGNAME_TYPEFLAG),
    body,
    // The truncated name is a fallback only; `L` above is what a reader uses.
    buildTarHeader(truncateUtf8(name, TAR_NAME_FIELD - 1), size, mtime),
  ];
}

function buildTarHeader(
  name: string,
  size: number,
  mtime: Date,
  typeflag: number = 48 /* '0', a regular file */,
): Buffer {
  const header = Buffer.alloc(512);
  // Bounded to the FIELD, not to the rest of the buffer: without the explicit
  // length a multi-byte name walks straight over mode/uid/gid/size/mtime.
  header.write(truncateUtf8(name, TAR_NAME_FIELD - 1), 0, TAR_NAME_FIELD - 1, 'utf8');
  header.write('0000644\0', 100, 'ascii'); // mode
  header.write('0000000\0', 108, 'ascii'); // uid
  header.write('0000000\0', 116, 'ascii'); // gid
  writeTarSize(header, size); // size
  header.write(padOctal(Math.floor(mtime.getTime() / 1000), 11), 136, 'ascii'); // mtime
  header.write('        ', 148, 'ascii'); // checksum placeholder
  header[156] = typeflag;
  header.write('ustar  \0', 257, 'ascii'); // magic

  // Compute checksum
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i] ?? 0;
  header.write(padOctal(checksum, 6) + '\0 ', 148, 'ascii');

  return header;
}

/**
 * The 12-byte size field at offset 124: 11 octal digits + NUL while they
 * suffice, else GNU base-256 — byte 124 = 0x80 marks it, bytes 125–135 hold
 * the size big-endian (review 2026-11-12 #107). GNU tar, bsdtar/libarchive
 * (Windows' tar.exe) and 7-Zip read this form in a ustar/GNU header.
 */
function writeTarSize(header: Buffer, size: number): void {
  if (size <= TAR_OCTAL_SIZE_MAX) {
    header.write(padOctal(size, 11), 124, 'ascii');
    return;
  }
  header[124] = 0x80;
  let rest = BigInt(size);
  for (let i = 135; i >= 125; i--) {
    header[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
}

function padOctal(value: number, length: number): string {
  return value.toString(8).padStart(length, '0');
}

/**
 * Bytes as a short human string for an ERROR MESSAGE only.
 *
 * Not the renderer's `formatBytes`: this module is core and must not reach
 * into the app package, and the message needs a stable, locale-independent
 * form so it reads the same in a log file as on screen.
 */
function formatBytesForMessage(bytes: number): string {
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  if (bytes >= gib) return `${(bytes / gib).toFixed(1)} GB`;
  if (bytes >= mib) return `${(bytes / mib).toFixed(1)} MB`;
  return `${bytes} bytes`;
}

// ── Minimal ZIP writer ─────────────────────────────────────────────────────

/** Bit 11 of the general-purpose flags: the entry name is UTF-8 (CORE-13). */
const ZIP_FLAG_UTF8 = 0x0800;

const ZIP_LOCAL_HEADER_BYTES = 30;
const ZIP_CENTRAL_HEADER_BYTES = 46;
const ZIP_EOCD_BYTES = 22;

/** One entry as it landed in the archive — what the central directory needs. */
interface WrittenZipEntry {
  nameBytes: Buffer;
  crc32: number;
  size: number;
  offset: number;
  dosTime: number;
  dosDate: number;
}

/**
 * Streaming ZIP writer (stored entries, classic 32-bit format).
 *
 * CORE-14: the previous writer read every input into a Buffer, kept them all
 * and concatenated the lot, with a bit-by-bit JavaScript CRC on top — ~2 GiB
 * resident for a 1 GiB payload and seconds of blocked event loop. Now each
 * entry is streamed in bounded chunks and the CRC is `zlib.crc32`, folded in
 * per chunk.
 *
 * The sizes and CRC are not known until an entry has been read, so the local
 * header is written with zeros and PATCHED in place afterwards (positional
 * writes, no data descriptor). That keeps the archive readable by streaming
 * readers that do not support "stored + data descriptor", and it gives a
 * clean way to drop an entry whose read fails part-way: the write position is
 * simply not advanced, the next entry overwrites the remains, and the file is
 * truncated to its real length at the end.
 *
 * CORE-5: the header records the bytes ACTUALLY read, never the size an
 * earlier `stat` saw. A file that grew in between used to get a header that
 * promised fewer bytes than followed it — a corrupt archive.
 */
async function createZipFromEntries(
  packEntryList: PackEntry[],
  options: PackOptions,
): Promise<string> {
  const { outputName, destDir, onSkip } = options;
  const archivePath = archivePathIn(destDir, outputName, '.zip');

  // PASS 1 — stat only. Every format-limit question is answered BEFORE a
  // single input is opened: discovering 4 GB into a run that the archive
  // cannot address the rest wastes the whole run.
  const usable: Array<{
    filePath: string;
    entryName: string;
    nameBytes: Buffer;
    /** Position in `packEntryList`, for `onEntry`. */
    index: number;
  }> = [];
  let projectedBytes = ZIP_EOCD_BYTES;
  for (const [index, { absolutePath: filePath, entryName }] of packEntryList.entries()) {
    // Review 2026-11-12 #63: tens of thousands of stats on a network share
    // are not instant — a Stop is honoured here too.
    if (options.signal?.aborted) throw new WorkflowAbortedError(0, packEntryList.length);
    let size = options.knownSizes?.get(filePath);
    if (size === undefined) {
      let stat;
      try {
        stat = await fsp.stat(filePath);
      } catch (err) {
        // Skip unreadable / missing files — but never in silence when the
        // caller asked to hear about it (see `PackOptions.onSkip`).
        onSkip?.(filePath, err);
        continue;
      }
      if (!stat.isFile()) {
        onSkip?.(filePath, new PackEntrySkippedError(filePath, 'not a regular file'));
        continue;
      }
      size = stat.size;
    }

    // FUNC-M-07c: this minimal ZIP writer has no Zip64 support — sizes and
    // offsets are 32-bit. A single entry at or beyond 4 GiB cannot be encoded.
    // Fail loudly rather than silently truncate the size to 32 bits.
    if (size > ZIP_UINT32_MAX) {
      throw new PackTooLargeError(
        `Cannot pack "${filePath}" into a ZIP archive: size ${size} bytes ` +
          `exceeds the 4 GiB limit of the classic (non-Zip64) ZIP format.`,
        { filePath, size, limit: ZIP_UINT32_MAX },
      );
    }

    const nameBytes = Buffer.from(entryName, 'utf8');
    projectedBytes +=
      ZIP_LOCAL_HEADER_BYTES + ZIP_CENTRAL_HEADER_BYTES + 2 * nameBytes.length + size;
    usable.push({ filePath, entryName, nameBytes, index });
  }

  if (usable.length > ZIP_MAX_ENTRIES) {
    throw new PackTooManyEntriesError(usable.length);
  }

  // FUNC-M-07c, whole archive: every offset — including the central
  // directory's — must fit 32 bits. Named limits and an actionable
  // instruction: the user picked a format, and the remedy is another one.
  if (projectedBytes > ZIP_UINT32_MAX) {
    throw new PackTooLargeError(
      `Cannot build ZIP archive: the selected files total ${formatBytesForMessage(projectedBytes)}, ` +
        `which is more than the ${formatBytesForMessage(ZIP_UINT32_MAX)} limit of the classic ZIP ` +
        `format. Choose the 7z format for this backup — it has no such limit — or back up less ` +
        `at a time.`,
      { totalBytes: projectedBytes, limit: ZIP_UINT32_MAX, entryCount: usable.length },
    );
  }

  // PASS 2 — stream every entry into the archive, built in a temp file beside
  // it and renamed onto the real name only when complete (review 2026-11-12
  // #12, see `archiveTempPath`).
  const tmpPath = archiveTempPath(archivePath);
  const out = await fsp.open(tmpPath, 'wx');
  try {
    const written: WrittenZipEntry[] = [];
    let offset = 0;
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let done = 0;
    for (const { filePath, entryName, nameBytes, index } of usable) {
      if (options.signal?.aborted) throw new WorkflowAbortedError(done, usable.length);
      options.onEntry?.(filePath, index, packEntryList.length);
      done++;
      const entry = await writeZipEntry(out, offset, filePath, nameBytes, chunk, onSkip);
      if (entry === null) continue;
      // The file may have GROWN since pass 1 (CORE-5), so the projected
      // total above is not a proof: re-check against what really landed.
      const end = entry.offset + ZIP_LOCAL_HEADER_BYTES + nameBytes.length + entry.size;
      if (end > ZIP_UINT32_MAX) {
        throw new PackTooLargeError(
          `Cannot build ZIP archive: total size exceeds the 4 GiB limit of the ` +
            `classic (non-Zip64) ZIP format at entry "${entryName}".`,
          { offset: end, limit: ZIP_UINT32_MAX },
        );
      }
      written.push(entry);
      offset = end;
    }
    const finalLength = await writeZipCentralDirectory(out, offset, written);
    // A dropped trailing entry may have left bytes past the real end.
    await out.truncate(finalLength);
    await out.datasync();
    await out.close();
    await fsp.rename(tmpPath, archivePath);
  } catch (err) {
    // Nothing partial may survive a throw, and an archive a previous run left
    // under the real name is untouched: a rejection means "no NEW archive
    // exists". (`close` on an already closed handle rejects; ignored.)
    await out.close().catch(() => undefined);
    await fsp.rm(tmpPath, { force: true });
    throw err;
  }
  return archivePath;
}

/** Write all of `buf` at `position` — `FileHandle.write` may write less. */
async function writeFully(out: FileHandle, buf: Buffer, position: number): Promise<void> {
  let done = 0;
  while (done < buf.length) {
    const { bytesWritten } = await out.write(buf, done, buf.length - done, position + done);
    done += bytesWritten;
  }
}

/** MS-DOS time and date fields for an entry's mtime (local time, 2 s units). */
function toDosDateTime(mtime: Date): { dosTime: number; dosDate: number } {
  const year = mtime.getFullYear();
  // DOS dates start in 1980; an earlier mtime is clamped rather than wrapped.
  if (year < 1980) return { dosTime: 0, dosDate: (1 << 5) | 1 };
  return {
    dosTime: (mtime.getHours() << 11) | (mtime.getMinutes() << 5) | (mtime.getSeconds() >> 1),
    dosDate: ((year - 1980) << 9) | ((mtime.getMonth() + 1) << 5) | mtime.getDate(),
  };
}

/**
 * Stream one input into the archive at `offset`. Returns null when the entry
 * was dropped — the input could not be opened (CORE-6: locked by another
 * process), or its read failed part-way — after reporting it through `onSkip`.
 * Errors writing the ARCHIVE are not per-file problems and propagate.
 */
async function writeZipEntry(
  out: FileHandle,
  offset: number,
  filePath: string,
  nameBytes: Buffer,
  chunk: Buffer,
  onSkip: PackOptions['onSkip'],
): Promise<WrittenZipEntry | null> {
  let input: FileHandle;
  try {
    input = await fsp.open(filePath, 'r');
  } catch (err) {
    onSkip?.(filePath, err);
    return null;
  }
  try {
    let mtime: Date;
    try {
      mtime = (await input.stat()).mtime;
    } catch (err) {
      onSkip?.(filePath, err);
      return null;
    }
    const { dosTime, dosDate } = toDosDateTime(mtime);
    const local = buildZipLocalHeader(nameBytes, 0, 0, dosTime, dosDate);
    await writeFully(out, local, offset);

    const dataStart = offset + local.length;
    let size = 0;
    let crc = 0;
    for (;;) {
      let bytesRead: number;
      try {
        ({ bytesRead } = await input.read(chunk, 0, chunk.length, size));
      } catch (err) {
        // The write position is not advanced, so the next entry overwrites
        // what was streamed so far: the archive stays well-formed and just
        // this entry is missing — reported, never silent.
        onSkip?.(filePath, err);
        return null;
      }
      if (bytesRead === 0) break;
      const data = chunk.subarray(0, bytesRead);
      crc = zlib.crc32(data, crc);
      await writeFully(out, data, dataStart + size);
      size += bytesRead;
      if (size > ZIP_UINT32_MAX) {
        throw new PackTooLargeError(
          `Cannot pack "${filePath}" into a ZIP archive: it grew past the 4 GiB limit of ` +
            `the classic (non-Zip64) ZIP format while it was being read.`,
          { filePath, size, limit: ZIP_UINT32_MAX },
        );
      }
    }

    // Patch the real CRC and sizes into the local header.
    await writeFully(out, buildZipLocalHeader(nameBytes, crc, size, dosTime, dosDate), offset);
    return { nameBytes, crc32: crc, size, offset, dosTime, dosDate };
  } finally {
    await input.close().catch(() => undefined);
  }
}

function buildZipLocalHeader(
  nameBytes: Buffer,
  crc: number,
  size: number,
  dosTime: number,
  dosDate: number,
): Buffer {
  const local = Buffer.alloc(ZIP_LOCAL_HEADER_BYTES + nameBytes.length);
  local.writeUInt32LE(0x04034b50, 0); // local file header signature
  local.writeUInt16LE(20, 4); // version needed
  local.writeUInt16LE(ZIP_FLAG_UTF8, 6); // flags: UTF-8 name (CORE-13)
  local.writeUInt16LE(0, 8); // compression (stored)
  local.writeUInt16LE(dosTime, 10); // mod time
  local.writeUInt16LE(dosDate, 12); // mod date
  local.writeUInt32LE(crc >>> 0, 14); // crc32
  local.writeUInt32LE(size, 18); // compressed size
  local.writeUInt32LE(size, 22); // uncompressed size
  local.writeUInt16LE(nameBytes.length, 26);
  local.writeUInt16LE(0, 28);
  nameBytes.copy(local, ZIP_LOCAL_HEADER_BYTES);
  return local;
}

/** Central directory + end record at `centralOffset`; returns the file length. */
async function writeZipCentralDirectory(
  out: FileHandle,
  centralOffset: number,
  entries: WrittenZipEntry[],
): Promise<number> {
  const parts: Buffer[] = [];
  let centralLen = 0;
  for (const entry of entries) {
    const central = Buffer.alloc(ZIP_CENTRAL_HEADER_BYTES + entry.nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0); // central dir signature
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(ZIP_FLAG_UTF8, 8); // flags: UTF-8 name (CORE-13)
    central.writeUInt16LE(0, 10); // compression (stored)
    central.writeUInt16LE(entry.dosTime, 12);
    central.writeUInt16LE(entry.dosDate, 14);
    central.writeUInt32LE(entry.crc32 >>> 0, 16);
    central.writeUInt32LE(entry.size, 20);
    central.writeUInt32LE(entry.size, 24);
    central.writeUInt16LE(entry.nameBytes.length, 28);
    central.writeUInt16LE(0, 30); // extra length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk number
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE(0, 38); // external attributes
    central.writeUInt32LE(entry.offset, 42);
    entry.nameBytes.copy(central, ZIP_CENTRAL_HEADER_BYTES);
    parts.push(central);
    centralLen += central.length;
  }

  if (centralOffset + centralLen + ZIP_EOCD_BYTES > ZIP_UINT32_MAX) {
    throw new PackTooLargeError(
      `Cannot build ZIP archive: total size exceeds the 4 GiB limit of the ` +
        `classic (non-Zip64) ZIP format.`,
      { offset: centralOffset + centralLen, limit: ZIP_UINT32_MAX },
    );
  }

  const eocd = Buffer.alloc(ZIP_EOCD_BYTES);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central dir
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralLen, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20);
  parts.push(eocd);

  const tail = Buffer.concat(parts);
  await writeFully(out, tail, centralOffset);
  return centralOffset + tail.length;
}
