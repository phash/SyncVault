// ---------------------------------------------------------------------------
// SyncVault — FilePathPolicy spec (SEC-C2)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import path from 'node:path';
import {
  resolveSafePath,
  parseAllowedRootsFromSettings,
  PathTraversalError,
  PathNotAllowedError,
} from './file-path-policy.js';

// Use a directory inside the actual USERPROFILE so tests work on any Windows machine.
const HOME = process.env['USERPROFILE'] ?? 'C:\\Users\\test';
const DOCS = path.join(HOME, 'Documents');
const ALLOWED = [DOCS];

describe('resolveSafePath', () => {
  it('accepts a path inside an allowed root', () => {
    const target = path.join(DOCS, 'file.txt');
    expect(resolveSafePath(target, { allowedRoots: ALLOWED })).toBe(path.resolve(target));
  });

  it('accepts a subdirectory inside an allowed root', () => {
    const target = path.join(DOCS, 'sub', 'dir', 'file.txt');
    expect(resolveSafePath(target, { allowedRoots: ALLOWED })).toBe(path.resolve(target));
  });

  it('rejects a sibling directory outside the allowed root', () => {
    const target = path.join(HOME, 'Desktop', 'file.txt');
    expect(() => resolveSafePath(target, { allowedRoots: ALLOWED })).toThrow(PathNotAllowedError);
  });

  it('rejects a traversal sequence (..)', () => {
    // After path.resolve() the ".." is collapsed, making it point outside DOCS
    const target = path.join(DOCS, '..', 'Desktop', 'file.txt');
    expect(() => resolveSafePath(target, { allowedRoots: ALLOWED })).toThrow(PathNotAllowedError);
  });

  it('rejects UNC paths', () => {
    expect(() => resolveSafePath('\\\\server\\share\\file.txt', { allowedRoots: ALLOWED })).toThrow(
      PathTraversalError,
    );
  });

  it('rejects device paths', () => {
    expect(() => resolveSafePath('\\\\?\\C:\\evil', { allowedRoots: ALLOWED })).toThrow(
      PathTraversalError,
    );
    expect(() => resolveSafePath('\\\\.\\PHYSICALDRIVE0', { allowedRoots: ALLOWED })).toThrow(
      PathTraversalError,
    );
  });

  it('rejects empty input', () => {
    expect(() => resolveSafePath('', { allowedRoots: ALLOWED })).toThrow();
  });

  it('rejects null bytes', () => {
    const target = path.join(DOCS, 'a\0b.txt');
    expect(() => resolveSafePath(target, { allowedRoots: ALLOWED })).toThrow();
  });

  // NOTE: `getAlwaysDeniedPaths()` in file-path-policy.ts only populates
  // Windows-specific paths (`%APPDATA%`, `%USERPROFILE%\.ssh`, etc.).
  // Linux / macOS have no always-denied entries today, so this assertion
  // only makes sense on Windows where `process.env['APPDATA']` is defined.
  // Tracked as a production concern separately — see the Phase 3 backlog
  // item "FILE-POLICY-L1 — extend always-denied list to Linux/macOS".
  const itWin = process.platform === 'win32' ? it : it.skip;
  itWin('rejects the app data dir explicitly (always-denied, even when in allowlist)', () => {
    const APP_DATA = path.join(
      process.env['APPDATA'] ?? path.join(HOME, 'AppData', 'Roaming'),
      '@syncvault',
      'app',
    );
    expect(() =>
      resolveSafePath(path.join(APP_DATA, 'syncvault.db'), { allowedRoots: [APP_DATA] }),
    ).toThrow(PathNotAllowedError);
  });

  it('allows any structurally-safe path when allowedRoots is undefined (skip allowlist)', () => {
    const target = path.join(HOME, 'Desktop', 'file.txt');
    // No allowedRoots = skip allowlist check; structural checks still apply.
    expect(() => resolveSafePath(target)).not.toThrow();
  });

  it('rejects everything when allowedRoots is an empty array', () => {
    const target = path.join(DOCS, 'file.txt');
    expect(() => resolveSafePath(target, { allowedRoots: [] })).toThrow(PathNotAllowedError);
  });
});

describe('parseAllowedRootsFromSettings', () => {
  let warnSpy: MockInstance<typeof console.warn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('returns undefined for null input', () => {
    expect(parseAllowedRootsFromSettings(null)).toBeUndefined();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('returns undefined for undefined input', () => {
    expect(parseAllowedRootsFromSettings(undefined)).toBeUndefined();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('returns undefined for empty string input', () => {
    expect(parseAllowedRootsFromSettings('')).toBeUndefined();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('parses a valid JSON array of strings', () => {
    const json = JSON.stringify(['C:\\Users\\test\\Documents', 'D:\\Backup']);
    expect(parseAllowedRootsFromSettings(json)).toEqual([
      'C:\\Users\\test\\Documents',
      'D:\\Backup',
    ]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('parses a valid empty JSON array', () => {
    expect(parseAllowedRootsFromSettings('[]')).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('returns undefined (and warns) for malformed JSON', () => {
    expect(parseAllowedRootsFromSettings('{not-json')).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it('returns undefined (and warns) for JSON that is not an array', () => {
    expect(parseAllowedRootsFromSettings('{"foo": 1}')).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it('returns undefined (and warns) for a JSON number', () => {
    expect(parseAllowedRootsFromSettings('42')).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it('returns undefined (and warns) for an array containing non-string values', () => {
    expect(parseAllowedRootsFromSettings('["a", 1]')).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it('returns undefined (and warns) for an array containing empty strings', () => {
    expect(parseAllowedRootsFromSettings('["a", ""]')).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledOnce();
  });
});
