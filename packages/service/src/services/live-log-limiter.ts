// ---------------------------------------------------------------------------
// SyncVault — live step:log limiter (review 2026-11-12 #137)
// ---------------------------------------------------------------------------
// A Sicherung whose source lost read access to 20 000 files produced 20 000
// info lines within seconds, and every one went out as its own WebSocket frame
// to every open window — the window stuttered for the whole probe phase. The
// run's log ROWS keep every line (they are the only full list of skipped
// files); only the LIVE forwarding is limited here.
//
// Rules: warn, error and coded lines always pass, at once. Info lines pass up
// to `maxInfoPerWindow` per step and window; the rest are counted, and one
// info line says how many were held back ("full list in the run log") when
// the window ends — or earlier, when `flush` is called before the step's
// `step:completed` or a warning, so the order on screen stays true.
// ---------------------------------------------------------------------------

export interface LiveLogLine {
  stepId: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  code?: string;
}

export interface LiveLogLimiterOptions {
  /** Length of one window. Default 250 ms. */
  windowMs?: number;
  /** Info lines forwarded per step and window. Default 20. */
  maxInfoPerWindow?: number;
}

interface StepWindow<E> {
  startedAt: number;
  forwarded: number;
  held: number;
  lastHeld: E | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export class LiveLogLimiter<E extends LiveLogLine> {
  private readonly windowMs: number;
  private readonly maxInfo: number;
  private readonly steps = new Map<string, StepWindow<E>>();

  constructor(
    private readonly forward: (line: E) => void,
    options: LiveLogLimiterOptions = {},
  ) {
    this.windowMs = options.windowMs ?? 250;
    this.maxInfo = options.maxInfoPerWindow ?? 20;
  }

  push(line: E): void {
    if (line.level !== 'info' || line.code !== undefined) {
      this.flush(line.stepId);
      this.forward(line);
      return;
    }
    const now = Date.now();
    let w = this.steps.get(line.stepId);
    if (w === undefined || now - w.startedAt >= this.windowMs) {
      if (w !== undefined) this.flush(line.stepId);
      w = { startedAt: now, forwarded: 0, held: 0, lastHeld: undefined, timer: undefined };
      this.steps.set(line.stepId, w);
    }
    if (w.forwarded < this.maxInfo) {
      w.forwarded++;
      this.forward(line);
      return;
    }
    w.held++;
    w.lastHeld = line;
    if (w.timer === undefined) {
      const stepId = line.stepId;
      w.timer = setTimeout(
        () => this.flush(stepId),
        Math.max(0, w.startedAt + this.windowMs - now),
      );
      w.timer.unref?.();
    }
  }

  /** Say now how many lines of `stepId` were held back. */
  flush(stepId: string): void {
    const w = this.steps.get(stepId);
    if (w === undefined) return;
    if (w.timer !== undefined) {
      clearTimeout(w.timer);
      w.timer = undefined;
    }
    const last = w.lastHeld;
    if (w.held === 0 || last === undefined) return;
    const held = w.held;
    w.held = 0;
    w.lastHeld = undefined;
    this.forward({
      ...last,
      level: 'info',
      message: `… ${held} more line(s) (full list in the run log); last: ${last.message}`,
    });
  }

  /** {@link flush} for every step — before the run's summary. */
  flushAll(): void {
    for (const stepId of [...this.steps.keys()]) this.flush(stepId);
  }

  /** Drop every timer; nothing more is forwarded for held lines. */
  dispose(): void {
    for (const w of this.steps.values()) {
      if (w.timer !== undefined) clearTimeout(w.timer);
    }
    this.steps.clear();
  }
}
