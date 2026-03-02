import { describe, it, expect } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useUndoRedo } from './useUndoRedo.js';

interface TestState {
  value: number;
}

describe('useUndoRedo', () => {
  it('starts with empty history', () => {
    const { result } = renderHook(() => useUndoRedo<TestState>());
    expect(result.current.canUndo).toBe(false);
    expect(result.current.canRedo).toBe(false);
  });

  it('pushes state and enables undo', () => {
    const { result } = renderHook(() => useUndoRedo<TestState>());
    act(() => result.current.push({ value: 1 }));
    act(() => result.current.push({ value: 2 }));
    expect(result.current.canUndo).toBe(true);
  });

  it('undo returns previous state', () => {
    const { result } = renderHook(() => useUndoRedo<TestState>());
    act(() => result.current.push({ value: 1 }));
    act(() => result.current.push({ value: 2 }));
    let undone: TestState | undefined;
    act(() => {
      undone = result.current.undo();
    });
    expect(undone).toEqual({ value: 1 });
    expect(result.current.canRedo).toBe(true);
  });

  it('redo returns next state', () => {
    const { result } = renderHook(() => useUndoRedo<TestState>());
    act(() => result.current.push({ value: 1 }));
    act(() => result.current.push({ value: 2 }));
    act(() => {
      result.current.undo();
    });
    let redone: TestState | undefined;
    act(() => {
      redone = result.current.redo();
    });
    expect(redone).toEqual({ value: 2 });
  });

  it('push after undo clears redo stack', () => {
    const { result } = renderHook(() => useUndoRedo<TestState>());
    act(() => result.current.push({ value: 1 }));
    act(() => result.current.push({ value: 2 }));
    act(() => {
      result.current.undo();
    });
    act(() => result.current.push({ value: 3 }));
    expect(result.current.canRedo).toBe(false);
  });

  it('respects max history size', () => {
    const { result } = renderHook(() => useUndoRedo<TestState>(3));
    act(() => result.current.push({ value: 1 }));
    act(() => result.current.push({ value: 2 }));
    act(() => result.current.push({ value: 3 }));
    act(() => result.current.push({ value: 4 }));
    act(() => {
      result.current.undo();
    });
    act(() => {
      result.current.undo();
    });
    act(() => {
      result.current.undo();
    });
    expect(result.current.canUndo).toBe(false);
  });
});
