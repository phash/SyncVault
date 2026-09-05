// ---------------------------------------------------------------------------
// SyncVault — packFiles tests (FUNC-M-07 archive correctness, PERF-08 streaming)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile, readFile, stat } from 'node:fs/promises';
import fs, { existsSync } from 'node:fs';
import fspNs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import zlib from 'node:zlib';
import { packFiles, packEntries } from './pack.js';

/**
 * Read the entry names out of a ZIP central directory.
 *
 * Deliberately naive: this writer stores entries uncompressed, so a file whose
 * *content* happened to hold the central-directory signature could produce a
 * phantom name. The fixtures here are a few bytes of ASCII, so that cannot
 * happen — and a stricter parser would be more code than the thing it checks.
 */
async function readZipEntryNames(archivePath: string): Promise<string[]> {
  const buf = await readFile(archivePath);
  const CENTRAL_SIG = 0x02014b50;
  const names: string[] = [];
  for (let i = 0; i + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(i) !== CENTRAL_SIG) continue;
    const nameLen = buf.readUInt16LE(i + 28);
    if (i + 46 + nameLen > buf.length) continue;
    names.push(buf.toString('utf8', i + 46, i + 46 + nameLen));
  }
  return names;
}

describe('packFiles', () => {
  let dir: string;
  let dest: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'syncvault-pack-test-'));
    dest = join(dir, 'dest');
    await writeFile(join(dir, '.keep'), '');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * Make one file's read stream fail after its first chunk, so the entry body
   * is SHORT of the size its tar header already declared. Everything else
   * reads normally.
   */
  function failReadMidBody(target: string): void {
    const original = fs.createReadStream;
    vi.spyOn(fs, 'createReadStream').mockImplementation((p, opts) => {
      const stream = original(p, opts);
      if (String(p) === target) {
        stream.once('data', () => stream.destroy(new Error('simulated mid-read failure')));
      }
      return stream;
    });
  }

  // ── FUNC-M-07 (a): the codec must match the extension ─────────────────────
  describe('format/extension labelling (FUNC-M-07a)', () => {
    it('names the brotli-compressed archive ".tar.br", not ".tar.bz2"', async () => {
      const f = join(dir, 'a.txt');
      await writeFile(f, 'hello brotli');

      const archivePath = await packFiles([f], {
        format: 'tar.bz2',
        outputName: 'out',
        destDir: dest,
      });

      // The codec is Brotli — the file must NOT claim to be bzip2.
      expect(archivePath.endsWith('.tar.bz2')).toBe(false);
      expect(archivePath.endsWith('.tar.br')).toBe(true);

      // And it must actually be Brotli-decodable.
      const compressed = await readFile(archivePath);
      const tar = zlib.brotliDecompressSync(compressed);
      // The tar payload should contain the original file's bytes.
      expect(tar.includes(Buffer.from('hello brotli'))).toBe(true);
    });

    it('keeps tar.gz as a real gzip archive', async () => {
      const f = join(dir, 'b.txt');
      await writeFile(f, 'hello gzip');

      const archivePath = await packFiles([f], {
        format: 'tar.gz',
        outputName: 'out',
        destDir: dest,
      });

      expect(archivePath.endsWith('.tar.gz')).toBe(true);
      const compressed = await readFile(archivePath);
      const tar = zlib.gunzipSync(compressed);
      expect(tar.includes(Buffer.from('hello gzip'))).toBe(true);
    });
  });

  // ── FUNC-M-07 (b): TAR size field overflow must fail loudly ───────────────
  describe('large-file TAR guard (FUNC-M-07b)', () => {
    it('rejects a tar entry whose size overflows the 11-digit octal field (>= 8 GiB)', async () => {
      // We do NOT want to write an 8 GiB file. Instead, drive the guard with a
      // sparse file whose reported size is >= 8 GiB. `fs.truncate` makes a
      // sparse file cheaply on NTFS/ext4/APFS.
      const big = join(dir, 'big.bin');
      const EIGHT_GIB = 8 * 1024 * 1024 * 1024; // 0o100000000000 → 12 octal digits
      const handle = await import('node:fs/promises').then((m) => m.open(big, 'w'));
      try {
        await handle.truncate(EIGHT_GIB);
      } finally {
        await handle.close();
      }
      const s = await stat(big);
      // Skip on filesystems that refused the sparse allocation.
      if (s.size < EIGHT_GIB) return;

      await expect(
        packFiles([big], { format: 'tar.gz', outputName: 'huge', destDir: dest }),
      ).rejects.toThrow(/8 ?GiB|too large|exceed/i);
    });
  });

  // ── FUNC-M-07 (c): ZIP 32-bit overflow must fail loudly (no Zip64) ────────
  describe('large-file ZIP guard (FUNC-M-07c)', () => {
    it('rejects a zip entry whose size overflows uint32 (>= 4 GiB)', async () => {
      const big = join(dir, 'bigzip.bin');
      const FOUR_GIB = 4 * 1024 * 1024 * 1024;
      const handle = await import('node:fs/promises').then((m) => m.open(big, 'w'));
      try {
        await handle.truncate(FOUR_GIB);
      } finally {
        await handle.close();
      }
      const s = await stat(big);
      if (s.size < FOUR_GIB) return;

      await expect(
        packFiles([big], { format: 'zip', outputName: 'hugezip', destDir: dest }),
      ).rejects.toThrow(/4 ?GiB|too large|Zip64|exceed/i);
    });
  });

  // ── Total-size ZIP guard (memory, not format) ────────────────────────────
  describe('total-size ZIP guard', () => {
    /** Sparse files: `truncate` reserves the size without writing the bytes. */
    async function sparse(name: string, size: number): Promise<string> {
      const p = join(dir, name);
      const handle = await fspNs.open(p, 'w');
      try {
        await handle.truncate(size);
      } finally {
        await handle.close();
      }
      return p;
    }

    it('refuses a >1 GiB total BEFORE reading a single byte, and names 7z as the way out', async () => {
      // THE REGRESSION THIS PINS. `createZipFromEntries` read every entry into
      // a Buffer, kept them all and concatenated the lot; the 4 GiB guard only
      // ran inside `buildZip`, i.e. after every byte was already resident. A
      // 3 GB folder therefore took the service process down with an OOM.
      //
      // Reverting the fix makes `readFile` run and this assertion fail — and
      // on a real (non-sparse) 3 GB folder, take the process with it.
      const MIB = 1024 * 1024;
      const files = [
        await sparse('chunk-a.bin', 400 * MIB),
        await sparse('chunk-b.bin', 400 * MIB),
        await sparse('chunk-c.bin', 400 * MIB),
      ];
      if ((await stat(files[0]!)).size < 400 * MIB) return; // FS refused sparseness.

      const readSpy = vi.spyOn(fspNs, 'readFile');

      await expect(
        packEntries(
          files.map((f, i) => ({ absolutePath: f, entryName: `d/chunk-${i}.bin` })),
          { format: 'zip', outputName: 'toobig', destDir: dest },
        ),
      ).rejects.toMatchObject({ code: 'PACK_TOO_LARGE' });

      // The whole point: the guard runs on stat sizes, not on loaded bytes.
      expect(readSpy).not.toHaveBeenCalled();
      // Nothing half-written left behind either.
      expect(existsSync(join(dest, 'toobig.zip'))).toBe(false);
    });

    it('states the actual total, the limit and the remedy in the message', async () => {
      const MIB = 1024 * 1024;
      const files = [await sparse('m-a.bin', 700 * MIB), await sparse('m-b.bin', 500 * MIB)];
      if ((await stat(files[0]!)).size < 700 * MIB) return;

      await expect(
        packEntries(
          files.map((f, i) => ({ absolutePath: f, entryName: `d/m-${i}.bin` })),
          { format: 'zip', outputName: 'toobig2', destDir: dest },
        ),
        // 1200 MiB = 1.2 GB in the message's own units; the limit is 1.0 GB;
        // and "7z" is the instruction, not just a complaint.
      ).rejects.toThrow(/1\.2 GB.*1\.0 GB.*7z/s);
    });

    it('packs a total UNDER the limit normally', async () => {
      // The guard must not become a reason ordinary backups stop working.
      const a = join(dir, 'small-a.txt');
      const b = join(dir, 'small-b.txt');
      await writeFile(a, 'aaa');
      await writeFile(b, 'bbb');
      const out = await packEntries(
        [
          { absolutePath: a, entryName: 'x/a.txt' },
          { absolutePath: b, entryName: 'x/b.txt' },
        ],
        { format: 'zip', outputName: 'fine', destDir: dest },
      );
      expect(await readZipEntryNames(out)).toEqual(['x/a.txt', 'x/b.txt']);
    });
  });

  // ── Happy-path: small files still pack correctly into a valid ZIP ─────────
  describe('zip happy path', () => {
    it('produces a readable .zip with the expected local-file-header signature', async () => {
      const f1 = join(dir, 'one.txt');
      const f2 = join(dir, 'two.txt');
      await writeFile(f1, 'first');
      await writeFile(f2, 'second');

      const archivePath = await packFiles([f1, f2], {
        format: 'zip',
        outputName: 'pair',
        destDir: dest,
      });

      expect(archivePath.endsWith('.zip')).toBe(true);
      const buf = await readFile(archivePath);
      // PK\x03\x04 local file header signature.
      expect(buf.readUInt32LE(0)).toBe(0x04034b50);
      // End-of-central-dir signature present near the end.
      expect(buf.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06]))).toBe(true);
      // Stored (uncompressed) data is present verbatim.
      expect(buf.includes(Buffer.from('first'))).toBe(true);
      expect(buf.includes(Buffer.from('second'))).toBe(true);
    });
  });

  // ── PERF-08: streaming round-trips file contents correctly ────────────────
  // ── L10 — long tar entry names ──────────────────────────────────────────
  // `buildTarHeader` did `name.slice(0, 99)` and nothing else. Two files
  // sharing the first 99 characters therefore produced two IDENTICAL tar
  // entries — a silent collision inside a backup — and the slice counted
  // UTF-16 code units into a BYTE field, so a multi-byte name both cut
  // mid-character and (because `Buffer.write` defaults its length to the rest
  // of the buffer) overwrote mode, uid, gid, size and mtime.
  describe('long entry names (L10)', () => {
    /** Read entry names back, following GNU `L` long-name records. */
    function tarEntryNames(tarBuf: Buffer): string[] {
      const names: string[] = [];
      let pending: string | null = null;
      for (let off = 0; off + 512 <= tarBuf.length; ) {
        const block = tarBuf.subarray(off, off + 512);
        if (block.every((b) => b === 0)) break;
        const sizeField = block.toString('ascii', 124, 135).replace(/\0/g, '').trim();
        const size = parseInt(sizeField, 8) || 0;
        const typeflag = String.fromCharCode(block[156] ?? 48);
        const body = tarBuf.subarray(off + 512, off + 512 + size);
        if (typeflag === 'L') {
          const zero = body.indexOf(0);
          pending = body.toString('utf8', 0, zero === -1 ? body.length : zero);
        } else {
          const raw = block.subarray(0, 100);
          const end = raw.indexOf(0);
          names.push(pending ?? raw.toString('utf8', 0, end === -1 ? raw.length : end));
          pending = null;
        }
        off += 512 + Math.ceil(size / 512) * 512;
      }
      return names;
    }

    /** Every 512-byte header block must carry a correct ustar checksum. */
    function checksumsValid(tarBuf: Buffer): boolean {
      for (let off = 0; off + 512 <= tarBuf.length; ) {
        const block = tarBuf.subarray(off, off + 512);
        if (block.every((b) => b === 0)) return true;
        const stored = parseInt(block.toString('ascii', 148, 154).trim(), 8);
        let sum = 0;
        for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : (block[i] ?? 0);
        if (sum !== stored) return false;
        const sizeField = block.toString('ascii', 124, 135).replace(/\0/g, '').trim();
        off += 512 + Math.ceil((parseInt(sizeField, 8) || 0) / 512) * 512;
      }
      return true;
    }

    const deep = 'ein-ziemlich-langer-ordnername-im-backup/'.repeat(3);

    it('keeps two names that share their first 99 characters distinct', async () => {
      const a = join(dir, 'a.txt');
      const b = join(dir, 'b.txt');
      await writeFile(a, 'AAA');
      await writeFile(b, 'BBB');
      const archivePath = await packEntries(
        [
          { absolutePath: a, entryName: `${deep}gleicher-anfang-eins.txt` },
          { absolutePath: b, entryName: `${deep}gleicher-anfang-zwei.txt` },
        ],
        { format: 'tar.gz', outputName: 'long', destDir: dest },
      );
      const names = tarEntryNames(zlib.gunzipSync(await readFile(archivePath)));
      expect(names).toEqual([`${deep}gleicher-anfang-eins.txt`, `${deep}gleicher-anfang-zwei.txt`]);
      expect(new Set(names).size).toBe(2);
    });

    it('never cuts a multi-byte name mid-character or over the size field', async () => {
      const f = join(dir, 'u.txt');
      await writeFile(f, 'x'.repeat(1234));
      // 188 bytes of UTF-8 in 172 UTF-16 code units — the old slice(0, 99)
      // would have produced 99 code units = up to 198 bytes into a 100-byte
      // field, walking over mode/uid/gid/size/mtime.
      const entryName = `${'ümläute-äöüß-'.repeat(8)}datei.txt`;
      expect(Buffer.byteLength(entryName, 'utf8')).toBeGreaterThan(100);
      const archivePath = await packEntries([{ absolutePath: f, entryName }], {
        format: 'tar.gz',
        outputName: 'uml',
        destDir: dest,
      });
      const tarBuf = zlib.gunzipSync(await readFile(archivePath));
      expect(tarEntryNames(tarBuf)).toEqual([entryName]);
      // The size field survived, so the archive is still parseable end to end.
      expect(checksumsValid(tarBuf)).toBe(true);
    });

    it('produces an archive the system tar can list and extract', async () => {
      const { execFileSync } = await import('node:child_process');
      try {
        execFileSync('tar', ['--version'], { stdio: 'ignore' });
      } catch {
        return; // no tar on this host
      }
      const f = join(dir, 'real.txt');
      await writeFile(f, 'echte bytes');
      const entryName = `${deep}eine-datei-mit-einem-sehr-langen-namen.txt`;
      const archivePath = await packEntries([{ absolutePath: f, entryName }], {
        format: 'tar.gz',
        outputName: 'system',
        destDir: dest,
      });
      const listing = execFileSync('tar', ['-tzf', archivePath], { encoding: 'utf8' });
      expect(listing.trim()).toBe(entryName);

      const out = join(dir, 'extracted');
      await mkdir(out, { recursive: true });
      execFileSync('tar', ['-xzf', archivePath, '-C', out], { stdio: 'ignore' });
      expect(await readFile(join(out, entryName), 'utf8')).toBe('echte bytes');
    });
  });

  describe('streamed tar entries (PERF-08)', () => {
    it('round-trips multi-chunk file contents through the streamed tar writer', async () => {
      // ~256 KB exercises multiple read-stream chunks + 512-byte tar padding.
      const payload = Buffer.alloc(256 * 1024, 0x41); // 'A' repeated
      const f = join(dir, 'big.txt');
      await writeFile(f, payload);

      const archivePath = await packFiles([f], {
        format: 'tar.gz',
        outputName: 'streamed',
        destDir: dest,
        // sourceRoot omitted → basename entry
      });

      const tar = zlib.gunzipSync(await readFile(archivePath));
      // The payload bytes must survive intact somewhere in the tar stream.
      expect(tar.includes(payload)).toBe(true);
    });
  });

  // ── No silent format substitution ────────────────────────────────────────
  describe('7z requests (no silent fallback)', () => {
    it('refuses a 7z request instead of silently writing a zip', async () => {
      const f = join(dir, 'f.txt');
      await writeFile(f, 'not a 7z');

      await expect(
        packFiles([f], {
          format: '7z',
          outputName: 'archive',
          destDir: dest,
        }),
      ).rejects.toMatchObject({ code: 'PACK_FORMAT_UNSUPPORTED' });

      // And nothing was written under the requested name either.
      expect(existsSync(join(dest, 'archive.zip'))).toBe(false);
      expect(existsSync(join(dest, 'archive.7z'))).toBe(false);
    });
  });

  // ── A short entry body must never become a silently corrupt archive ───────
  //
  // The tar header commits to `stat.size` BEFORE the body is streamed, and the
  // padding is computed from `stat.size` too. If fewer bytes than that reach
  // the stream, every subsequent entry header lands at the wrong offset: the
  // rest of the archive is unreadable, not just that one file. Swallowing the
  // read error therefore reports success over a corrupt archive — far worse
  // than the omitted-file case `onSkip` covers, and a different event, so it
  // is deliberately NOT routed through that hook.
  describe('mid-entry read failure (tar alignment)', () => {
    it('rejects instead of emitting an archive misaligned from the failing entry on', async () => {
      const failing = join(dir, 'failing.bin');
      const after = join(dir, 'after.txt');
      // Bigger than one read chunk, so the stream really does fail mid-body.
      await writeFile(failing, Buffer.alloc(256 * 1024, 0x41));
      await writeFile(after, 'this entry comes after the failing one');
      failReadMidBody(failing);

      await expect(
        packEntries(
          [
            { absolutePath: failing, entryName: 'a/failing.bin' },
            { absolutePath: after, entryName: 'a/after.txt' },
          ],
          { format: 'tar.gz', outputName: 'misaligned', destDir: dest },
        ),
      ).rejects.toThrow(/simulated mid-read failure/);

      // The later entry is what makes this the alignment test: its header
      // would have been written at a wrong offset. No archive may survive.
      expect(existsSync(join(dest, 'misaligned.tar.gz'))).toBe(false);
    });

    it('does not report the failure through onSkip — a corrupt archive is not a skipped file', async () => {
      const failing = join(dir, 'failing2.bin');
      await writeFile(failing, Buffer.alloc(256 * 1024, 0x42));
      failReadMidBody(failing);
      const skipped: string[] = [];

      await expect(
        packEntries([{ absolutePath: failing, entryName: 'a/failing2.bin' }], {
          format: 'tar.gz',
          outputName: 'notaskip',
          destDir: dest,
          onSkip: (p) => skipped.push(p),
        }),
      ).rejects.toThrow();

      expect(skipped).toEqual([]);
    });

    it('propagates through packFiles too (legacy pack step: throw, never corrupt output)', async () => {
      const failing = join(dir, 'failing3.bin');
      await writeFile(failing, Buffer.alloc(256 * 1024, 0x43));
      failReadMidBody(failing);

      await expect(
        packFiles([failing], { format: 'tar.gz', outputName: 'legacytar', destDir: dest }),
      ).rejects.toThrow();
      expect(existsSync(join(dest, 'legacytar.tar.gz'))).toBe(false);
    });
  });

  // ── Skipped entries must be reportable, never silent ──────────────────────
  //
  // Both writers drop an entry they cannot `stat`, and one that is not a
  // regular file. Dropping it is right — a whole archive must not be lost to
  // one bad path — but doing it SILENTLY lets a backup report success while
  // being a file short. `onSkip` is the channel that makes it observable.
  describe('skip reporting (onSkip)', () => {
    it('reports a vanished file in the zip path and omits it from the archive', async () => {
      const good = join(dir, 'good.txt');
      const gone = join(dir, 'gone.txt');
      await writeFile(good, 'good');
      const skipped: Array<{ path: string; err: unknown }> = [];

      const out = await packEntries(
        [
          { absolutePath: good, entryName: 'a/good.txt' },
          { absolutePath: gone, entryName: 'a/gone.txt' },
        ],
        {
          format: 'zip',
          outputName: 'skipzip',
          destDir: dest,
          onSkip: (p, err) => skipped.push({ path: p, err }),
        },
      );

      expect(skipped.map((s) => s.path)).toEqual([gone]);
      expect(skipped[0]?.err).toBeDefined();
      const names = await readZipEntryNames(out);
      expect(names).toEqual(['a/good.txt']);
    });

    it('reports a vanished file in the tar.gz path and omits it from the archive', async () => {
      const good = join(dir, 'good.txt');
      const gone = join(dir, 'gone.txt');
      await writeFile(good, 'tarred');
      const skipped: string[] = [];

      const out = await packEntries(
        [
          { absolutePath: good, entryName: 'a/good.txt' },
          { absolutePath: gone, entryName: 'a/gone.txt' },
        ],
        { format: 'tar.gz', outputName: 'skiptar', destDir: dest, onSkip: (p) => skipped.push(p) },
      );

      expect(skipped).toEqual([gone]);
      const unpacked = zlib.gunzipSync(await readFile(out)).toString('binary');
      expect(unpacked).toContain('a/good.txt');
      expect(unpacked).not.toContain('a/gone.txt');
    });

    it('reports a directory handed in as an entry', async () => {
      const sub = join(dir, 'adir');
      await (await import('node:fs/promises')).mkdir(sub, { recursive: true });
      const skipped: string[] = [];

      await packEntries([{ absolutePath: sub, entryName: 'a/adir' }], {
        format: 'zip',
        outputName: 'skipdir',
        destDir: dest,
        onSkip: (p) => skipped.push(p),
      });

      expect(skipped).toEqual([sub]);
    });

    it('keeps packFiles silent when no hook is given (legacy pack step unchanged)', async () => {
      const good = join(dir, 'good.txt');
      await writeFile(good, 'legacy');

      // No `onSkip`: the existing `pack` workflow step must behave exactly as
      // before — the missing file is dropped and nothing throws.
      const out = await packFiles([good, join(dir, 'missing.txt')], {
        format: 'zip',
        outputName: 'legacy',
        destDir: dest,
      });

      expect(await readZipEntryNames(out)).toEqual(['good.txt']);
    });
  });

  // ── Entry-name control (the Sicherung entry point) ────────────────────────
  describe('packEntries', () => {
    it('honours explicit entry names', async () => {
      const f = join(dir, 'f.txt');
      await writeFile(f, 'named');

      const out = await packEntries([{ absolutePath: f, entryName: 'a/sub/f.txt' }], {
        format: 'zip',
        outputName: 'archive',
        destDir: dest,
      });

      expect(existsSync(out)).toBe(true);
      // The entry keeps the requested path, not the basename.
      expect(await readZipEntryNames(out)).toContain('a/sub/f.txt');
    });

    it('honours explicit entry names in a tar archive too', async () => {
      const f = join(dir, 'g.txt');
      await writeFile(f, 'tar-named');

      const out = await packEntries([{ absolutePath: f, entryName: 'b/deep/g.txt' }], {
        format: 'tar.gz',
        outputName: 'tarnamed',
        destDir: dest,
      });

      const tar = zlib.gunzipSync(await readFile(out));
      // The ustar name field starts at byte 0 of the entry's header block.
      expect(tar.subarray(0, 100).toString('utf8').replace(/\0+$/, '')).toBe('b/deep/g.txt');
      expect(tar.includes(Buffer.from('tar-named'))).toBe(true);
    });

    it('keeps two roots apart in one archive', async () => {
      const one = join(dir, 'one.txt');
      const two = join(dir, 'two.txt');
      await writeFile(one, '1');
      await writeFile(two, '2');

      const out = await packEntries(
        [
          { absolutePath: one, entryName: 'a/one.txt' },
          { absolutePath: two, entryName: 'b/two.txt' },
        ],
        { format: 'zip', outputName: 'twoRoots', destDir: dest },
      );

      const names = await readZipEntryNames(out);
      expect(names).toContain('a/one.txt');
      expect(names).toContain('b/two.txt');
    });

    it('refuses a 7z request', async () => {
      const f = join(dir, 'f.txt');
      await writeFile(f, 'nope');

      await expect(
        packEntries([{ absolutePath: f, entryName: 'f.txt' }], {
          format: '7z',
          outputName: 'archive',
          destDir: dest,
        }),
      ).rejects.toMatchObject({ code: 'PACK_FORMAT_UNSUPPORTED' });
    });

    it('still enforces the ZIP 4 GiB guard per entry', async () => {
      const big = join(dir, 'bigentry.bin');
      const FOUR_GIB = 4 * 1024 * 1024 * 1024;
      const handle = await import('node:fs/promises').then((m) => m.open(big, 'w'));
      try {
        await handle.truncate(FOUR_GIB);
      } finally {
        await handle.close();
      }
      const s = await stat(big);
      if (s.size < FOUR_GIB) return; // Filesystem refused the sparse allocation.

      await expect(
        packEntries([{ absolutePath: big, entryName: 'a/big.bin' }], {
          format: 'zip',
          outputName: 'hugeentry',
          destDir: dest,
        }),
      ).rejects.toMatchObject({ code: 'PACK_TOO_LARGE' });
    });
  });
});
