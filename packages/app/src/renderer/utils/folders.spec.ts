import { describe, it, expect } from 'vitest';
import { dedupeFolders, isUncPath, sameFolder } from './folders.js';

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

// Review 2026-11-12 #156: one folder, two spellings, two allowlist rows.
describe('sameFolder', () => {
  it('folds case and a trailing separator for Windows paths', () => {
    expect(sameFolder('D:\\Daten', 'd:\\daten\\')).toBe(true);
    expect(sameFolder('D:\\Daten', 'D:/Daten')).toBe(true);
    expect(sameFolder('\\\\NAS\\Share', '\\\\nas\\share')).toBe(true);
    expect(sameFolder('D:\\', 'd:\\')).toBe(true);
  });

  it('tells different folders apart', () => {
    expect(sameFolder('D:\\A', 'D:\\B')).toBe(false);
    expect(sameFolder('D:\\A', 'D:\\A\\B')).toBe(false);
  });

  it('keeps POSIX paths case-sensitive', () => {
    expect(sameFolder('/home/a/Docs', '/home/a/docs')).toBe(false);
    expect(sameFolder('/home/a/Docs/', '/home/a/Docs')).toBe(true);
    expect(sameFolder('/', '/')).toBe(true);
  });
});
