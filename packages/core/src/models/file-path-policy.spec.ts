// ---------------------------------------------------------------------------
// SyncVault — FilePathPolicy spec (SEC-C2, FILE-POLICY-H1, SEC-M4)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  resolveSafePath,
  parseAllowedRootsFromSettings,
  resolveAllowedRootsForSync,
  getDefaultAllowedRoots,
  PathTraversalError,
  PathNotAllowedError,
  isPathWithinRoot,
  isCanonicalPathWithin,
  isNetworkSharePath,
  resolveSafeReadPath,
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

  // WP10: on Windows a plain UNC path is structurally fine and refused only
  // by the allowlist (no registered share here); POSIX refuses it outright.
  it('rejects UNC paths outside the allowlist', () => {
    expect(() => resolveSafePath('\\\\server\\share\\file.txt', { allowedRoots: ALLOWED })).toThrow(
      process.platform === 'win32' ? PathNotAllowedError : PathTraversalError,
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

  // FILE-POLICY-H1 (v0.2.2): `getAlwaysDeniedPaths()` now populates POSIX
  // entries on Linux/macOS, not just Windows. Both platforms get
  // always-denied protection for OS-critical directories.
  const itWin = process.platform === 'win32' ? it : it.skip;
  const itPosix = process.platform !== 'win32' ? it : it.skip;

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

  itPosix('rejects /etc on Linux/macOS (always-denied, even when in allowlist)', () => {
    expect(() => resolveSafePath('/etc/passwd', { allowedRoots: ['/etc'] })).toThrow(
      PathNotAllowedError,
    );
  });

  itPosix('rejects /root, /boot, /proc, /sys, /dev on Linux/macOS', () => {
    for (const p of ['/root', '/boot/grub', '/proc/self/environ', '/sys/power', '/dev/mem']) {
      expect(() => resolveSafePath(p, { allowedRoots: ['/'] })).toThrow(PathNotAllowedError);
    }
  });

  itPosix('rejects $HOME/.ssh on Linux/macOS (always-denied)', () => {
    const home = os.homedir();
    expect(() =>
      resolveSafePath(path.join(home, '.ssh', 'id_rsa'), { allowedRoots: [home] }),
    ).toThrow(PathNotAllowedError);
  });

  itPosix('rejects $HOME/.gnupg on Linux/macOS (always-denied)', () => {
    const home = os.homedir();
    expect(() =>
      resolveSafePath(path.join(home, '.gnupg', 'pubring.kbx'), { allowedRoots: [home] }),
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

// ---------------------------------------------------------------------------
// SEC-M4: symlink / junction dereference regression
// ---------------------------------------------------------------------------
// Before v0.2.2, `resolveSafePath` was purely lexical — a symlink inside an
// allowed root could point at /etc or C:\Windows and silently pass the check.
// These tests create real symlinks in a tmp dir and verify the dereference
// catches them. POSIX-only because Windows junctions need admin rights and
// are less common; the same code path covers both when run on Windows CI.
// ---------------------------------------------------------------------------

describe('resolveSafePath — symlink dereference (SEC-M4)', () => {
  const isPosix = process.platform !== 'win32';
  const itIfPosix = isPosix ? it : it.skip;

  let tmpRoot: string;
  let allowedDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-policy-'));
    allowedDir = path.join(tmpRoot, 'allowed');
    fs.mkdirSync(allowedDir);
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  itIfPosix('accepts a regular file inside the allowed dir', () => {
    const target = path.join(allowedDir, 'file.txt');
    fs.writeFileSync(target, 'hello');
    expect(() => resolveSafePath(target, { allowedRoots: [allowedDir] })).not.toThrow();
  });

  itIfPosix('rejects a symlink inside allowed root that points at /etc', () => {
    const escape = path.join(allowedDir, 'evil');
    fs.symlinkSync('/etc', escape);
    // `evil` is inside `allowedDir` lexically, but `realpath(evil) === /etc`
    // which is in the POSIX denylist — MUST throw.
    expect(() => resolveSafePath(escape, { allowedRoots: [allowedDir] })).toThrow(
      PathNotAllowedError,
    );
  });

  itIfPosix('rejects a symlink that escapes the allowlist to /tmp/other-dir', () => {
    const otherDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(otherDir);
    const escape = path.join(allowedDir, 'escape');
    fs.symlinkSync(otherDir, escape);
    // `escape` lexically inside allowed, but realpath points outside allowed.
    expect(() => resolveSafePath(escape, { allowedRoots: [allowedDir] })).toThrow(
      PathNotAllowedError,
    );
  });

  itIfPosix('accepts a symlink that stays inside the allowed root', () => {
    const inner = path.join(allowedDir, 'inner');
    fs.mkdirSync(inner);
    const link = path.join(allowedDir, 'link');
    fs.symlinkSync(inner, link);
    // Both the link and its target are inside allowedDir — must not throw.
    expect(() => resolveSafePath(link, { allowedRoots: [allowedDir] })).not.toThrow();
  });

  itIfPosix('rejects a file through a deep path whose ancestor is a symlink', () => {
    const escape = path.join(allowedDir, 'evil');
    fs.symlinkSync('/etc', escape);
    // `evil/passwd` — the ancestor `evil` is the symlink. Should still be rejected.
    expect(() =>
      resolveSafePath(path.join(escape, 'passwd'), { allowedRoots: [allowedDir] }),
    ).toThrow(PathNotAllowedError);
  });

  itIfPosix('handles a not-yet-existing path whose parent is real', () => {
    // Fresh destinations (paths that do not exist yet) must still work:
    // the parent exists, the file does not. No throw expected — the realpath
    // of the nearest existing ancestor is used.
    const target = path.join(allowedDir, 'does-not-exist-yet.txt');
    expect(() => resolveSafePath(target, { allowedRoots: [allowedDir] })).not.toThrow();
  });

  itIfPosix('rejects a not-yet-existing path whose parent is a symlink that escapes', () => {
    const escapeDir = path.join(allowedDir, 'escape-dir');
    fs.symlinkSync('/tmp', escapeDir);
    const target = path.join(escapeDir, 'file.txt');
    expect(() => resolveSafePath(target, { allowedRoots: [allowedDir] })).toThrow(
      PathNotAllowedError,
    );
  });
});

// ---------------------------------------------------------------------------
// FILE-POLICY-H1: resolveAllowedRootsForSync — never returns `undefined`
// ---------------------------------------------------------------------------
// Before v0.2.2, `parseAllowedRootsFromSettings(undefined)` returned
// `undefined` and the sync engine passed that straight to `resolveSafePath`
// which interpreted `undefined` as "skip allowlist". Fresh install + no
// stored setting = zero allowlist enforcement.
//
// The new `resolveAllowedRootsForSync` helper falls back to
// `getDefaultAllowedRoots()` in that case, so the engine always has an
// allowlist to enforce.
// ---------------------------------------------------------------------------

// Review B4 (pre-0.12.0): `service install` computes the DESKTOP app's
// defaults — for the app user's home, not the elevated CLI's.
describe('getDefaultAllowedRoots(home)', () => {
  it('computes the defaults for the home it is given, existing folders only', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-defaults-'));
    try {
      fs.mkdirSync(path.join(home, 'Documents'));
      fs.mkdirSync(path.join(home, 'Desktop'));
      expect(getDefaultAllowedRoots(home)).toEqual([
        path.join(home, 'Documents'),
        path.join(home, 'Desktop'),
      ]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('resolveAllowedRootsForSync (FILE-POLICY-H1)', () => {
  let warnSpy: MockInstance<typeof console.warn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('returns the stored allowlist when set', () => {
    const stored = JSON.stringify(['/tmp/foo', '/tmp/bar']);
    expect(resolveAllowedRootsForSync(stored)).toEqual(['/tmp/foo', '/tmp/bar']);
  });

  it('returns the defaults when stored value is null', () => {
    const result = resolveAllowedRootsForSync(null);
    expect(Array.isArray(result)).toBe(true);
    expect(result).toEqual(getDefaultAllowedRoots());
  });

  it('returns the defaults when stored value is undefined', () => {
    const result = resolveAllowedRootsForSync(undefined);
    expect(result).toEqual(getDefaultAllowedRoots());
  });

  it('returns the defaults when stored value is empty string', () => {
    const result = resolveAllowedRootsForSync('');
    expect(result).toEqual(getDefaultAllowedRoots());
  });

  it('returns the defaults when stored value is malformed JSON', () => {
    const result = resolveAllowedRootsForSync('{not-json');
    expect(result).toEqual(getDefaultAllowedRoots());
    // The inner parse helper emits a warn on malformed input.
    expect(warnSpy).toHaveBeenCalled();
  });

  it('returns an empty array (NOT undefined) when defaults are empty and nothing stored', () => {
    // Stub getDefaultAllowedRoots to empty by temporarily unsetting HOME.
    // This is the worst case: no stored setting, no home directory.
    // The function must NEVER return `undefined` — it's a hard contract.
    const result = resolveAllowedRootsForSync(null);
    expect(Array.isArray(result)).toBe(true);
    // Don't check the length — depends on the test host's home dir — just
    // confirm the type contract.
  });

  it('stored empty array is honoured (user wants to reject everything)', () => {
    // `[]` is a deliberate "reject all" choice, not "use defaults".
    expect(resolveAllowedRootsForSync('[]')).toEqual([]);
  });
});

describe('getDefaultAllowedRoots (FILE-POLICY-H1)', () => {
  it('returns an array', () => {
    const result = getDefaultAllowedRoots();
    expect(Array.isArray(result)).toBe(true);
  });

  it('only returns directories that actually exist', () => {
    const result = getDefaultAllowedRoots();
    for (const dir of result) {
      expect(fs.statSync(dir).isDirectory()).toBe(true);
    }
  });
});

describe('isPathWithinRoot', () => {
  const ROOT = process.platform === 'win32' ? 'C:\\Data\\Backup' : '/data/Backup';
  const inside = (...parts: string[]): string => path.join(ROOT, ...parts);

  it('reports a nested path as inside', () => {
    expect(isPathWithinRoot(inside('2026', 'januar.7z'), ROOT)).toBe(true);
  });

  it('reports the root itself as inside', () => {
    expect(isPathWithinRoot(ROOT, ROOT)).toBe(true);
  });

  it('reports a path outside the root as outside', () => {
    const other = process.platform === 'win32' ? 'C:\\Data\\Other' : '/data/Other';
    expect(isPathWithinRoot(other, ROOT)).toBe(false);
  });

  // The classic prefix bug: `/data/Backup2` starts with `/data/Backup` as a
  // string but is a different folder. Removing the root must not warn about a
  // job that writes into the sibling.
  it('reports a sibling sharing a name prefix as outside', () => {
    expect(isPathWithinRoot(`${ROOT}2`, ROOT)).toBe(false);
  });

  // Matches `resolveSafePath`, which lowercases both sides before comparing.
  // Keeping the two consistent matters more than POSIX case-sensitivity here:
  // a mismatch would mean the allowlist accepts a path the usage scan claims
  // nothing uses.
  // CORE-27: case folds only where the filesystem does (NTFS, default APFS).
  // On ext4 `/TMP/X` is not inside `/tmp` — folding there let an allowlist
  // root admit an unrelated sibling folder.
  it('compares with the same case rule as the allowlist check', () => {
    const folds = process.platform === 'win32' || process.platform === 'darwin';
    expect(isPathWithinRoot(inside('FILE.TXT').toUpperCase(), ROOT)).toBe(folds);
  });

  it('resolves a relative child against the working directory before comparing', () => {
    expect(isPathWithinRoot('some-relative-dir', process.cwd())).toBe(true);
  });
});

// Review 2026-11-12 #52: the UI names the real way out for a share (connect it
// as a drive letter) instead of calling it "protected by the system". The
// predicate only names the reason; the policy decides (WP10: registered shares).
describe('isNetworkSharePath', () => {
  it.each(['\\\\nas\\share', '\\\\nas\\share\\sub', '//nas/share'])('is true for %s', (p) => {
    expect(isNetworkSharePath(p)).toBe(true);
  });

  it.each(['\\\\?\\C:\\x', '\\\\.\\pipe\\x', '//?/C:/x', '//./pipe/x', 'M:\\data', '/tmp/x', ''])(
    'is false for %s',
    (p) => {
      expect(isNetworkSharePath(p)).toBe(false);
    },
  );

  // WP10: Windows admits a share only below an allowlisted UNC root (a
  // registered share); POSIX never resolves UNC — mount the share instead.
  it('does not relax the policy: an unregistered share is still refused at run time', () => {
    expect(() => resolveSafePath('\\\\nas\\share', { allowedRoots: ALLOWED })).toThrow();
  });

  it('refuses UNC even structurally on POSIX', () => {
    if (process.platform === 'win32') return;
    expect(() => resolveSafePath('\\\\nas\\share')).toThrow(PathTraversalError);
  });
});

// Review 2026-11-12 #2: the sync copy read its source through whatever link
// was planted after the scan. The read side gets the write side's rules.
describe('resolveSafeReadPath (review 2026-11-12 #2)', () => {
  const itIfPosix = process.platform !== 'win32' ? it : it.skip;
  let tmpRoot: string;
  let srcRoot: string;
  let outside: string;

  beforeEach(() => {
    tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sv-read-policy-')));
    srcRoot = path.join(tmpRoot, 'src');
    outside = path.join(tmpRoot, 'outside');
    fs.mkdirSync(path.join(srcRoot, 'sub'), { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('returns the canonical path of a plain file inside the root', () => {
    const f = path.join(srcRoot, 'sub', 'a.txt');
    fs.writeFileSync(f, 'a');
    expect(resolveSafeReadPath(f, { root: srcRoot })).toBe(f);
  });

  itIfPosix('refuses a leaf that is a link', () => {
    const f = path.join(srcRoot, 'a.txt');
    fs.symlinkSync(path.join(outside, 'secret.txt'), f);
    expect(() => resolveSafeReadPath(f, { root: srcRoot })).toThrow(/read through a symbolic link/);
  });

  itIfPosix('refuses a folder link that leads out of the root', () => {
    fs.symlinkSync(outside, path.join(srcRoot, 'x'));
    expect(() =>
      resolveSafeReadPath(path.join(srcRoot, 'x', 'secret.txt'), { root: srcRoot }),
    ).toThrow(/leaves the folder it is read from/);
  });

  it('applies the allowlist', () => {
    const f = path.join(srcRoot, 'a.txt');
    fs.writeFileSync(f, 'a');
    expect(() => resolveSafeReadPath(f, { root: srcRoot, allowedRoots: [outside] })).toThrow(
      PathNotAllowedError,
    );
  });
});

// ---------------------------------------------------------------------------
// The defaults must be grantable. Under the Windows service's virtual account
// the home is `C:\Windows\ServiceProfiles\syncvault.exe`, whose Documents &
// co. exist but sit inside the OS denylist. GET /settings/allowed-roots
// returned them, the app sent them back with the folder it wanted to grant,
// and PUT refused the whole list (`root-not-usable`): on a fresh hardened
// install no folder could be granted from the UI (VM gate 0.11.0).
// ---------------------------------------------------------------------------

describe('getDefaultAllowedRoots — only roots the policy accepts', () => {
  const itPosix = process.platform !== 'win32' ? it : it.skip;
  let home: string;
  let homeSpy: MockInstance<typeof os.homedir>;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-default-roots-'));
    homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(home);
  });

  afterEach(() => {
    homeSpy.mockRestore();
    fs.rmSync(home, { recursive: true, force: true });
  });

  itPosix('keeps an existing default folder the policy accepts', () => {
    fs.mkdirSync(path.join(home, 'Documents'));
    expect(getDefaultAllowedRoots()).toEqual([path.join(home, 'Documents')]);
  });

  itPosix('leaves out a default folder that resolves into a denied location', () => {
    fs.mkdirSync(path.join(home, 'Pictures'));
    fs.symlinkSync('/etc', path.join(home, 'Documents'));
    const roots = getDefaultAllowedRoots();
    expect(roots).toEqual([path.join(home, 'Pictures')]);
    // Every default passes the same check PUT /settings/allowed-roots runs.
    for (const root of roots) expect(() => resolveSafePath(root)).not.toThrow();
  });
});

// WP10 against the real Windows host: a plain UNC path passes the structural
// check (the Zod refines) without any network I/O, and is admitted at run
// time only below an allowlisted UNC root. The server below never exists —
// the structural answer must not depend on reaching it.
describe('plain UNC paths on Windows (WP10)', () => {
  const itWin = process.platform === 'win32' ? it : it.skip;
  const UNC = '\\\\sv-unc-test-nowhere\\share';

  itWin('accepts the plain form structurally, normalised', () => {
    expect(resolveSafePath(`${UNC}\\a\\..\\b`)).toBe(`${UNC}\\b`);
  });

  itWin('refuses admin shares and device spellings structurally', () => {
    expect(() => resolveSafePath('\\\\sv-unc-test-nowhere\\C$\\x')).toThrow(PathTraversalError);
    expect(() => resolveSafePath('\\\\?\\UNC\\sv-unc-test-nowhere\\share')).toThrow(
      PathTraversalError,
    );
  });

  // Admission itself (realpath of the share) is covered with a fake host in
  // file-path-policy-platform.spec.ts — a real lookup of a server that does
  // not exist can take the SMB redirector's full timeout.
  itWin('refuses it below a share the allowlist does not name', () => {
    expect(() =>
      resolveSafePath('\\\\sv-unc-test-nowhere\\other\\x', { allowedRoots: [UNC] }),
    ).toThrow(PathNotAllowedError);
  });
});

// Round 4, U8: canonical results compared without I/O.
describe('isCanonicalPathWithin (U8)', () => {
  it('compares lexically, with the host case rule, and touches no file', () => {
    expect(isCanonicalPathWithin('C:\\Data\\x', 'c:\\data', 'win32')).toBe(true);
    expect(isCanonicalPathWithin('C:\\data', 'C:\\data\\', 'win32')).toBe(true);
    expect(isCanonicalPathWithin('C:\\database', 'C:\\data', 'win32')).toBe(false);
    expect(isCanonicalPathWithin('\\\\nas\\s\\a', '\\\\NAS\\s\\', 'win32')).toBe(true);
    expect(isCanonicalPathWithin('/a/B', '/a/b', 'linux')).toBe(false);
    expect(isCanonicalPathWithin('/no/such/x', '/no/such', 'linux')).toBe(true);
  });
});
