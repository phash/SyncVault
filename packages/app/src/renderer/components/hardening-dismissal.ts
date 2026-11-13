// ---------------------------------------------------------------------------
// "Dienst härten" — the user's "Später", remembered on this PC
// ---------------------------------------------------------------------------
// Review 2026-11-12 #79: "Später" lasted one session, so the panel came back
// on every start, and nothing could bring it back after a dismissal. The
// dismissal is a per-viewer convenience (it only hides a notice), so browser
// storage is enough; storage that cannot be read shows the panel.
// ---------------------------------------------------------------------------

const STORAGE_KEY = 'sv.hardening.dismissedAt';

/** How long "Später" hides the panel. */
export const HARDENING_DISMISS_MS = 30 * 24 * 60 * 60 * 1000;

/** Window event that shows the panel again (Settings › Dienst). */
export const HARDENING_REOPEN_EVENT = 'sv:hardening-reopen';

/**
 * Window event: the service account changed (review 2026-11-12 #15/#155) —
 * a page that shows the offer asks main again.
 */
export const HARDENING_CHANGED_EVENT = 'sv:hardening-changed';

export function announceHardeningChanged(): void {
  window.dispatchEvent(new Event(HARDENING_CHANGED_EVENT));
}

/** True while a "Später" from the last 30 days holds. */
export function isHardeningDismissed(now: number = Date.now()): boolean {
  try {
    const at = Number(window.localStorage.getItem(STORAGE_KEY));
    return Number.isFinite(at) && at > 0 && now - at < HARDENING_DISMISS_MS;
  } catch {
    return false;
  }
}

/** Remember "Später". A failed write only means the panel returns next start. */
export function dismissHardening(now: number = Date.now()): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, String(now));
  } catch {
    /* per-viewer convenience — nothing to do */
  }
}

/** Forget "Später" and show the panel again. */
export function reopenHardeningPanel(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* per-viewer convenience — nothing to do */
  }
  window.dispatchEvent(new Event(HARDENING_REOPEN_EVENT));
}
