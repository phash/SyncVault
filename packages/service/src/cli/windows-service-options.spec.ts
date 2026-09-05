// ---------------------------------------------------------------------------
// SyncVault — Windows Service registration options (M1 / S5)
// ---------------------------------------------------------------------------
// M1 removed the `PATH` fallback in `findSevenZip()` on Windows, because that
// scan runs as LocalSystem in service mode and any user-writable directory on
// the machine `PATH` becomes a place to drop a `7za.exe` and get SYSTEM. That
// is right. What it left behind is S5: `svc.install()` registered the service
// with NO environment, so `SYNCVAULT_RESOURCES_DIR` was unset,
// `process.resourcesPath` is undefined outside Electron, and
// `dirname(process.execPath)/resources` does not exist for the system
// `node.exe` — so `findBundledSevenZip()` returned null and every 7z
// Sicherung (the DEFAULT format) failed until an operator set a variable
// nobody had told them about.
//
// Its own file rather than `cli.spec.ts`, which mocks `node:child_process`
// wholesale for the service start/stop commands.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveBundledResourcesDir, windowsServiceOptions, moduleUrlToDir } from './cli.js';

/** The binary names `findSevenZipInDir` looks for on this platform. */
const BINARY_NAME = process.platform === 'win32' ? '7za.exe' : '7zz';

let tmp: string;
/** `<install>/resources` — where electron-builder's extraResources land. */
let resourcesDir: string;
/** Where `service-main.js` sits in a packaged install, six levels below it. */
let scriptPath: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-svcopts-'));
  resourcesDir = path.join(tmp, 'resources');
  const unpacked = path.join(
    resourcesDir,
    'app.asar.unpacked',
    'node_modules',
    '@syncvault',
    'service',
    'dist',
  );
  fs.mkdirSync(unpacked, { recursive: true });
  scriptPath = path.join(unpacked, 'service-main.js');
  fs.writeFileSync(scriptPath, '// entry point');
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('resolveBundledResourcesDir', () => {
  it('finds the resources directory by walking up from the service entry point', () => {
    fs.writeFileSync(path.join(resourcesDir, BINARY_NAME), 'binary');
    expect(resolveBundledResourcesDir(scriptPath, {})).toBe(resourcesDir);
  });

  it('prefers an explicit SYNCVAULT_RESOURCES_DIR that really holds the binary', () => {
    const explicit = path.join(tmp, 'anderswo');
    fs.mkdirSync(explicit);
    fs.writeFileSync(path.join(explicit, BINARY_NAME), 'binary');
    fs.writeFileSync(path.join(resourcesDir, BINARY_NAME), 'binary');
    expect(resolveBundledResourcesDir(scriptPath, { SYNCVAULT_RESOURCES_DIR: explicit })).toBe(
      explicit,
    );
  });

  it('ignores a candidate directory that holds no 7-Zip binary', () => {
    // An entry naming an empty directory would be worse than none:
    // `findBundledSevenZip` stops at the first candidate it is given.
    const empty = path.join(tmp, 'leer');
    fs.mkdirSync(empty);
    expect(resolveBundledResourcesDir(scriptPath, { SYNCVAULT_RESOURCES_DIR: empty })).toBeNull();
  });

  it('returns null when nothing on the way up holds the binary', () => {
    expect(resolveBundledResourcesDir(scriptPath, {})).toBeNull();
  });
});

describe('moduleUrlToDir (Windows service-install path bug)', () => {
  // `resolveServiceMainPath()` cannot be exercised end-to-end here: this
  // spec's own real `import.meta.url` is a Linux path with no space in it,
  // so the bug (a SPACE in the install path — `C:\Program Files\SyncVault`
  // is the actual default) would never reproduce through it on this host.
  // Test the pure conversion function directly instead, forcing Windows
  // semantics via `{ windows: true }` so it is NOT vacuously skipped here —
  // this is not gated behind `itWin`, it runs (and fails on revert) on any
  // host, Linux included.
  const WINDOWS_MODULE_URL =
    'file:///C:/Program%20Files/SyncVault/resources/app.asar/node_modules/' +
    '@syncvault/service/dist/cli/cli.js';

  it('decodes a percent-encoded space and drops the leading slash instead of leaving a URL path', () => {
    const dir = moduleUrlToDir(WINDOWS_MODULE_URL, { windows: true });

    // The whole bug in one assertion: a real space, not "%20".
    expect(dir).toContain('Program Files');
    expect(dir).not.toContain('%20');

    expect(dir).toBe(
      'C:\\Program Files\\SyncVault\\resources\\app.asar\\node_modules\\@syncvault\\service\\dist\\cli',
    );
  });

  it('does not leave the malformed shape that made node-windows double the drive letter', () => {
    // Reverting to `new URL(moduleUrl).pathname` would produce
    // "/C:/Program%20Files/..." — a leading slash AND undecoded escapes.
    // node-windows's winsw.js then treats that as relative and prepends
    // the process's own drive, yielding "C:\C:\Program Files\...". Assert
    // both malformations are absent, not just the end-to-end string once.
    const dir = moduleUrlToDir(WINDOWS_MODULE_URL, { windows: true });

    expect(dir.startsWith('/')).toBe(false);
    expect(dir).not.toMatch(/^[A-Za-z]:\\[A-Za-z]:\\/);
  });
});

describe('windowsServiceOptions (S5)', () => {
  it('hands the registered service the resources directory', () => {
    fs.writeFileSync(path.join(resourcesDir, BINARY_NAME), 'binary');

    const options = windowsServiceOptions(scriptPath, {});

    // Reverting the `env` entry makes every 7z Sicherung fail in service mode
    // — silently at install time, loudly at 03:00.
    expect(options.env).toEqual([{ name: 'SYNCVAULT_RESOURCES_DIR', value: resourcesDir }]);
    expect(options.script).toBe(scriptPath);
    expect(options.name).toBe('SyncVault');
  });

  it('omits the entry entirely when there is no bundled binary to point at', () => {
    // Fail closed, as M1 requires — but with nothing that would make
    // `findBundledSevenZip` stop at a directory holding nothing.
    const options = windowsServiceOptions(scriptPath, {});
    expect(options.env).toBeUndefined();
  });
});
