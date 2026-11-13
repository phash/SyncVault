// ---------------------------------------------------------------------------
// SyncVault — startup diagnostics
// ---------------------------------------------------------------------------
// The embedded service runs in the Electron main process. Anything synchronous
// during its start (module evaluation under an on-access virus scanner,
// realpath on a sleeping network drive, SQLite) freezes every IPC call and
// makes the whole UI feel dead. These helpers write phase durations and
// main-thread stalls to app-*.log so a field report can be answered from the
// log instead of guessed at.
// ---------------------------------------------------------------------------

import {
  appendFileSync,
  closeSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from 'node:fs';

export interface StartupTimer {
  /** Close the current phase under `phase` and start the next one. */
  mark(phase: string): void;
  /** Phase durations in ms plus `totalMs`. */
  summary(): Record<string, number>;
}

export function createStartupTimer(now: () => number = () => performance.now()): StartupTimer {
  const start = now();
  let last = start;
  const phases: Record<string, number> = {};
  return {
    mark(phase: string): void {
      const t = now();
      phases[phase] = Math.round(t - last);
      last = t;
    },
    summary(): Record<string, number> {
      return { ...phases, totalMs: Math.round(last - start) };
    },
  };
}

export interface StallWatchOptions {
  now?: () => number;
  intervalMs?: number;
  /** Lateness of one tick that counts as a stall. */
  thresholdMs?: number;
  /** Stop watching after this long. */
  watchForMs?: number;
  /** `atMs` is the time since watching began. */
  onStall: (stall: { blockedMs: number; atMs: number }) => void;
  onDone?: (result: { worstBlockedMs: number; stalls: number }) => void;
}

/**
 * Detect main-thread blocks by measuring how late a repeating timer fires.
 * The timer is `unref`ed, so it never keeps the process alive.
 */
export function watchMainThreadStalls(options: StallWatchOptions): () => void {
  const now = options.now ?? ((): number => performance.now());
  const intervalMs = options.intervalMs ?? 250;
  const thresholdMs = options.thresholdMs ?? 1000;
  const watchForMs = options.watchForMs ?? 3 * 60 * 1000;
  const start = now();
  let expected = start + intervalMs;
  let worst = 0;
  let count = 0;

  const timer = setInterval(() => {
    const t = now();
    const late = t - expected;
    if (late >= thresholdMs) {
      count++;
      worst = Math.max(worst, late);
      options.onStall({ blockedMs: Math.round(late), atMs: Math.round(t - start) });
    }
    expected = t + intervalMs;
    if (t - start >= watchForMs) {
      clearInterval(timer);
      options.onDone?.({ worstBlockedMs: Math.round(worst), stalls: count });
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

// ---------------------------------------------------------------------------
// Breadcrumbs
// ---------------------------------------------------------------------------
// The timings above reach the log only after a start that FINISHED. A start
// that hangs (a child process, a dead network drive) or is killed leaves
// nothing — exactly the case a field report is about. Each phase therefore
// writes one line synchronously before it begins and one when it ends; the
// next start reads the file and knows where the previous one stopped.
// ---------------------------------------------------------------------------

export const STARTUP_LOG_KEEP_LINES = 200;
/**
 * Trim only once the file has grown to twice the kept size (review
 * 2026-11-12 #92): trimming at KEEP itself rewrote the whole file on every
 * start once it was full.
 */
export const STARTUP_LOG_TRIM_AT = 2 * STARTUP_LOG_KEEP_LINES;

const START_MARK = 'start';

/**
 * The phase the most recent start in `text` began and never closed (`ok` or
 * `fail`), or null. Lines read `<time> <event> <phase> [code]`.
 */
export function lastUnfinishedPhase(text: string): string | null {
  const open: string[] = [];
  for (const line of text.split('\n')) {
    const [, event, phase] = line.trim().split(' ');
    if (event === START_MARK) {
      open.length = 0;
    } else if (event === 'begin' && phase !== undefined) {
      open.push(phase);
    } else if ((event === 'ok' || event === 'fail') && phase !== undefined) {
      const at = open.lastIndexOf(phase);
      if (at !== -1) open.splice(at, 1);
    }
  }
  return open.at(-1) ?? null;
}

export interface StartupBreadcrumbs {
  // Properties, not methods: they are handed on as plain callbacks.
  begin: (phase: string) => void;
  ok: (phase: string) => void;
  fail: (phase: string, code: string) => void;
  /** The phase running right now, or null. */
  current: () => string | null;
  /** Where the PREVIOUS start stopped without finishing, or null. */
  readonly previousUnfinished: string | null;
  /** Close the file handle; a later line is appended on its own (#125). */
  end: () => void;
}

export interface StartupBreadcrumbOptions {
  file: string;
  append?: (file: string, data: string) => void;
  write?: (file: string, data: string) => void;
  read?: (file: string) => string;
  now?: () => string;
  /** Open the file for appending; by default only when `append` is not injected. */
  open?: (file: string) => number;
  writeFd?: (fd: number, data: string) => void;
  closeFd?: (fd: number) => void;
}

/**
 * Every write is synchronous (it must be on disk before a blocking call
 * starts) and best-effort (diagnostics never fail a start).
 */
export function createStartupBreadcrumbs(options: StartupBreadcrumbOptions): StartupBreadcrumbs {
  const append = options.append ?? ((file, data): void => appendFileSync(file, data));
  const write = options.write ?? ((file, data): void => writeFileSync(file, data));
  const read = options.read ?? ((file): string => readFileSync(file, 'utf8'));
  const now = options.now ?? ((): string => new Date().toISOString());
  // Review 2026-11-12 #125: one handle for the whole start instead of an
  // open/append/close per line. Each write is still synchronous, so a start
  // that hangs or is killed leaves its last line on disk.
  const openFile =
    options.open ??
    (options.append === undefined ? (file: string): number => openSync(file, 'a') : undefined);
  const writeFd = options.writeFd ?? ((fd: number, data: string): void => void writeSync(fd, data));
  const closeFd = options.closeFd ?? ((fd: number): void => closeSync(fd));
  let fd: number | null = null;
  const open: string[] = [];

  const line = (event: string, rest = ''): void => {
    const data = `${now()} ${event}${rest === '' ? '' : ` ${rest}`}\n`;
    try {
      if (fd !== null) writeFd(fd, data);
      else append(options.file, data);
    } catch {
      /* best-effort */
    }
  };

  let previousUnfinished: string | null = null;
  try {
    const previous = read(options.file);
    previousUnfinished = lastUnfinishedPhase(previous);
    const lines = previous.split('\n').filter((l) => l !== '');
    if (lines.length > STARTUP_LOG_TRIM_AT) {
      write(options.file, lines.slice(-STARTUP_LOG_KEEP_LINES).join('\n') + '\n');
    }
  } catch {
    /* no file yet, or unreadable */
  }
  if (openFile) {
    try {
      fd = openFile(options.file);
    } catch {
      fd = null; // per-line appends below
    }
  }
  line(START_MARK, previousUnfinished === null ? '' : `previous-unfinished=${previousUnfinished}`);

  const close = (phase: string): void => {
    const at = open.lastIndexOf(phase);
    if (at !== -1) open.splice(at, 1);
  };

  return {
    begin(phase: string): void {
      open.push(phase);
      line('begin', phase);
    },
    ok(phase: string): void {
      close(phase);
      line('ok', phase);
    },
    fail(phase: string, code: string): void {
      close(phase);
      line('fail', `${phase} ${code}`);
    },
    current: (): string | null => open.at(-1) ?? null,
    previousUnfinished,
    end(): void {
      if (fd === null) return;
      const handle = fd;
      fd = null;
      try {
        closeFd(handle);
      } catch {
        /* best-effort */
      }
    },
  };
}
