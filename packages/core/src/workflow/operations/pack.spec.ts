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
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { packFiles, packEntries, buildTarHeaderBlocks } from './pack.js';
import { isExecutorTempName } from '../../sync-engine/temp-files.js';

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

/** Entries (name + body) of a gzip'd TAR with short ustar names. */
function readTarGz(gz: Buffer): Array<{ name: string; body: Buffer }> {
  const tar = zlib.gunzipSync(gz);
  const out: Array<{ name: string; body: Buffer }> = [];
  for (let off = 0; off + 512 <= tar.length; ) {
    const block = tar.subarray(off, off + 512);
    if (block.every((b) => b === 0)) break;
    const size = parseInt(block.toString('ascii', 124, 135).replace(/\0/g, '').trim(), 8) || 0;
    const raw = block.subarray(0, 100);
    const end = raw.indexOf(0);
    out.push({
      name: raw.toString('utf8', 0, end === -1 ? raw.length : end),
      body: Buffer.from(tar.subarray(off + 512, off + 512 + size)),
    });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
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
  // CORE-9: a cancelled run stopped at the next file boundary in every step
  // except pack, which kept going until the last entry.
  describe('cancellation (CORE-9)', () => {
    it.each(['zip', 'tar.gz'] as const)(
      'stops at the next entry when the signal aborts (%s) and leaves no archive',
      async (format) => {
        const files: string[] = [];
        for (let i = 0; i < 3; i++) {
          const f = join(dir, `f${i}.txt`);
          await writeFile(f, `content ${i}`);
          files.push(f);
        }
        const controller = new AbortController();
        controller.abort();

        await expect(
          packFiles(files, { format, outputName: 'out', destDir: dest, signal: controller.signal }),
        ).rejects.toMatchObject({ code: 'WORKFLOW_ABORTED' });
        expect(existsSync(join(dest, format === 'zip' ? 'out.zip' : 'out.tar.gz'))).toBe(false);
      },
    );
  });

  // Review 2026-11-12 #63: a Sicherung reports each entry as it is packed,
  // and Stop reaches the zip stat pass and every entry.
  describe('onEntry and cancellation inside the pack (review 2026-11-12 #63)', () => {
    async function threeEntries(): Promise<Array<{ absolutePath: string; entryName: string }>> {
      const out: Array<{ absolutePath: string; entryName: string }> = [];
      for (let i = 0; i < 3; i++) {
        const f = join(dir, `e${i}.txt`);
        await writeFile(f, `entry ${i}`);
        out.push({ absolutePath: f, entryName: `e${i}.txt` });
      }
      return out;
    }

    it.each(['zip', 'tar.gz'] as const)('%s: onEntry once per entry, in order', async (format) => {
      const entries = await threeEntries();
      const seen: Array<[string, number, number]> = [];
      await packEntries(entries, {
        format,
        outputName: 'out',
        destDir: dest,
        onEntry: (p, index, total) => seen.push([p, index, total]),
      });
      expect(seen).toEqual(entries.map((e, i) => [e.absolutePath, i, 3]));
    });

    it.each(['zip', 'tar.gz'] as const)(
      '%s: a Stop from the first entry ends the pack there',
      async (format) => {
        const entries = await threeEntries();
        const controller = new AbortController();
        let calls = 0;
        await expect(
          packEntries(entries, {
            format,
            outputName: 'out',
            destDir: dest,
            signal: controller.signal,
            onEntry: () => {
              calls++;
              controller.abort();
            },
          }),
        ).rejects.toMatchObject({ code: 'WORKFLOW_ABORTED' });
        expect(calls).toBe(1);
        expect(fs.readdirSync(dest)).toEqual([]);
      },
    );

    it('zip: an aborted signal stops the stat pass before it looks at any file', async () => {
      const controller = new AbortController();
      controller.abort();
      const skipped: string[] = [];
      await expect(
        packEntries([{ absolutePath: join(dir, 'missing.txt'), entryName: 'missing.txt' }], {
          format: 'zip',
          outputName: 'out',
          destDir: dest,
          signal: controller.signal,
          onSkip: (p) => skipped.push(p),
        }),
      ).rejects.toMatchObject({ code: 'WORKFLOW_ABORTED' });
      expect(skipped).toEqual([]);
    });
  });

  // Review 2026-11-12 #12: the archive name is the same every run, and the
  // writer used to truncate the previous archive in place before writing —
  // then delete it on any failure. A cancelled or failed second run left the
  // user with no archive at all.
  describe('a failed pack keeps the previous archive (review 2026-11-12 #12)', () => {
    async function twoFiles(content: string): Promise<string[]> {
      const files = [join(dir, 'a.txt'), join(dir, 'b.txt')];
      await writeFile(files[0] ?? '', `alpha ${content}`);
      await writeFile(files[1] ?? '', `beta ${content}`);
      return files;
    }

    function digest(p: string): string {
      return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    }

    it.each(['zip', 'tar.gz'] as const)(
      'a cancelled run leaves the previous %s archive byte-identical',
      async (format) => {
        const files = await twoFiles('one');
        const archive = await packFiles(files, { format, outputName: 'out', destDir: dest });
        const before = digest(archive);

        const controller = new AbortController();
        controller.abort();
        await expect(
          packFiles(files, { format, outputName: 'out', destDir: dest, signal: controller.signal }),
        ).rejects.toMatchObject({ code: 'WORKFLOW_ABORTED' });

        expect(existsSync(archive)).toBe(true);
        expect(digest(archive)).toBe(before);
        expect(fs.readdirSync(dest)).toEqual([archive.slice(dest.length + 1)]);
      },
    );

    it('a read error mid-archive leaves the previous tar.gz archive byte-identical', async () => {
      const files = await twoFiles('one');
      const archive = await packFiles(files, {
        format: 'tar.gz',
        outputName: 'out',
        destDir: dest,
      });
      const before = digest(archive);

      // Large enough to span several read chunks, so the read fails mid-body.
      const big = join(dir, 'big.bin');
      await writeFile(big, Buffer.alloc(512 * 1024, 7));
      failReadMidBody(big);
      await expect(
        packFiles([...files, big], { format: 'tar.gz', outputName: 'out', destDir: dest }),
      ).rejects.toThrow('simulated mid-read failure');

      expect(digest(archive)).toBe(before);
      expect(fs.readdirSync(dest)).toEqual(['out.tar.gz']);
    });

    it.each(['zip', 'tar.gz'] as const)(
      'a successful run replaces the %s archive and leaves no temp file',
      async (format) => {
        const archive = await packFiles(await twoFiles('one'), {
          format,
          outputName: 'out',
          destDir: dest,
        });
        const first = digest(archive);
        const second = await packFiles(await twoFiles('two, longer'), {
          format,
          outputName: 'out',
          destDir: dest,
        });

        expect(second).toBe(archive);
        expect(digest(archive)).not.toBe(first);
        expect(fs.readdirSync(dest)).toEqual([archive.slice(dest.length + 1)]);
        if (format === 'zip') {
          expect((await readZipEntryNames(archive)).sort()).toEqual(['a.txt', 'b.txt']);
        } else {
          const tar = zlib.gunzipSync(await readFile(archive)).toString('latin1');
          expect(tar).toContain('alpha two, longer');
        }
      },
    );
  });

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

  // ── FUNC-M-07 (b) / review 2026-11-12 #107: TAR files of 8 GiB and more ──
  // The 11-digit octal size field ends at 8 GiB − 1. A tar.gz Sicherung of a
  // folder holding a 10 GB Outlook file or VM disk used to fail every night
  // (PACK_TOO_LARGE). Such sizes are now written in the GNU base-256 form,
  // which GNU tar, bsdtar/libarchive (Windows tar.exe) and 7-Zip all read.
  describe('large-file TAR (FUNC-M-07b, #107)', () => {
    const NINE_GIB = 9 * 1024 * 1024 * 1024;

    it('writes a size of 8 GiB or more as GNU base-256 with a valid checksum', () => {
      const [header] = buildTarHeaderBlocks('big.bin', NINE_GIB, new Date(0));
      expect(header).toBeDefined();
      if (header === undefined) return;
      expect(header[124]).toBe(0x80);
      let size = 0n;
      for (let i = 125; i < 136; i++) size = (size << 8n) | BigInt(header[i] ?? 0);
      expect(size).toBe(BigInt(NINE_GIB));
      // The checksum is over the header with the checksum field as spaces.
      const copy = Buffer.from(header);
      copy.fill(0x20, 148, 156);
      let sum = 0;
      for (const byte of copy) sum += byte;
      expect(parseInt(header.toString('ascii', 148, 154), 8)).toBe(sum);
    });

    it('keeps the octal form below the limit', () => {
      const [header] = buildTarHeaderBlocks('small.bin', 1234, new Date(0));
      expect(header?.toString('ascii', 124, 135)).toBe((1234).toString(8).padStart(11, '0'));
    });

    it('packs a sparse 9 GiB file into tar.gz that tar lists at its real size', async () => {
      const big = join(dir, 'big.bin');
      const handle = await fspNs.open(big, 'w');
      try {
        await handle.truncate(NINE_GIB);
      } finally {
        await handle.close();
      }
      // Skip on filesystems that refused the sparse allocation.
      if ((await stat(big)).size < NINE_GIB) return;
      const after = join(dir, 'after.txt');
      await writeFile(after, 'still aligned');

      const out = await packEntries(
        [
          { absolutePath: big, entryName: 'g/big.bin' },
          { absolutePath: after, entryName: 'g/after.txt' },
        ],
        { format: 'tar.gz', outputName: 'huge', destDir: dest },
      );

      let listing: string;
      try {
        listing = execFileSync('tar', ['-tvzf', out], { encoding: 'utf8' });
      } catch (err) {
        if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return;
        throw err;
      }
      const sizeOf = (name: string): string | undefined =>
        listing
          .split('\n')
          .find((line) => line.endsWith(name))
          ?.split(/\s+/)[2];
      expect(sizeOf('g/big.bin')).toBe(String(NINE_GIB));
      // The entry after it is intact: the body was exactly 9 GiB long.
      expect(sizeOf('g/after.txt')).toBe('13');
      await rm(big, { force: true });
    }, 180_000);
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

    it('refuses a total past the 4 GiB ZIP format limit BEFORE opening a single input', async () => {
      // The writer streams now (CORE-14), so the old 1 GiB MEMORY guard is
      // gone — but the classic ZIP format still cannot address an offset at
      // or beyond 4 GiB. That limit has to be answered from stat sizes before
      // anything is read: discovering it 4 GB into the archive would waste
      // the whole run and leave a half-written file to clean up.
      const MIB = 1024 * 1024;
      const files = [
        await sparse('chunk-a.bin', 1500 * MIB),
        await sparse('chunk-b.bin', 1500 * MIB),
        await sparse('chunk-c.bin', 1500 * MIB),
      ];
      if ((await stat(files[0]!)).size < 1500 * MIB) return; // FS refused sparseness.

      const openSpy = vi.spyOn(fspNs, 'open');

      await expect(
        packEntries(
          files.map((f, i) => ({ absolutePath: f, entryName: `d/chunk-${i}.bin` })),
          { format: 'zip', outputName: 'toobig', destDir: dest },
        ),
      ).rejects.toMatchObject({ code: 'PACK_TOO_LARGE' });

      // The whole point: the guard runs on stat sizes, not on read bytes.
      const openedInputs = openSpy.mock.calls.filter(([p]) => files.includes(String(p)));
      expect(openedInputs).toEqual([]);
      // Nothing half-written left behind either.
      expect(existsSync(join(dest, 'toobig.zip'))).toBe(false);
    });

    it('states the actual total, the limit and the remedy in the message', async () => {
      const MIB = 1024 * 1024;
      const files = [await sparse('m-a.bin', 2600 * MIB), await sparse('m-b.bin', 2000 * MIB)];
      if ((await stat(files[0]!)).size < 2600 * MIB) return;

      await expect(
        packEntries(
          files.map((f, i) => ({ absolutePath: f, entryName: `d/m-${i}.bin` })),
          { format: 'zip', outputName: 'toobig2', destDir: dest },
        ),
        // 4600 MiB = 4.5 GB in the message's own units; the limit is 4.0 GB;
        // and "7z" is the instruction, not just a complaint.
      ).rejects.toThrow(/4\.5 GB.*4\.0 GB.*7z/s);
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

  // ── Security review 2026-11-13 #5: the name never leaves destDir ──────────
  // A workflow stored before the schema refused such names still reaches
  // the writer: it must refuse, and write nothing anywhere.
  describe('archive name escaping the destination', () => {
    for (const format of ['zip', 'tar.gz', 'tar.bz2'] as const) {
      it(`refuses ${format} names with a path in them and writes nothing`, async () => {
        const f = join(dir, 'f.txt');
        await writeFile(f, 'payload');
        for (const outputName of ['../escaped', '..\\escaped', 'sub/x', '..', '', ' ']) {
          await expect(
            packFiles([f], { format, outputName, destDir: dest }),
            JSON.stringify(outputName),
          ).rejects.toMatchObject({ code: 'PACK_NAME_INVALID' });
        }
        const above = (await import('node:fs/promises')).readdir(join(dest, '..'));
        expect((await above).filter((n) => n.startsWith('escaped'))).toEqual([]);
        expect(existsSync(join(dest, 'sub'))).toBe(false);
      });
    }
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

    // Review 2026-11-12 #67: with a listener, a read error mid-body no longer
    // costs the whole archive (a byte-range-locked .accdb failed every
    // nightly tar.gz Sicherung while ZIP skipped just that file). The body is
    // zero-padded to the size the header promised, so every later entry stays
    // aligned, and the entry is REPORTED as incomplete with the read error as
    // its cause. Without a listener it still throws, as above.
    it('with onSkip, pads the failed entry, reports it, and keeps the archive readable', async () => {
      const one = join(dir, 'one.txt');
      const two = join(dir, 'two.txt');
      const big = join(dir, 'big.bin');
      const three = join(dir, 'three.txt');
      await writeFile(one, 'eins');
      await writeFile(two, 'zwei');
      await writeFile(big, Buffer.alloc(256 * 1024, 0x42));
      await writeFile(three, 'drei, das letzte');
      failReadMidBody(big);
      const skipped: Array<{ path: string; err: unknown }> = [];

      const archive = await packEntries(
        [
          { absolutePath: one, entryName: 'one.txt' },
          { absolutePath: two, entryName: 'two.txt' },
          { absolutePath: big, entryName: 'big.bin' },
          { absolutePath: three, entryName: 'three.txt' },
        ],
        {
          format: 'tar.gz',
          outputName: 'locked',
          destDir: dest,
          onSkip: (p, err) => skipped.push({ path: p, err }),
        },
      );

      expect(skipped).toHaveLength(1);
      expect(skipped[0]?.path).toBe(big);
      expect(skipped[0]?.err).toMatchObject({ code: 'PACK_ENTRY_INCOMPLETE' });
      expect(String((skipped[0]?.err as Error).message)).toMatch(/simulated mid-read failure/);
      const entries = readTarGz(await readFile(archive));
      expect(entries.map((e) => e.name)).toEqual(['one.txt', 'two.txt', 'big.bin', 'three.txt']);
      expect(entries[0]?.body.toString()).toBe('eins');
      expect(entries[1]?.body.toString()).toBe('zwei');
      expect(entries[2]?.body.length).toBe(256 * 1024);
      expect(entries[3]?.body.toString()).toBe('drei, das letzte');
    });

    // Review of fix run 4: a byte-range-locked multi-GB .pst fails at byte
    // 0; the padding then was ONE Buffer.alloc of the whole file size — an
    // OOM kill (or RangeError) in the middle of a Sicherung. It is written
    // in bounded chunks with backpressure now.
    it('pads a read that fails at offset 0 in bounded chunks', async () => {
      const big = join(dir, 'locked.pst');
      await writeFile(big, Buffer.alloc(1024 * 1024, 0x46));
      const original = fs.createReadStream;
      vi.spyOn(fs, 'createReadStream').mockImplementation((p, opts) => {
        const stream = original(p, opts);
        if (String(p) === big) {
          stream.pause();
          process.nextTick(() => stream.destroy(new Error('byte-range lock')));
        }
        return stream;
      });
      const allocSizes: number[] = [];
      const alloc = Buffer.alloc.bind(Buffer);
      vi.spyOn(Buffer, 'alloc').mockImplementation(((size: number, ...rest: unknown[]) => {
        allocSizes.push(size);
        return (alloc as (...a: unknown[]) => Buffer)(size, ...rest);
      }) as typeof Buffer.alloc);
      const skipped: string[] = [];
      const archive = await packEntries([{ absolutePath: big, entryName: 'locked.pst' }], {
        format: 'tar.gz',
        outputName: 'padded',
        destDir: dest,
        onSkip: (p) => skipped.push(p),
      });
      vi.mocked(Buffer.alloc).mockRestore();
      expect(skipped).toEqual([big]);
      expect(Math.max(...allocSizes)).toBeLessThanOrEqual(64 * 1024);
      const entries = readTarGz(await readFile(archive));
      expect(entries[0]?.body.length).toBe(1024 * 1024);
      expect(entries[0]?.body.every((b) => b === 0)).toBe(true);
    });

    it('a read error in the LAST entry still ends the archive properly', async () => {
      const one = join(dir, 'one.txt');
      const big = join(dir, 'big-last.bin');
      await writeFile(one, 'eins');
      await writeFile(big, Buffer.alloc(256 * 1024, 0x44));
      failReadMidBody(big);
      const skipped: string[] = [];
      const archive = await packEntries(
        [
          { absolutePath: one, entryName: 'one.txt' },
          { absolutePath: big, entryName: 'big-last.bin' },
        ],
        { format: 'tar.gz', outputName: 'last', destDir: dest, onSkip: (p) => skipped.push(p) },
      );
      expect(skipped).toEqual([big]);
      const raw = zlib.gunzipSync(await readFile(archive));
      expect(raw.length % 512).toBe(0);
      expect(raw.subarray(raw.length - 1024).every((b) => b === 0)).toBe(true);
      expect(readTarGz(await readFile(archive)).map((e) => e.name)).toEqual([
        'one.txt',
        'big-last.bin',
      ]);
    });

    it('an abort during a body read still stops the pack and leaves no temp file', async () => {
      const big = join(dir, 'big-abort.bin');
      await writeFile(big, Buffer.alloc(512 * 1024, 0x45));
      const controller = new AbortController();
      const original = fs.createReadStream;
      vi.spyOn(fs, 'createReadStream').mockImplementation((p, opts) => {
        const stream = original(p, opts);
        if (String(p) === big) stream.once('data', () => controller.abort());
        return stream;
      });
      await expect(
        packEntries([{ absolutePath: big, entryName: 'big.bin' }], {
          format: 'tar.gz',
          outputName: 'aborted',
          destDir: dest,
          onSkip: () => undefined,
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ code: 'WORKFLOW_ABORTED' });
      expect(fs.readdirSync(dest)).toEqual([]);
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

// ── Streaming ZIP writer, file changes during the read, locked inputs ───────
// CORE-5 / CORE-6 / CORE-13 / CORE-14 / CORE-26.

interface ZipCentralEntry {
  name: string;
  flags: number;
  localFlags: number;
  crc: number;
  size: number;
  data: Buffer;
}

/**
 * A strict reader for what this writer emits (stored entries only): walks the
 * END of central directory record, then every central header, then follows
 * each one's offset to its local header and data. Unlike the naive scanner
 * above it fails on a misplaced offset instead of finding a signature
 * somewhere.
 */
async function parseZip(archivePath: string): Promise<ZipCentralEntry[]> {
  const buf = await readFile(archivePath);
  const eocd = buf.length - 22;
  if (buf.readUInt32LE(eocd) !== 0x06054b50) throw new Error('no EOCD at the end');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out: ZipCentralEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`bad central header ${i}`);
    const flags = buf.readUInt16LE(p + 8);
    const crc = buf.readUInt32LE(p + 16);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`bad local header ${name}`);
    const localFlags = buf.readUInt16LE(localOffset + 6);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const data = buf.subarray(dataStart, dataStart + size);
    out.push({ name, flags, localFlags, crc, size, data });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** Python's zipfile as an independent reader, when the host has one. */
function pythonZipCheck(archivePath: string): { bad: string | null; names: string[] } | null {
  try {
    const out = execFileSync(
      'python3',
      [
        '-c',
        'import zipfile,sys,json; z=zipfile.ZipFile(sys.argv[1]); ' +
          'print(json.dumps({"bad": z.testzip(), "names": z.namelist()}))',
        archivePath,
      ],
      { encoding: 'utf8' },
    );
    return JSON.parse(out) as { bad: string | null; names: string[] };
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/** List + extract a tar.gz with the system tar; null when there is none. */
function systemTarExtract(archivePath: string, into: string): boolean {
  try {
    execFileSync('tar', ['-xzf', archivePath, '-C', into]);
    return true;
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * Make `fsp.open(target)` hand back a handle whose `stat()` reports `size`
 * instead of the real one — the same view a writer has when the file grows
 * or shrinks between the moment it is measured and the moment it is read.
 */
function misreportSize(target: string, size: number): void {
  const realOpen = fspNs.open.bind(fspNs);
  vi.spyOn(fspNs, 'open').mockImplementation(async (p, flags, mode) => {
    const handle = await realOpen(p, flags, mode);
    if (String(p) === target) {
      const realStat = handle.stat.bind(handle);
      Object.defineProperty(handle, 'stat', {
        value: async () => {
          const s = await realStat();
          return Object.assign(Object.create(Object.getPrototypeOf(s) as object) as fs.Stats, s, {
            size,
          });
        },
      });
    }
    return handle;
  });
}

/** Make opening `target` fail like a file another process holds locked. */
function lockForRead(target: string): void {
  const realOpen = fspNs.open.bind(fspNs);
  vi.spyOn(fspNs, 'open').mockImplementation(async (p, flags, mode) => {
    if (String(p) === target) {
      throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${target}'`), {
        code: 'EBUSY',
      });
    }
    return realOpen(p, flags, mode);
  });
}

describe('streaming archive writers (CORE-5/6/13/14/26)', () => {
  let dir: string;
  let dest: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'syncvault-pack-stream-'));
    dest = join(dir, 'dest');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  describe('ZIP UTF-8 names (CORE-13)', () => {
    it('sets the language-encoding flag (bit 11) in BOTH headers so readers decode UTF-8', async () => {
      const f = join(dir, 'umlaut.txt');
      await writeFile(f, 'inhalt');
      const name = 'Übersicht/日本語 Ärger.txt';

      const out = await packEntries([{ absolutePath: f, entryName: name }], {
        format: 'zip',
        outputName: 'utf8',
        destDir: dest,
      });

      const [entry] = await parseZip(out);
      expect(entry?.name).toBe(name);
      expect((entry?.flags ?? 0) & 0x0800).toBe(0x0800);
      expect((entry?.localFlags ?? 0) & 0x0800).toBe(0x0800);
      // Without the flag an independent reader decodes the name as CP437.
      const py = pythonZipCheck(out);
      if (py) expect(py.names).toEqual([name]);
    });
  });

  describe('ZIP streaming + CRC (CORE-14)', () => {
    it('streams a multi-chunk file with a correct CRC and never buffers it whole', async () => {
      const f = join(dir, 'big.bin');
      // Several read chunks, with content that differs per chunk so an
      // out-of-order or repeated chunk changes the CRC.
      const body = Buffer.alloc(700 * 1024);
      for (let i = 0; i < body.length; i++) body[i] = (i * 31 + (i >> 10)) & 0xff;
      await writeFile(f, body);
      const readFileSpy = vi.spyOn(fspNs, 'readFile');

      const out = await packEntries([{ absolutePath: f, entryName: 'd/big.bin' }], {
        format: 'zip',
        outputName: 'streamed',
        destDir: dest,
      });

      expect(readFileSpy).not.toHaveBeenCalled();
      const [entry] = await parseZip(out);
      expect(entry?.size).toBe(body.length);
      expect(entry?.crc).toBe(zlib.crc32(body));
      expect(entry?.data.equals(body)).toBe(true);
      const py = pythonZipCheck(out);
      if (py) expect(py.bad).toBeNull();
    });

    // A crash mid-pack leaves the temp in the user's destination. It must
    // have the executor temp shape, so the scanner hides it and the sweep
    // collects it — `.tmp-<uuid>` was neither.
    it('builds the archive in a temp file of the executor temp shape', async () => {
      const f = join(dir, 'a.txt');
      await writeFile(f, 'x');
      const opened: string[] = [];
      const realOpen = fspNs.open.bind(fspNs);
      vi.spyOn(fspNs, 'open').mockImplementation(async (p, flags, mode) => {
        opened.push(String(p));
        return realOpen(p, flags, mode);
      });

      await packEntries([{ absolutePath: f, entryName: 'a.txt' }], {
        format: 'zip',
        outputName: 'shape',
        destDir: dest,
      });

      const final = join(dest, 'shape.zip');
      const temps = opened.filter((p) => p.startsWith(final) && p !== final);
      expect(temps.length).toBeGreaterThan(0);
      for (const t of temps) expect(isExecutorTempName(t)).toBe(true);
    });

    it('removes the half-written archive when the writer fails', async () => {
      const f = join(dir, 'a.txt');
      await writeFile(f, 'x');
      const realOpen = fspNs.open.bind(fspNs);
      vi.spyOn(fspNs, 'open').mockImplementation(async (p, flags, mode) => {
        const handle = await realOpen(p, flags, mode);
        // The archive is built in `broken.zip.svtmp-<uuid>` (review 2026-11-12 #12).
        if (String(p).includes('broken.zip')) {
          Object.defineProperty(handle, 'write', {
            value: async () => {
              throw Object.assign(new Error('ENOSPC: no space left on device'), {
                code: 'ENOSPC',
              });
            },
          });
        }
        return handle;
      });

      await expect(
        packEntries([{ absolutePath: f, entryName: 'a.txt' }], {
          format: 'zip',
          outputName: 'broken',
          destDir: dest,
        }),
      ).rejects.toThrow(/ENOSPC/);
      expect(existsSync(join(dest, 'broken.zip'))).toBe(false);
      // Neither the archive nor its temp file.
      expect(fs.readdirSync(dest)).toEqual([]);
    });
  });

  describe('file size changes between measuring and reading (CORE-5)', () => {
    it('ZIP: records the bytes actually read, not the earlier stat size', async () => {
      const grower = join(dir, 'grower.log');
      const after = join(dir, 'after.txt');
      const content = 'twenty-six bytes of log..\n';
      await writeFile(grower, content);
      await writeFile(after, 'next entry');
      // The stat pass sees a file of 4 bytes; by the time it is read it has
      // grown to its full length.
      const realStat = fspNs.stat.bind(fspNs);
      vi.spyOn(fspNs, 'stat').mockImplementation(async (p) => {
        const s = await realStat(p);
        if (String(p) === grower) Object.defineProperty(s, 'size', { value: 4 });
        return s;
      });

      const out = await packEntries(
        [
          { absolutePath: grower, entryName: 'a/grower.log' },
          { absolutePath: after, entryName: 'a/after.txt' },
        ],
        { format: 'zip', outputName: 'grew', destDir: dest },
      );

      const entries = await parseZip(out);
      expect(entries.map((e) => e.name)).toEqual(['a/grower.log', 'a/after.txt']);
      expect(entries[0]?.data.toString()).toBe(content);
      expect(entries[0]?.crc).toBe(zlib.crc32(Buffer.from(content)));
      expect(entries[1]?.data.toString()).toBe('next entry');
      const py = pythonZipCheck(out);
      if (py) expect(py.bad).toBeNull();
    });

    // Review 2026-11-12 #35: the caller (a Sicherung) already measured every
    // input. With `knownSizes` the zip writer does not stat them again; the
    // bytes really read stay the authority for the headers and the limits.
    it('ZIP with knownSizes: no second stat, sizes from the real bytes', async () => {
      const grower = join(dir, 'known.log');
      const after = join(dir, 'known-after.txt');
      const content = 'measured as zero, really longer\n';
      await writeFile(grower, content);
      await writeFile(after, 'next entry');
      const statSpy = vi.spyOn(fspNs, 'stat');

      const out = await packEntries(
        [
          { absolutePath: grower, entryName: 'a/known.log' },
          { absolutePath: after, entryName: 'a/known-after.txt' },
        ],
        {
          format: 'zip',
          outputName: 'known',
          destDir: dest,
          knownSizes: new Map([
            [grower, 0],
            [after, 10],
          ]),
        },
      );

      expect(statSpy.mock.calls.filter(([p]) => p === grower || p === after)).toEqual([]);
      const entries = await parseZip(out);
      expect(entries.map((e) => e.name)).toEqual(['a/known.log', 'a/known-after.txt']);
      expect(entries[0]?.data.toString()).toBe(content);
      expect(entries[1]?.data.toString()).toBe('next entry');
    });

    it('ZIP with knownSizes: a size beyond the limit is still refused before writing', async () => {
      const f = join(dir, 'huge.bin');
      await writeFile(f, 'small on disk');
      await expect(
        packEntries([{ absolutePath: f, entryName: 'huge.bin' }], {
          format: 'zip',
          outputName: 'huge',
          destDir: dest,
          knownSizes: new Map([[f, 5 * 1024 * 1024 * 1024]]),
        }),
      ).rejects.toMatchObject({ code: 'PACK_TOO_LARGE' });
    });

    it('TAR: a file that GREW is archived at the measured size and the archive stays aligned', async () => {
      const grower = join(dir, 'grower.log');
      const after = join(dir, 'after.txt');
      await writeFile(grower, '0123456789ABCDEF');
      await writeFile(after, 'still aligned');
      misreportSize(grower, 10);

      const out = await packEntries(
        [
          { absolutePath: grower, entryName: 'a/grower.log' },
          { absolutePath: after, entryName: 'a/after.txt' },
        ],
        { format: 'tar.gz', outputName: 'grewtar', destDir: dest },
      );

      const into = join(dir, 'x');
      await mkdir(into);
      if (!systemTarExtract(out, into)) return;
      // Exactly the bytes the header promised — a consistent snapshot of the
      // file as it was measured — and the next entry is intact.
      expect(await readFile(join(into, 'a', 'grower.log'), 'utf8')).toBe('0123456789');
      expect(await readFile(join(into, 'a', 'after.txt'), 'utf8')).toBe('still aligned');
    });

    it('TAR: a file that SHRANK is reported per file and the rest of the archive stays readable', async () => {
      const shrinker = join(dir, 'shrinker.bin');
      const after = join(dir, 'after.txt');
      await writeFile(shrinker, 'short');
      await writeFile(after, 'after the short one');
      misreportSize(shrinker, 2000);
      const skipped: Array<{ path: string; err: unknown }> = [];

      const out = await packEntries(
        [
          { absolutePath: shrinker, entryName: 'a/shrinker.bin' },
          { absolutePath: after, entryName: 'a/after.txt' },
        ],
        {
          format: 'tar.gz',
          outputName: 'shranktar',
          destDir: dest,
          onSkip: (p, err) => skipped.push({ path: p, err }),
        },
      );

      expect(skipped.map((s) => s.path)).toEqual([shrinker]);
      expect(skipped[0]?.err).toMatchObject({ code: 'PACK_ENTRY_INCOMPLETE' });
      const into = join(dir, 'y');
      await mkdir(into);
      if (!systemTarExtract(out, into)) return;
      expect(await readFile(join(into, 'a', 'after.txt'), 'utf8')).toBe('after the short one');
    });

    it('TAR: a SHRUNK file without an onSkip hook fails loudly instead of hiding the gap', async () => {
      const shrinker = join(dir, 'shrinker2.bin');
      await writeFile(shrinker, 'short');
      misreportSize(shrinker, 2000);

      await expect(
        packFiles([shrinker], { format: 'tar.gz', outputName: 'shrank2', destDir: dest }),
      ).rejects.toMatchObject({ code: 'PACK_ENTRY_INCOMPLETE' });
      expect(existsSync(join(dest, 'shrank2.tar.gz'))).toBe(false);
    });
  });

  describe('locked inputs (CORE-6)', () => {
    for (const format of ['zip', 'tar.gz'] as const) {
      it(`${format}: a file that cannot be OPENED is skipped per file, the rest is archived`, async () => {
        const locked = join(dir, 'locked.pst');
        const good = join(dir, 'good.txt');
        await writeFile(locked, 'outlook holds this');
        await writeFile(good, 'readable');
        lockForRead(locked);
        const skipped: Array<{ path: string; err: unknown }> = [];

        const out = await packEntries(
          [
            { absolutePath: locked, entryName: 'a/locked.pst' },
            { absolutePath: good, entryName: 'a/good.txt' },
          ],
          {
            format,
            outputName: `locked-${format}`,
            destDir: dest,
            onSkip: (p, err) => skipped.push({ path: p, err }),
          },
        );

        expect(skipped.map((s) => s.path)).toEqual([locked]);
        expect(skipped[0]?.err).toMatchObject({ code: 'EBUSY' });
        if (format === 'zip') {
          expect((await parseZip(out)).map((e) => e.name)).toEqual(['a/good.txt']);
        } else {
          const into = join(dir, `t-${format}`);
          await mkdir(into);
          if (!systemTarExtract(out, into)) return;
          expect(existsSync(join(into, 'a', 'locked.pst'))).toBe(false);
          expect(await readFile(join(into, 'a', 'good.txt'), 'utf8')).toBe('readable');
        }
      });
    }

    it('zip: a read that fails MID-entry drops just that entry, cleanly', async () => {
      const flaky = join(dir, 'flaky.bin');
      const good = join(dir, 'good.txt');
      await writeFile(flaky, Buffer.alloc(300 * 1024, 0x61));
      await writeFile(good, 'survivor');
      const realOpen = fspNs.open.bind(fspNs);
      vi.spyOn(fspNs, 'open').mockImplementation(async (p, flags, mode) => {
        const handle = await realOpen(p, flags, mode);
        if (String(p) === flaky) {
          const realRead = handle.read.bind(handle);
          let calls = 0;
          Object.defineProperty(handle, 'read', {
            value: async (...args: Parameters<typeof realRead>) => {
              calls += 1;
              if (calls > 1) {
                throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
              }
              return realRead(...args);
            },
          });
        }
        return handle;
      });
      const skipped: string[] = [];

      const out = await packEntries(
        [
          { absolutePath: flaky, entryName: 'a/flaky.bin' },
          { absolutePath: good, entryName: 'a/good.txt' },
        ],
        { format: 'zip', outputName: 'midread', destDir: dest, onSkip: (p) => skipped.push(p) },
      );

      expect(skipped).toEqual([flaky]);
      const entries = await parseZip(out);
      expect(entries.map((e) => e.name)).toEqual(['a/good.txt']);
      expect(entries[0]?.data.toString()).toBe('survivor');
      const py = pythonZipCheck(out);
      if (py) expect(py.bad).toBeNull();
    });
  });

  describe('ZIP entry-count limit (CORE-26)', () => {
    it('refuses more than 65 535 entries with a coded error instead of a RangeError', async () => {
      const f = join(dir, 'tiny.txt');
      await writeFile(f, 't');
      const entries = Array.from({ length: 65_536 }, (_, i) => ({
        absolutePath: f,
        entryName: `d/${i}.txt`,
      }));

      await expect(
        packEntries(entries, { format: 'zip', outputName: 'many', destDir: dest }),
      ).rejects.toMatchObject({ code: 'PACK_TOO_MANY_ENTRIES' });
      expect(existsSync(join(dest, 'many.zip'))).toBe(false);
    }, 60_000);
  });
});
