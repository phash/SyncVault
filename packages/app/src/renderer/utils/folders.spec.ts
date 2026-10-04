import { describe, it, expect } from 'vitest';
import { dedupeFolders, isUncPath } from './folders.js';

describe('dedupeFolders', () => {
  it('keeps the first spelling of each folder, case-insensitively', () => {
    expect(dedupeFolders(['D:\\Fotos', 'd:\\FOTOS', 'E:\\B', 'D:\\Fotos'])).toEqual([
      'D:\\Fotos',
      'E:\\B',
    ]);
  });
});

describe('isUncPath', () => {
  it('recognises both slash forms of a network share', () => {
    expect(isUncPath('\\\\nas\\share')).toBe(true);
    expect(isUncPath('//nas/share')).toBe(true);
    expect(isUncPath('C:\\Users')).toBe(false);
  });
});
