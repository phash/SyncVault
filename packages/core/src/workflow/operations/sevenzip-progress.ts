// ---------------------------------------------------------------------------
// SyncVault — 7-Zip progress (`-bsp1`) parser
// ---------------------------------------------------------------------------
// With `-bsp1` 7-Zip writes its progress line to stdout even into a pipe, and
// "updates" it the way a terminal would: it prints a frame, backspaces over
// it, blanks it with spaces, backspaces again and prints the next one. A
// frame, verified byte for byte against 7-Zip 26.04 (Linux x64):
//
//     "  0% + src/f1.bin"      — percent, operation, current entry
//     " 41% 16 + src/f24.bin"  — percent, files done, operation, entry
//
// Pure and synchronous: `appendGroupToArchive` feeds it what it reads; this
// module only turns text into numbers. The Windows `7za` 26.02 output is
// re-checked in the VM gate.
// ---------------------------------------------------------------------------

/** One progress frame. */
export interface SevenZipProgress {
  /** 0–100, as 7-Zip printed it for this invocation. */
  percent: number;
  /** Files finished so far in this invocation, when 7-Zip printed the count. */
  filesDone?: number;
  /** The entry 7-Zip is working on, as named inside the archive. */
  current?: string;
}

/**
 * `<percent>% [<files done>] <op> <entry>`; op is `+` (add), `U` (update) or
 * `=` (copy within the archive). Fragments without an op — the bare `  0%`
 * before the first file, the `100% 4  : 0% : … temporary archive moving …`
 * printed while renaming — name no entry and are skipped.
 */
const FRAME = /^\s*(\d{1,3})%(?:\s+(\d+))?\s+[+U=]\s+(.*)$/;

/** Longest unterminated tail kept between two reads; anything longer is not a frame. */
export const MAX_PENDING_FRAME_CHARS = 4096;

/** Every progress frame in `chunk`, in order. Text that is not a frame is ignored. */
export function parseSevenZipProgress(chunk: string): SevenZipProgress[] {
  const frames: SevenZipProgress[] = [];
  for (const fragment of chunk.split(/[\b\r\n]+/)) {
    const match = fragment.trimEnd().match(FRAME);
    if (match === null) continue;
    const percent = Math.min(100, Number(match[1]));
    const filesDone = match[2] === undefined ? undefined : Number(match[2]);
    const current = match[3]?.trim() ?? '';
    frames.push({
      percent,
      ...(filesDone === undefined ? {} : { filesDone }),
      ...(current === '' ? {} : { current }),
    });
  }
  return frames;
}

/**
 * Split a read buffer into the part whose frames are complete and the
 * unterminated rest. A frame is complete once the `\b`, `\r` or `\n` after it
 * has arrived; a stdout chunk can end in the middle of one, and parsing the
 * half would report a truncated entry name — or `5%` for `45%`.
 */
export function takeCompleteFrames(buffer: string): { complete: string; rest: string } {
  let cut = -1;
  for (let i = buffer.length - 1; i >= 0; i--) {
    const ch = buffer[i];
    if (ch === '\b' || ch === '\r' || ch === '\n') {
      cut = i;
      break;
    }
  }
  const rest = buffer.slice(cut + 1);
  return {
    complete: buffer.slice(0, cut + 1),
    // Bounded: a long run with no terminator is banner or summary text, never
    // a frame — keeping it would grow without limit.
    rest: rest.length > MAX_PENDING_FRAME_CHARS ? '' : rest,
  };
}

/**
 * 7-Zip's text with the progress frames taken out, for messages a person
 * reads (the CORE-6 warning). Each line keeps only what follows its last
 * backspace (or carriage return, which 7za on Windows may use to separate
 * frames) — frames are always erased that way — and a line that held
 * nothing but frames is dropped.
 */
export function stripSevenZipProgress(text: string): string {
  const kept: string[] = [];
  for (const line of text.split('\n')) {
    const body = line.endsWith('\r') ? line.slice(0, -1) : line;
    const cut = Math.max(body.lastIndexOf('\b'), body.lastIndexOf('\r'));
    if (cut === -1) {
      kept.push(line);
      continue;
    }
    const after = body.slice(cut + 1);
    if (after.trim() !== '') kept.push(after);
  }
  return kept.join('\n');
}

/**
 * Whole-step percent for one group's 7-Zip percent.
 *
 * Each source group is one `7za a` invocation appending to the same archive,
 * and for an APPEND 7-Zip's percent already counts the data the archive holds
 * (measured: the second invocation of a 120 MB + 12 MB backup starts at 92 %).
 * So the group's percent is a fraction of everything packed THROUGH this
 * group: `percent × cumulativeWeight / totalWeight`. The first group then
 * ends at its own share and the next one continues from there, with no jump.
 * Floored, so 100 is only ever reached by the last group.
 */
export function overallSevenZipPercent(
  groupPercent: number,
  cumulativeWeight: number,
  totalWeight: number,
): number {
  const percent = Math.min(100, Math.max(0, groupPercent));
  if (!(totalWeight > 0)) return Math.floor(percent);
  const share = Math.min(1, Math.max(0, cumulativeWeight / totalWeight));
  return Math.floor(percent * share);
}
