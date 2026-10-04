// ---------------------------------------------------------------------------
// SyncVault — shared modal focus handling (APP-23)
// ---------------------------------------------------------------------------
// Used by `Modal` and `ConfirmDialog`: while the dialog is open, Tab and
// Shift+Tab cycle inside it, Escape calls `onEscape`, and on close focus goes
// back to the element that had it before the dialog opened.
// ---------------------------------------------------------------------------

import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

export const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function useDialogFocus(
  dialogRef: RefObject<HTMLElement | null>,
  { active, onEscape }: { active: boolean; onEscape: () => void },
): void {
  const onEscapeRef = useRef(onEscape);
  useEffect(() => {
    onEscapeRef.current = onEscape;
  });

  useEffect(() => {
    if (!active) return undefined;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        onEscapeRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) {
        e.preventDefault();
        return;
      }
      const inside = dialog.contains(document.activeElement);
      if (e.shiftKey) {
        if (document.activeElement === first || !inside) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !inside) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      // Give focus back to the opener (if it still exists).
      if (previous && previous.isConnected) previous.focus();
    };
  }, [active, dialogRef]);
}
