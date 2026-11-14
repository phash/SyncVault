// ---------------------------------------------------------------------------
// SyncVault — "the start takes longer than expected"
// ---------------------------------------------------------------------------
// The UI mounts before the service is up (START-02). When the start then
// hangs — a blocked child process, a scanner holding the module load, a port
// holder that never answers — `waitReady` stays pending and the app showed
// pages without data and without a word. After a bound it now says that the
// start is still running and which step it is in. It does NOT replace the UI
// with the failure screen: the start may still succeed.
// ---------------------------------------------------------------------------

import type { ServiceFailureText } from './service-failure-text.js';

export const SLOW_START_MS = 20_000;

/**
 * `onSlow` once `ready` is still pending after `ms`; `onSettled` when such a
 * slow start finishes after all (either way). A start that is in time calls
 * neither.
 */
export function watchSlowStart(
  ready: Promise<unknown>,
  onSlow: () => void,
  onSettled: () => void,
  ms: number = SLOW_START_MS,
): void {
  let slow = false;
  const timer = setTimeout(() => {
    slow = true;
    onSlow();
  }, ms);
  const settle = (): void => {
    clearTimeout(timer);
    if (slow) onSettled();
  };
  ready.then(settle, settle);
}

/**
 * Show the notice (a polite status, bottom of the window, above the page).
 * Returns the function that removes it. Built with the DOM, not React: it
 * must work whatever state the app is in.
 */
export function showSlowStartNotice(text: ServiceFailureText, step: string | null): () => void {
  const notice = document.createElement('div');
  notice.setAttribute('role', 'status');
  notice.setAttribute('aria-live', 'polite');
  notice.style.cssText =
    'position: fixed; left: 50%; bottom: 1.5rem; transform: translateX(-50%); z-index: 10000;' +
    ' max-width: min(40rem, calc(100vw - 2rem)); padding: 0.75rem 1rem; border-radius: 8px;' +
    ' background: #151921; color: #fff; border: 1px solid #f5a524; font: 14px/1.4 sans-serif;' +
    ' box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);';
  notice.textContent =
    step === null
      ? text.slowStart
      : `${text.slowStart} ${text.slowStartStep.replace('{step}', step)}`;
  document.body.appendChild(notice);
  return () => notice.remove();
}
