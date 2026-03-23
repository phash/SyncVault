// ---------------------------------------------------------------------------
// SyncVault — PauseController
// Similar to AbortController but for pausing sync operations.
// The executor checks `isPaused` after each file and stops if true.
// ---------------------------------------------------------------------------

export class PauseController {
  private _paused = false;

  get isPaused(): boolean {
    return this._paused;
  }

  pause(): void {
    this._paused = true;
  }

  resume(): void {
    this._paused = false;
  }
}
