import { useCallback, useRef } from 'react';

const STORAGE_KEY = 'syncvault.nodeFrequency';

type FreqMap = Record<string, Record<string, number>>;

function loadFreqMap(): FreqMap {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as FreqMap;
  } catch {
    return {};
  }
}

export interface NodeFrequency {
  getFrequency: (fromType: string, toType: string) => number;
  getBonus: (fromType: string, toType: string) => number;
  recordEdge: (fromType: string, toType: string) => void;
}

export function useNodeFrequency(): NodeFrequency {
  const mapRef = useRef<FreqMap>(loadFreqMap());

  const getFrequency = useCallback((fromType: string, toType: string): number => {
    return mapRef.current[fromType]?.[toType] ?? 0;
  }, []);

  const getBonus = useCallback((fromType: string, toType: string): number => {
    const count = mapRef.current[fromType]?.[toType] ?? 0;
    return Math.min(count / 10, 0.5);
  }, []);

  const recordEdge = useCallback((fromType: string, toType: string): void => {
    const map = mapRef.current;
    if (!map[fromType]) map[fromType] = {};
    map[fromType][toType] = (map[fromType][toType] ?? 0) + 1;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
    } catch {
      /* */
    }
  }, []);

  return { getFrequency, getBonus, recordEdge };
}
