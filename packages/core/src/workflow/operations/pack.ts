// ---------------------------------------------------------------------------
// SyncVault — Workflow Pack Operation
// ---------------------------------------------------------------------------
// Creates compressed archives. Supports zip, tar.gz, tar.bz2 (Brotli).
// 7z is NOT produced here — it needs the external 7-Zip binary and lives in
// `sevenzip.ts` / `createBackup`. A 7z request is rejected, never substituted.
//
// FUNC-M-07: the `tar.bz2` format selector actually runs the Brotli codec,
// so the written file is named `.tar.br` (a bzip2 decompressor would choke on
// a `.tar.bz2` that is really Brotli). The classic TAR (11-digit octal size)
// and ZIP (32-bit size/offset, no Zip64) formats cannot represent files at or
// beyond their numeric limits; rather than silently emit a corrupt archive a
// loud error is thrown.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { PassThrough } from 'node:stream';
import { SyncVaultError } from '../../models/errors.js';

export type PackFormat = 'zip' | '7z' | 'tar.gz' | 'tar.bz2';

/**
 * FUNC-M-07b: the classic ustar header stores the size as an 11-digit octal
 * string + NUL. The largest representable value is 0o77777777777 = 8 GiB − 1.
 * A file of 8 GiB or more produces a 12-digit octal that overflows the size
 * field into the following mtime field, corrupting the header.
 */
const TAR_MAX_FILE_SIZE = 8 * 1024 * 1024 * 1024 - 1; // 0o77777777777

/**
 * FUNC-M-07c: the classic ZIP local/central headers store sizes and offsets
 * as unsigned 32-bit integers (no Zip64). Anything at or beyond 4 GiB cannot
 * be represented — neither a single 4 GiB entry nor a total archive offset
 * reaching 4 GiB.
 */
const ZIP_UINT32_MAX = 0xffffffff; // 4 GiB − 1

/**
 * The largest TOTAL payload this ZIP writer will accept, in bytes.
 *
 * This writer is not a stream: `createZipFromEntries` reads every entry into a
 * Buffer, keeps them all, and `buildZip` then concatenates the lot — so peak
 * memory is roughly twice the total payload. Picking "ZIP (.zip)" for a 3 GB
 * folder used to take the service process down with an out-of-memory abort,
 * and the 4 GiB format guard below could not help: it runs INSIDE `buildZip`,
 * after every byte is already resident.
 *
 * 1 GiB is deliberately far below the point where the process dies (~2 GiB
 * payload ≈ 4 GiB resident, plus Node's own 4 GiB single-Buffer ceiling). It
 * is a limit the user is TOLD about — the format picker states it — so the
 * choice is informed rather than a trap, and 7-Zip has no such limit because
 * it streams through an external binary.
 *
 * Rewriting this writer to stream is the real fix and is deliberately NOT done
 * here: it is a separate piece of work, and a wrong streaming ZIP writer emits
 * archives that only fail on extraction.
 */
const ZIP_TOTAL_SIZE_LIMIT = 1024 * 1024 * 1024; // 1 GiB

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

export interface PackOptions {
  format: PackFormat;
  /** Output filename without extension. */
  outputName: string;
  /** Directory where the archive is written. */
  destDir: string;
  /**
   * Called for every entry the writer drops — one it cannot `stat`, or one
   * that is not a regular file.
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

  await fsp.mkdir(options.destDir, { recursive: true });

  if (options.format === 'zip') {
    return createZipFromEntries(entries, options.outputName, options.destDir, options.onSkip);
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
  const archivePath = path.join(options.destDir, `${options.outputName}${ext}`);
  const outStream = fs.createWriteStream(archivePath);
  const pass = new PassThrough();
  const pipelinePromise = pipeline(pass, compress, outStream);

  try {
    await writeTarEntries(entries, pass, options.onSkip);
    pass.end();
    await pipelinePromise;
  } catch (err) {
    // Tear the pipeline down (otherwise `pipelinePromise` is left dangling as
    // an unhandled rejection and the write stream keeps the file open), then
    // delete the half-written archive. Nothing partial may survive a throw:
    // the caller must be able to treat a rejection as "no archive exists".
    pass.destroy();
    await pipelinePromise.catch(() => undefined);
    await fsp.rm(archivePath, { force: true });
    throw err;
  }

  return archivePath;
}

async function writeTarEntries(
  entries: PackEntry[],
  output: PassThrough,
  onSkip?: PackOptions['onSkip'],
): Promise<void> {
  for (const { absolutePath: filePath, entryName } of entries) {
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

    // FUNC-M-07b: a file at or beyond 8 GiB cannot be represented in the
    // 11-digit octal ustar size field. Fail loudly rather than write a
    // header whose size overflows into the mtime field (corrupt archive).
    if (stat.size > TAR_MAX_FILE_SIZE) {
      throw new PackTooLargeError(
        `Cannot pack "${filePath}" into a TAR archive: size ${stat.size} bytes ` +
          `exceeds the classic ustar limit of 8 GiB. Use a format with large-file support.`,
        { filePath, size: stat.size, limit: TAR_MAX_FILE_SIZE },
      );
    }

    // TAR header (512 bytes), preceded by a GNU long-name entry when the name
    // does not fit the 100-byte `name` field (L10).
    for (const block of buildTarHeaderBlocks(entryName, stat.size, stat.mtime)) {
      output.write(block);
    }

    // PERF-08: stream the file body through `pipeline` so a large file is
    // never buffered whole and the read honours the compressor's backpressure
    // (the previous `output.write(await readFile(...))` ignored drain and grew
    // the PassThrough heap unbounded when the compressor lagged). `end:false`
    // keeps `output` open for the next entry and the trailer.
    // A read failure here is NOT swallowed, and NOT reported through `onSkip`.
    // The header above already committed to `stat.size`, and the padding below
    // is computed from it, so a body short of that size misaligns every
    // SUBSEQUENT entry header — the rest of the archive becomes unreadable,
    // not just this file. That is a corrupt archive reported as a success, the
    // worst outcome a backup tool has; it is a different event from a skipped
    // file and must not share that channel.
    //
    // Padding the shortfall to keep the structure valid was considered and
    // rejected: it would trade an obviously broken archive for one that looks
    // fine with a zero-filled tail on that file. Silent corruption is worse
    // than a loud failure. So the error propagates out of `packEntries`, and
    // `createTarFromEntries` removes the partial archive before rethrowing.
    await pipeline(fs.createReadStream(filePath), output, { end: false });

    // Padding to 512-byte boundary
    const remainder = stat.size % 512;
    if (remainder !== 0) {
      output.write(Buffer.alloc(512 - remainder));
    }
  }

  // End-of-archive: two 512-byte zero blocks
  output.write(Buffer.alloc(1024));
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
  header.write(padOctal(size, 11), 124, 'ascii'); // size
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

async function createZipFromEntries(
  packEntryList: PackEntry[],
  outputName: string,
  destDir: string,
  onSkip?: PackOptions['onSkip'],
): Promise<string> {
  const archivePath = path.join(destDir, `${outputName}.zip`);

  // PASS 1 — stat only. Every size question is answered BEFORE a single byte
  // is read, because this writer holds the whole archive in memory and a
  // guard that fires after the read has already lost the argument.
  const usable: Array<{ filePath: string; entryName: string; size: number }> = [];
  let totalBytes = 0;
  for (const { absolutePath: filePath, entryName } of packEntryList) {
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

    // FUNC-M-07c: this minimal ZIP writer has no Zip64 support — sizes and
    // offsets are 32-bit. A single entry at or beyond 4 GiB cannot be encoded.
    // Fail loudly rather than silently truncate the size to 32 bits.
    if (stat.size > ZIP_UINT32_MAX) {
      throw new PackTooLargeError(
        `Cannot pack "${filePath}" into a ZIP archive: size ${stat.size} bytes ` +
          `exceeds the 4 GiB limit of the classic (non-Zip64) ZIP format.`,
        { filePath, size: stat.size, limit: ZIP_UINT32_MAX },
      );
    }

    totalBytes += stat.size;
    usable.push({ filePath, entryName, size: stat.size });
  }

  // The memory guard, before the first `readFile`. Named limits and an
  // actionable instruction: the user picked a format, and the remedy is to
  // pick a different one.
  if (totalBytes > ZIP_TOTAL_SIZE_LIMIT) {
    throw new PackTooLargeError(
      `Cannot build ZIP archive: the selected files total ${formatBytesForMessage(totalBytes)}, ` +
        `which is more than the ${formatBytesForMessage(ZIP_TOTAL_SIZE_LIMIT)} limit for the ZIP ` +
        `format in SyncVault (a ZIP is assembled in memory). Choose the 7z format for this ` +
        `backup — it has no such limit — or back up less at a time.`,
      { totalBytes, limit: ZIP_TOTAL_SIZE_LIMIT, entryCount: usable.length },
    );
  }

  // PASS 2 — now read.
  const entries: Array<{ name: string; data: Buffer; crc32: number; size: number }> = [];
  for (const { filePath, entryName, size } of usable) {
    const data = await fsp.readFile(filePath);
    entries.push({ name: entryName, data, crc32: crc32(data), size });
  }

  const zip = buildZip(entries);
  await fsp.writeFile(archivePath, zip);
  return archivePath;
}

function buildZip(
  entries: Array<{ name: string; data: Buffer; crc32: number; size: number }>,
): Buffer {
  const localHeaders: Buffer[] = [];
  const offsets: number[] = [];
  let offset = 0;

  for (const entry of entries) {
    // FUNC-M-07c: the local-header offset is a 32-bit field. Once the running
    // offset reaches 4 GiB it can no longer be encoded (no Zip64). Guard here
    // so a collection of sub-4-GiB files that together exceed 4 GiB also fails
    // loudly instead of writing a central directory with wrapped offsets.
    if (offset > ZIP_UINT32_MAX) {
      throw new PackTooLargeError(
        `Cannot build ZIP archive: total size exceeds the 4 GiB limit of the ` +
          `classic (non-Zip64) ZIP format at entry "${entry.name}".`,
        { offset, limit: ZIP_UINT32_MAX },
      );
    }
    offsets.push(offset);
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // compression (stored)
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0, 12); // mod date
    local.writeUInt32LE(entry.crc32, 14); // crc32
    local.writeUInt32LE(entry.size, 18); // compressed size
    local.writeUInt32LE(entry.size, 22); // uncompressed size
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);
    localHeaders.push(Buffer.concat([local, entry.data]));
    offset += local.length + entry.data.length;
  }

  const centralDirs: Buffer[] = [];
  let centralOffset = 0;
  let centralLen = 0;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0); // central dir signature
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(entry.crc32, 16);
    central.writeUInt32LE(entry.size, 20);
    central.writeUInt32LE(entry.size, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offsets[i]!, 42);
    nameBytes.copy(central, 46);
    centralDirs.push(central);
    centralLen += central.length;
  }

  centralOffset = offset;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central dir
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralLen, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localHeaders, ...centralDirs, eocd]);
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
