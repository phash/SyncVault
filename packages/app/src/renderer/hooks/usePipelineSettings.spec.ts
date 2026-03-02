import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { usePipelineSettings } from './usePipelineSettings.js';

describe('usePipelineSettings', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('defaults showAdvancedTriggers to false', () => {
    const { result } = renderHook(() => usePipelineSettings());
    expect(result.current.showAdvancedTriggers).toBe(false);
  });

  it('defaults showAdvancedActions to false', () => {
    const { result } = renderHook(() => usePipelineSettings());
    expect(result.current.showAdvancedActions).toBe(false);
  });

  it('toggles showAdvancedTriggers and persists to localStorage', () => {
    const { result } = renderHook(() => usePipelineSettings());
    act(() => result.current.setShowAdvancedTriggers(true));
    expect(result.current.showAdvancedTriggers).toBe(true);
    expect(localStorage.getItem('syncvault.settings.showAdvancedTriggers')).toBe('true');
  });

  it('toggles showAdvancedActions and persists to localStorage', () => {
    const { result } = renderHook(() => usePipelineSettings());
    act(() => result.current.setShowAdvancedActions(true));
    expect(result.current.showAdvancedActions).toBe(true);
    expect(localStorage.getItem('syncvault.settings.showAdvancedActions')).toBe('true');
  });

  it('reads initial value from localStorage', () => {
    localStorage.setItem('syncvault.settings.showAdvancedTriggers', 'true');
    const { result } = renderHook(() => usePipelineSettings());
    expect(result.current.showAdvancedTriggers).toBe(true);
  });
});
