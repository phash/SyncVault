import { useCallback, useRef, useState } from 'react';

/**
 * Undo / redo history with explicit past / future stacks.
 *
 * Review 2026-11-12 #38: the caller records the state BEFORE each change
 * (`push(prev)`) and hands the state on screen to `undo` / `redo`. The old
 * hook kept only the pushed snapshots, so the first undo returned nothing,
 * every later one went back two steps, and the newest state could not be
 * redone.
 */
export interface UndoRedoApi<T> {
  /** Record the state as it was before a change. Clears the redo stack. */
  push: (prev: T) => void;
  /** Returns the state to show, or undefined when there is nothing to undo. */
  undo: (current: T) => T | undefined;
  /** Returns the state to show, or undefined when there is nothing to redo. */
  redo: (current: T) => T | undefined;
  canUndo: boolean;
  canRedo: boolean;
}

export function useUndoRedo<T>(maxSize = 50): UndoRedoApi<T> {
  const past = useRef<T[]>([]);
  const future = useRef<T[]>([]);
  // Derived booleans stored in state so React re-renders on change
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  const sync = useCallback(() => {
    setCanUndo(past.current.length > 0);
    setCanRedo(future.current.length > 0);
  }, []);

  const pushPast = useCallback(
    (state: T) => {
      past.current.push(state);
      if (past.current.length > maxSize) past.current.shift();
    },
    [maxSize],
  );

  const push = useCallback(
    (prev: T) => {
      pushPast(prev);
      future.current = [];
      sync();
    },
    [pushPast, sync],
  );

  const undo = useCallback(
    (current: T): T | undefined => {
      const state = past.current.pop();
      if (state === undefined) return undefined;
      future.current.push(current);
      sync();
      return state;
    },
    [sync],
  );

  const redo = useCallback(
    (current: T): T | undefined => {
      const state = future.current.pop();
      if (state === undefined) return undefined;
      pushPast(current);
      sync();
      return state;
    },
    [pushPast, sync],
  );

  return { push, undo, redo, canUndo, canRedo };
}
