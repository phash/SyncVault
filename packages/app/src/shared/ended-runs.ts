/**
 * Run ids whose terminal event (`job:finished` / `job:error`) has arrived.
 *
 * Review 2026-11-12 #7: a progress frame that arrives after that event — a
 * copy that was in flight when the user pressed Stop — must not bring the run
 * back as "running". Main (tray, quit confirmation) and renderer (live bars)
 * both keep one. `job:started` / `job:resumed` take an id out again.
 *
 * Bounded: the oldest ids are dropped beyond `limit`, so a session with many
 * runs does not grow it forever.
 */
export class EndedRuns {
  private readonly ids = new Set<string>();

  constructor(private readonly limit = 200) {}

  add(runId: string): void {
    this.ids.delete(runId);
    this.ids.add(runId);
    if (this.ids.size > this.limit) {
      const oldest = this.ids.values().next();
      if (oldest.done !== true) this.ids.delete(oldest.value);
    }
  }

  delete(runId: string): void {
    this.ids.delete(runId);
  }

  has(runId: string): boolean {
    return this.ids.has(runId);
  }

  clear(): void {
    this.ids.clear();
  }
}
