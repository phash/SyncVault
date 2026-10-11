// ---------------------------------------------------------------------------
// SyncVault — 7-Zip -bsp1 progress parser tests
// ---------------------------------------------------------------------------
// The fixtures are REAL 7-Zip output: `7z a -t7z -mx=5 -scsUTF-8 -bsp1 -y
// out.7z @list.txt`, 7-Zip 26.04 (x64), Linux, 2026-10-11, stdout to a pipe.
// 7-Zip "updates" its progress line like a terminal: it prints a frame,
// backspaces over it, blanks it with spaces and backspaces again. `frame()`
// below reproduces that exactly — the three strings were compared byte for
// byte against the captured stdout. The Windows `7za` 26.02 build is
// re-checked in the VM gate.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import {
  MAX_PENDING_FRAME_CHARS,
  overallSevenZipPercent,
  parseSevenZipProgress,
  stripSevenZipProgress,
  takeCompleteFrames,
} from './sevenzip-progress.js';
import { parseSevenZipSkipped } from './sevenzip.js';

const erase = (n: number): string => '\b'.repeat(n) + ' '.repeat(n) + '\b'.repeat(n);
const frame = (text: string): string => text + erase(text.length);

const BANNER =
  '\n7-Zip 26.04 (x64) : Copyright (c) 1999-2026 Igor Pavlov : 2026-10-05\n' +
  ' 64-bit locale=de_DE.UTF-8 Threads:16 OPEN_MAX:1048576, ASM\n\n';

/** 40 random 3 MB files into a NEW archive — every frame 7-Zip printed, in order. */
const FORTY_FILE_FRAMES = [
  '  0%',
  '  0% + src/f1.bin',
  '  3% 1 + src/f10.bin',
  '  6% 3 + src/f12.bin',
  '  9% 4 + src/f13.bin',
  ' 12% 5 + src/f14.bin',
  ' 15% 6 + src/f15.bin',
  ' 17% 7 + src/f16.bin',
  ' 20% 8 + src/f17.bin',
  ' 21% 8 + src/f17.bin',
  ' 24% 9 + src/f18.bin',
  ' 25% 10 + src/f19.bin',
  ' 27% 11 + src/f2.bin',
  ' 29% 12 + src/f20.bin',
  ' 31% 12 + src/f20.bin',
  ' 34% 13 + src/f21.bin',
  ' 36% 14 + src/f22.bin',
  ' 38% 15 + src/f23.bin',
  ' 39% 15 + src/f23.bin',
  ' 41% 16 + src/f24.bin',
  ' 43% 17 + src/f25.bin',
  ' 45% 18 + src/f26.bin',
  ' 47% 18 + src/f26.bin',
  ' 49% 19 + src/f27.bin',
  ' 51% 20 + src/f28.bin',
  ' 53% 21 + src/f29.bin',
  ' 55% 22 + src/f3.bin',
  ' 57% 23 + src/f30.bin',
  ' 59% 23 + src/f30.bin',
  ' 61% 24 + src/f31.bin',
  ' 63% 25 + src/f32.bin',
  ' 65% 26 + src/f33.bin',
  ' 67% 27 + src/f34.bin',
  ' 70% 28 + src/f35.bin',
  ' 72% 28 + src/f35.bin',
  ' 74% 29 + src/f36.bin',
  ' 76% 30 + src/f37.bin',
  ' 78% 31 + src/f38.bin',
  ' 80% 32 + src/f39.bin',
  ' 82% 33 + src/f4.bin',
  ' 84% 34 + src/f40.bin',
  ' 87% 34 + src/f40.bin',
  ' 89% 35 + src/f5.bin',
  ' 91% 36 + src/f6.bin',
  ' 93% 37 + src/f7.bin',
  ' 95% 38 + src/f8.bin',
  ' 97% 39 + src/f9.bin',
  ' 99% 39 + src/f9.bin',
];

const NEW_ARCHIVE_STDOUT =
  BANNER +
  'Scanning the drive:\n' +
  frame('  0M Scan ') +
  '40 files, 120000000 bytes (115 MiB)\n\nCreating archive: out.7z\n\n' +
  'Add new data to archive: 40 files, 120000000 bytes (115 MiB)\n\n' +
  FORTY_FILE_FRAMES.map(frame).join('') +
  '\nFiles read from disk: 40\nArchive size: 120008015 bytes (115 MiB)\nEverything is Ok\n';

/** 4 more files APPENDED to that archive: 7-Zip's percent already counts the 120 MB inside. */
const APPEND_STDOUT =
  BANNER +
  'Open archive: out.7z\n--\nPath = out.7z\nType = 7z\nPhysical Size = 120008015\n' +
  'Headers Size = 586\nMethod = LZMA2:25\nSolid = +\nBlocks = 1\n\n' +
  'Scanning the drive:\n' +
  frame('  0M Scan ') +
  '4 files, 12000000 bytes (12 MiB)\n\nUpdating archive: out.7z\n\n' +
  'Keep old data in archive: 40 files, 120000000 bytes (115 MiB)\n' +
  'Add new data to archive: 4 files, 12000000 bytes (12 MiB)\n\n' +
  ['  0%', ' 92% + src2/g1.bin', ' 94% 2 + src2/g3.bin', ' 97% 3 + src2/g4.bin']
    .map(frame)
    .join('') +
  '\nFiles read from disk: 4\nArchive size: 132008809 bytes (126 MiB)\n' +
  frame('100% 4  : 0% : 0 MiB / 126 MiB : temporary archive moving ...') +
  'Everything is Ok\n';

/** Exit 1: one listed file missing, one unreadable (chmod 000). */
const WARNING_STDOUT =
  BANNER +
  'Scanning the drive:\n' +
  frame('  0M Scan ') +
  '4 files, 6000003 bytes (5860 KiB)\n\nCreating archive: out.7z\n\n' +
  'Add new data to archive: 4 files, 6000003 bytes (5860 KiB)\n\n' +
  ['  0%', ' 64% 2 + src/f3.bin', ' 81% 4 + src/locked.txt'].map(frame).join('') +
  '\nFiles read from disk: 3\nArchive size: 6000571 bytes (5860 KiB)\n\n' +
  'Scan WARNINGS for files and folders:\n\n' +
  'src/missing.txt : errno=2 : Datei oder Verzeichnis nicht gefunden\n' +
  '----------------\nScan WARNINGS: 1\n\nWARNINGS for files:\n\n' +
  'src/locked.txt : errno=13 : Keine Berechtigung\n' +
  '----------------\nWARNING: Cannot open 1 file\n';

describe('parseSevenZipProgress', () => {
  it('reads every frame of a new archive, in order, and nothing else', () => {
    const frames = parseSevenZipProgress(NEW_ARCHIVE_STDOUT);
    // 48 frames minus the bare "  0%" before the first file.
    expect(frames).toHaveLength(47);
    expect(frames[0]).toEqual({ percent: 0, current: 'src/f1.bin' });
    expect(frames[1]).toEqual({ percent: 3, filesDone: 1, current: 'src/f10.bin' });
    expect(frames.at(-1)).toEqual({ percent: 99, filesDone: 39, current: 'src/f9.bin' });
    const percents = frames.map((f) => f.percent);
    expect([...percents].sort((a, b) => a - b)).toEqual(percents);
  });

  it.each([
    ['  1% + src/f1.bin', { percent: 1, current: 'src/f1.bin' }],
    [' 41% 16 + src/f24.bin', { percent: 41, filesDone: 16, current: 'src/f24.bin' }],
    ['100% 40 + src/f9.bin', { percent: 100, filesDone: 40, current: 'src/f9.bin' }],
  ])('reads the frame %j', (text, expected) => {
    expect(parseSevenZipProgress(frame(text))).toEqual([expected]);
  });

  it('skips the banner, the scan counter, the bare 0 % and the rename frame of an append', () => {
    expect(parseSevenZipProgress(APPEND_STDOUT)).toEqual([
      { percent: 92, current: 'src2/g1.bin' },
      { percent: 94, filesDone: 2, current: 'src2/g3.bin' },
      { percent: 97, filesDone: 3, current: 'src2/g4.bin' },
    ]);
  });

  it('keeps a name with spaces and umlauts whole', () => {
    expect(parseSevenZipProgress(frame(' 12% 3 + daten/Rechnung März 2026.pdf'))).toEqual([
      { percent: 12, filesDone: 3, current: 'daten/Rechnung März 2026.pdf' },
    ]);
  });

  it('accepts the update (U) and copy (=) operations', () => {
    expect(parseSevenZipProgress(frame(' 50% 1 U a.txt') + frame(' 60% 2 = b.txt'))).toEqual([
      { percent: 50, filesDone: 1, current: 'a.txt' },
      { percent: 60, filesDone: 2, current: 'b.txt' },
    ]);
  });

  it('reads Windows separators and CRLF line ends', () => {
    expect(parseSevenZipProgress(`${frame(' 10% 1 + daten\\rechnung.pdf')}\r\n`)).toEqual([
      { percent: 10, filesDone: 1, current: 'daten\\rechnung.pdf' },
    ]);
  });
});

describe('takeCompleteFrames', () => {
  it('holds back a frame cut in half until its terminator arrives', () => {
    const whole = frame(' 41% 16 + src/f24.bin');
    const first = takeCompleteFrames(whole.slice(0, 8));
    expect(first).toEqual({ complete: '', rest: ' 41% 16 ' });
    const second = takeCompleteFrames(first.rest + whole.slice(8));
    expect(parseSevenZipProgress(second.complete)).toEqual([
      { percent: 41, filesDone: 16, current: 'src/f24.bin' },
    ]);
    expect(second.rest).toBe('');
  });

  it('yields exactly the same frames whatever the chunk boundaries', () => {
    const streamed = [];
    let pending = '';
    for (let i = 0; i < NEW_ARCHIVE_STDOUT.length; i += 7) {
      const { complete, rest } = takeCompleteFrames(pending + NEW_ARCHIVE_STDOUT.slice(i, i + 7));
      pending = rest;
      streamed.push(...parseSevenZipProgress(complete));
    }
    expect(streamed).toEqual(parseSevenZipProgress(NEW_ARCHIVE_STDOUT));
  });

  it('drops an unterminated tail that is too long to be a frame', () => {
    expect(takeCompleteFrames('x'.repeat(MAX_PENDING_FRAME_CHARS + 1))).toEqual({
      complete: '',
      rest: '',
    });
  });
});

describe('stripSevenZipProgress', () => {
  it('leaves readable warning text with every skipped path still recognisable', () => {
    const text = stripSevenZipProgress(WARNING_STDOUT);
    expect(text).not.toContain('\b');
    expect(text).toContain('4 files, 6000003 bytes (5860 KiB)');
    expect(text).toContain('src/locked.txt : errno=13 : Keine Berechtigung');
    expect(parseSevenZipSkipped(text, ['src/f1.bin', 'src/locked.txt', 'src/missing.txt'])).toEqual(
      ['src/locked.txt', 'src/missing.txt'],
    );
  });
});

describe('overallSevenZipPercent', () => {
  it('scales the first group by its share of the bytes', () => {
    expect(overallSevenZipPercent(50, 120, 132)).toBe(45);
    expect(overallSevenZipPercent(100, 8, 32)).toBe(25);
  });

  it('continues an append where the previous group ended (7-Zip counts the kept data)', () => {
    const endOfFirst = overallSevenZipPercent(99, 120, 132);
    const startOfAppend = overallSevenZipPercent(92, 132, 132);
    expect(endOfFirst).toBe(90);
    expect(startOfAppend).toBe(92);
    expect(startOfAppend).toBeGreaterThanOrEqual(endOfFirst);
  });

  it('clamps out-of-range input and survives a zero total', () => {
    expect(overallSevenZipPercent(120, 1, 1)).toBe(100);
    expect(overallSevenZipPercent(-5, 1, 1)).toBe(0);
    expect(overallSevenZipPercent(37.9, 0, 0)).toBe(37);
  });
});
