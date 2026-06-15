// ---------------------------------------------------------------------------
// SyncVault — packFiles tests (FUNC-M-07 archive correctness, PERF-08 streaming)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import zlib from 'node:zlib';
import { packFiles } from './pack.js';

describe('packFiles', () => {
  let dir: string;
  let dest: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'syncvault-pack-test-'));
    dest = join(dir, 'dest');
    await writeFile(join(dir, '.keep'), '');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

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
});
