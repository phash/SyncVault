// ---------------------------------------------------------------------------
// SyncVault — folders picked in the folder dialog, kept by the editor
// ---------------------------------------------------------------------------
// Review 2026-11-12 (3) #13: a folder field kept its pick in its own state.
// Confirming the step unmounted the field before its notice granted the
// folder, and the pick was gone — the folder was saved ungranted. The editor
// keeps the picks instead: a reopened field still grants a picked folder,
// and the save grants it before it stores anything. A typed folder is never
// in this set.
// ---------------------------------------------------------------------------

import { createContext } from 'react';

export interface PickedFolders {
  picked: ReadonlySet<string>;
  onPicked: (folder: string) => void;
}

/** `null` outside the editor: a folder field then keeps its own pick. */
export const PickedFoldersContext = createContext<PickedFolders | null>(null);
