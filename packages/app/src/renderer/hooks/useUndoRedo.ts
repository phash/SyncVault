import { useCallback, useRef, useState } from 'react';

export interface UndoRedoApi<T> {
  push: (state: T) => void;
  undo: () => T | undefined;
  redo: () => T | undefined;
  canUndo: boolean;
  canRedo: boolean;
}

export function useUndoRedo<T>(maxSize = 50): UndoRedoApi<T> {
  const undoStack = useRef<T[]>([]);
  const redoStack = useRef<T[]>([]);
  // Derived booleans stored in state so React re-renders on change
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  const sync = useCallback(() => {
    setCanUndo(undoStack.current.length > 1);
    setCanRedo(redoStack.current.length > 0);
  }, []);

  const push = useCallback(
    (state: T) => {
      undoStack.current.push(state);
      if (undoStack.current.length > maxSize) {
        undoStack.current.shift();
      }
      redoStack.current = [];
      sync();
    },
    [maxSize, sync],
  );

  const undo = useCallback((): T | undefined => {
    const state = undoStack.current.pop();
    if (state !== undefined) {
      redoStack.current.push(state);
    }
    sync();
    return undoStack.current[undoStack.current.length - 1];
  }, [sync]);

  const redo = useCallback((): T | undefined => {
    const state = redoStack.current.pop();
    if (state !== undefined) {
      undoStack.current.push(state);
    }
    sync();
    return state;
  }, [sync]);

  return {
    push,
    undo,
    redo,
    canUndo,
    canRedo,
  };
}
