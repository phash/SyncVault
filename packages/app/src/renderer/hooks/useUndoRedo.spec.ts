import { describe, it, expect } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useUndoRedo } from './useUndoRedo.js';

interface TestState {
  value: number;
}

const s = (value: number): TestState => ({ value });

// Contract (review 2026-11-12 #38): `push(prev)` records the state BEFORE a
// change; `undo(current)` / `redo(current)` take the state on screen and
// return the one to show. The editor calls them exactly this way.
describe('useUndoRedo', () => {
  it('starts with empty history', () => {
    const { result } = renderHook(() => useUndoRedo<TestState>());
    expect(result.current.canUndo).toBe(false);
    expect(result.current.canRedo).toBe(false);
  });

  it('one recorded change can be undone', () => {
    const { result } = renderHook(() => useUndoRedo<TestState>());
    act(() => result.current.push(s(0)));
    expect(result.current.canUndo).toBe(true);
  });

  it('undo returns the state before the LAST change, redo brings the current one back', () => {
    const { result } = renderHook(() => useUndoRedo<TestState>());
    act(() => result.current.push(s(0)));
    act(() => result.current.push(s(1)));
    // On screen: S2.
    let got: TestState | undefined;
    act(() => {
      got = result.current.undo(s(2));
    });
    expect(got).toEqual(s(1));
    act(() => {
      got = result.current.undo(s(1));
    });
    expect(got).toEqual(s(0));
    expect(result.current.canUndo).toBe(false);
    act(() => {
      got = result.current.redo(s(0));
    });
    expect(got).toEqual(s(1));
    act(() => {
      got = result.current.redo(s(1));
    });
    expect(got).toEqual(s(2));
    expect(result.current.canRedo).toBe(false);
    expect(result.current.canUndo).toBe(true);
  });

  it('undo with nothing recorded returns undefined and arms no redo', () => {
    const { result } = renderHook(() => useUndoRedo<TestState>());
    let got: TestState | undefined = s(99);
    act(() => {
      got = result.current.undo(s(5));
    });
    expect(got).toBeUndefined();
    expect(result.current.canRedo).toBe(false);
  });

  it('redo with nothing undone returns undefined', () => {
    const { result } = renderHook(() => useUndoRedo<TestState>());
    act(() => result.current.push(s(0)));
    let got: TestState | undefined = s(99);
    act(() => {
      got = result.current.redo(s(1));
    });
    expect(got).toBeUndefined();
    expect(result.current.canUndo).toBe(true);
  });

  it('push after undo clears the redo stack', () => {
    const { result } = renderHook(() => useUndoRedo<TestState>());
    act(() => result.current.push(s(0)));
    act(() => result.current.push(s(1)));
    act(() => {
      result.current.undo(s(2));
    });
    act(() => result.current.push(s(1)));
    expect(result.current.canRedo).toBe(false);
  });

  it('keeps at most maxSize past states, dropping the oldest', () => {
    const { result } = renderHook(() => useUndoRedo<TestState>(3));
    act(() => result.current.push(s(1)));
    act(() => result.current.push(s(2)));
    act(() => result.current.push(s(3)));
    act(() => result.current.push(s(4)));
    const seen: Array<TestState | undefined> = [];
    act(() => {
      seen.push(result.current.undo(s(5)));
    });
    act(() => {
      seen.push(result.current.undo(s(4)));
    });
    act(() => {
      seen.push(result.current.undo(s(3)));
    });
    expect(seen).toEqual([s(4), s(3), s(2)]);
    expect(result.current.canUndo).toBe(false);
  });
});
