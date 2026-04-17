import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useNodeFrequency } from './useNodeFrequency.js';

describe('useNodeFrequency', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('returns 0 for unknown combinations', () => {
    const { result } = renderHook(() => useNodeFrequency());
    expect(result.current.getFrequency('local-source', 'filter')).toBe(0);
  });

  it('increments frequency for a from→to pair', () => {
    const { result } = renderHook(() => useNodeFrequency());
    act(() => result.current.recordEdge('local-source', 'filter'));
    expect(result.current.getFrequency('local-source', 'filter')).toBe(1);
  });

  it('persists frequency to localStorage', () => {
    const { result } = renderHook(() => useNodeFrequency());
    act(() => result.current.recordEdge('local-source', 'filter'));
    act(() => result.current.recordEdge('local-source', 'filter'));
    const stored = JSON.parse(localStorage.getItem('syncvault.nodeFrequency') ?? '{}');
    expect(stored['local-source']?.['filter']).toBe(2);
  });

  it('calculates bonus score capped at 0.5', () => {
    const { result } = renderHook(() => useNodeFrequency());
    for (let i = 0; i < 20; i++) {
      act(() => result.current.recordEdge('filter', 'copy-action'));
    }
    expect(result.current.getBonus('filter', 'copy-action')).toBe(0.5);
  });

  it('calculates proportional bonus for low counts', () => {
    const { result } = renderHook(() => useNodeFrequency());
    act(() => result.current.recordEdge('filter', 'pack-action'));
    act(() => result.current.recordEdge('filter', 'pack-action'));
    act(() => result.current.recordEdge('filter', 'pack-action'));
    expect(result.current.getBonus('filter', 'pack-action')).toBeCloseTo(0.3);
  });
});
