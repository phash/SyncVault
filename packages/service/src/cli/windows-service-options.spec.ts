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

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  resolveServiceMainPath,
  createDirectElevate,
  moduleUrlToDir,
  resolveBundledResourcesDir,
  resolveServiceDaemonRoot,
  describeServiceStatus,
  parseScmState,
  scmServiceName,
  windowsServiceOptions,
  muteWinswDebugLog,
} from './cli.js';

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

  // Review 2026-11-12 #111: the elevated install inherits the admin's USER
  // environment; a SYNCVAULT_RESOURCES_DIR set there (HKCU\Environment) put a
  // user-writable 7za.exe into the service, run as LocalSystem from then on.
  it('prefers the resources of the installation over SYNCVAULT_RESOURCES_DIR', () => {
    const explicit = path.join(tmp, 'anderswo');
    fs.mkdirSync(explicit);
    fs.writeFileSync(path.join(explicit, BINARY_NAME), 'binary');
    fs.writeFileSync(path.join(resourcesDir, BINARY_NAME), 'binary');
    expect(
      resolveBundledResourcesDir(scriptPath, { SYNCVAULT_RESOURCES_DIR: explicit }, () => true),
    ).toBe(resourcesDir);
    expect(
      windowsServiceOptions(scriptPath, { SYNCVAULT_RESOURCES_DIR: explicit }).env,
    ).toContainEqual({ name: 'SYNCVAULT_RESOURCES_DIR', value: resourcesDir });
  });

  it('ignores an explicit directory that fails the ownership vet', () => {
    const explicit = path.join(tmp, 'anderswo');
    fs.mkdirSync(explicit);
    fs.writeFileSync(path.join(explicit, BINARY_NAME), 'binary');
    const vetted: string[] = [];
    expect(
      resolveBundledResourcesDir(scriptPath, { SYNCVAULT_RESOURCES_DIR: explicit }, (dir) => {
        vetted.push(dir);
        return false;
      }),
    ).toBeNull();
    expect(vetted).toEqual([explicit]);
  });

  it('accepts an explicit directory that passes the vet when the install has none', () => {
    const explicit = path.join(tmp, 'anderswo');
    fs.mkdirSync(explicit);
    fs.writeFileSync(path.join(explicit, BINARY_NAME), 'binary');
    expect(
      resolveBundledResourcesDir(scriptPath, { SYNCVAULT_RESOURCES_DIR: explicit }, () => true),
    ).toBe(explicit);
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

// Review B7: the winsw log folder follows the known-folder data root the
// setup hands over, not a ProgramData the elevated user redirected.
describe('windowsServiceOptions — SV_MACHINE_DATA_DIR (review B7)', () => {
  it('puts the winsw logs below the known-folder data root', () => {
    const options = windowsServiceOptions(scriptPath, {
      ProgramData: 'D:\\UserChosen',
      SV_MACHINE_DATA_DIR: 'C:\\ProgramData',
    });
    expect(options.logpath).toBe('C:\\ProgramData\\SyncVault\\logs\\winsw');
  });

  it('keeps SYNCVAULT_DATA_DIR first', () => {
    const options = windowsServiceOptions(scriptPath, {
      SYNCVAULT_DATA_DIR: 'E:\\SvData',
      SV_MACHINE_DATA_DIR: 'C:\\ProgramData',
    });
    expect(options.logpath).toBe('E:\\SvData\\logs\\winsw');
  });
});

// ---------------------------------------------------------------------------
// DEFECT 2 — the packaged install could not register the service at all
// ---------------------------------------------------------------------------
// Found by running the signed 0.9.0 installer in a Windows 11 VM:
//
//   Error: ENOTDIR, not a directory
//       at t.mkdirSync (node:electron/js2c/node_init:2:17261)
//       at …\resources\app.asar\node_modules\node-windows\lib\daemon.js:530:16
//
// node-windows puts its winsw wrapper, the generated XML and the service logs
// in a `daemon` folder beside the SCRIPT. In a packaged install the script is
// inside `app.asar`, which is a file, so the `mkdir` cannot succeed — in ANY
// packaged install, on any machine. These are pure-function tests with
// synthetic Windows paths so they fail on revert from a Linux host too.
// ---------------------------------------------------------------------------

/** The real path the VM printed, verbatim. */
const PACKAGED_SCRIPT =
  'C:\\Program Files\\SyncVault\\resources\\app.asar\\node_modules\\' +
  '@syncvault\\service\\dist\\service-main.js';

describe('resolveServiceDaemonRoot', () => {
  it('points node-windows at the directory holding app.asar', () => {
    expect(resolveServiceDaemonRoot(PACKAGED_SCRIPT)).toBe(
      'C:\\Program Files\\SyncVault\\resources',
    );
  });

  it('leaves a dev checkout alone — its script is already in a real directory', () => {
    expect(
      resolveServiceDaemonRoot('C:\\repo\\packages\\service\\dist\\service-main.js'),
    ).toBeNull();
    expect(
      resolveServiceDaemonRoot('/home/dev/SyncVault/packages/service/dist/service-main.js'),
    ).toBeNull();
  });

  it('does NOT mistake app.asar.unpacked — a real directory — for the archive', () => {
    // A prefix match on ".asar" would cut the path at `app.asar` and redirect
    // writes to `resources`, which is not wrong so much as a lie about why.
    expect(
      resolveServiceDaemonRoot(
        'C:\\Program Files\\SyncVault\\resources\\app.asar.unpacked\\' +
          'node_modules\\better-sqlite3\\service-main.js',
      ),
    ).toBeNull();
  });

  it('handles forward slashes and a differently-cased archive name', () => {
    expect(resolveServiceDaemonRoot('/opt/SyncVault/resources/APP.ASAR/dist/service-main.js')).toBe(
      '/opt/SyncVault/resources',
    );
  });
});

describe('windowsServiceOptions in a packaged install (DEFECT 2)', () => {
  it('registers the service with ELECTRON_RUN_AS_NODE when the CLI host is Electron', () => {
    // winsw writes `<executable>process.execPath</executable>`, and in a
    // packaged install that is SyncVault.exe — there is no node.exe to point
    // at. Without this variable the SCM would launch the Electron GUI in
    // session 0 instead of the service, and Electron-as-node is also what can
    // read `wrapper.js` and `service-main.js` out of app.asar at all.
    const options = windowsServiceOptions(
      PACKAGED_SCRIPT,
      {},
      { ...process.versions, electron: '42.4.1' },
    );

    expect(options.env).toContainEqual({ name: 'ELECTRON_RUN_AS_NODE', value: '1' });
    expect(options.workingDirectory).toBe('C:\\Program Files\\SyncVault\\resources');
  });

  it('omits ELECTRON_RUN_AS_NODE when the CLI is running under a plain node', () => {
    const options = windowsServiceOptions(PACKAGED_SCRIPT, {}, process.versions);

    expect(options.env ?? []).not.toContainEqual({ name: 'ELECTRON_RUN_AS_NODE', value: '1' });
  });
});

describe('createDirectElevate (DEFECT 2 — silent install)', () => {
  it('runs the command directly instead of shelling out to elevate.cmd', () => {
    const calls: string[] = [];
    const elevate = createDirectElevate(
      (command, _options, callback) => {
        calls.push(command);
        callback(null, 'ok', '');
      },
      () => {
        throw new Error('should not report a failure');
      },
    );

    let seen: string | undefined;
    elevate('"C:\\d\\syncvault.exe" install', {}, (_e, stdout) => {
      seen = stdout;
    });

    expect(calls).toEqual(['"C:\\d\\syncvault.exe" install']);
    expect(seen).toBe('ok');
  });

  it('reports the failure node-windows own callback throws away', () => {
    // `daemon.js#execute` calls back with no arguments and emits `install`
    // regardless, so a failure here is invisible unless it is reported at the
    // point of execution.
    const reported: string[] = [];
    const elevate = createDirectElevate(
      (_command, _options, callback) => {
        callback(new Error('spawn failed'), '', 'Access is denied.');
      },
      (message) => reported.push(message),
    );

    elevate('"C:\\d\\syncvault.exe" install', {}, () => {});

    expect(reported).toHaveLength(1);
    expect(reported[0]).toContain('Access is denied.');
  });

  it('accepts the two-argument form node-windows own isAdminUser uses', () => {
    // `cmd.js#isAdminUser` calls `elevate(cmd, callback)` — the options slot
    // doubles as the callback. Dropping that overload would make every
    // permission check hang instead of answering.
    const elevate = createDirectElevate(
      (_command, _options, callback) => callback(null, '', ''),
      () => {},
    );

    let called = false;
    elevate('NET SESSION', () => {
      called = true;
    });

    expect(called).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// scmServiceName — the name Windows actually registers (DEFECT: install
// reported failure on a successful install)
// ---------------------------------------------------------------------------
// `service install` ended with:
//
//   Install failed: Windows does not know a "SyncVault" service.
//
// on a machine where the service WAS registered and `net start SyncVault`
// started it seconds later. The install had worked; the verification was
// asking about a service name that never existed.
//
// winsw takes its `<id>` element as the SCM service name, and node-windows
// fills that element from `_exe` = `id + '.exe'`, where `id` is the display
// name stripped of non-word characters and lower-cased. So `SyncVault`
// registers as `syncvault.exe`. `sc query` takes the SERVICE name, so
// `sc query SyncVault` returns 1060 (does not exist) — while `net start
// SyncVault` works, because `net` also accepts the DISPLAY name. That
// difference is exactly what made the failure look like a timing problem.
//
// The cost of getting this wrong is not cosmetic: the CLI exits non-zero
// BEFORE `svc.start()`, so a correctly installed service is never started
// and the operator is told the install failed.
describe('scmServiceName (install reported failure on a successful install)', () => {
  it('asks about the id winsw registers, not the display name', () => {
    expect(scmServiceName({ id: 'syncvault', _exe: 'syncvault.exe' }, 'SyncVault')).toBe(
      'syncvault.exe',
    );
  });

  it('prefers the exact value node-windows will write into the winsw <id>', () => {
    // If node-windows ever stops appending `.exe`, `_exe` still carries the
    // truth and we follow it rather than reconstructing it.
    expect(scmServiceName({ id: 'syncvault', _exe: 'syncvault-svc' }, 'SyncVault')).toBe(
      'syncvault-svc',
    );
  });

  it('falls back to id + .exe when _exe is not exposed', () => {
    expect(scmServiceName({ id: 'syncvault' }, 'SyncVault')).toBe('syncvault.exe');
  });

  it('falls back to node-windows own derivation when the service object is opaque', () => {
    // `name.replace(/[^\w]/gi, '').toLowerCase()` — spaces, dots and dashes go.
    expect(scmServiceName({}, 'Sync Vault 2.0')).toBe('syncvault20.exe');
    expect(scmServiceName({}, 'SyncVault')).toBe('syncvault.exe');
  });

  it('never returns the display name — that is the bug it exists to prevent', () => {
    for (const display of ['SyncVault', 'Sync Vault', 'sync-vault']) {
      expect(scmServiceName({}, display)).not.toBe(display);
    }
  });
});

// ---------------------------------------------------------------------------
// describeServiceStatus — "is my background service running?"
// ---------------------------------------------------------------------------
// `service status` asked /health and nothing else. The desktop app binds the
// SAME port (7432) and answers the same /health, so with the app open and the
// service stopped the command printed "Service is running." — a confident yes
// to the one question it exists to answer, while no backup would run at 03:00.
//
// The port conflict is real and now has its own refusal in service-main.ts;
// this is the reporting half of it.
describe('describeServiceStatus (the desktop app answers the same /health)', () => {
  it('does not call the service running when the SCM says it is stopped', () => {
    const v = describeServiceStatus({ platform: 'win32', scmState: 'stopped', healthOk: true });
    expect(v.ok).toBe(false);
    expect(v.lines.join(' ')).toMatch(/not running/i);
    // And it must say WHO answered, or the operator sees a contradiction.
    expect(v.lines.join(' ')).toMatch(/desktop app|another/i);
  });

  it('confirms only when the SCM and the port agree', () => {
    const v = describeServiceStatus({ platform: 'win32', scmState: 'running', healthOk: true });
    expect(v.ok).toBe(true);
    expect(v.lines.join(' ')).toMatch(/running/i);
  });

  it('flags a service that is up but not answering', () => {
    const v = describeServiceStatus({ platform: 'win32', scmState: 'running', healthOk: false });
    expect(v.ok).toBe(false);
    expect(v.lines.join(' ')).toMatch(/not answering|not responding/i);
  });

  it('says so plainly when the service was never installed', () => {
    const v = describeServiceStatus({
      platform: 'win32',
      scmState: 'not-installed',
      healthOk: true,
    });
    expect(v.ok).toBe(false);
    expect(v.lines.join(' ')).toMatch(/not installed/i);
  });

  it('falls back to the health probe where there is no SCM', () => {
    expect(describeServiceStatus({ platform: 'linux', scmState: null, healthOk: true }).ok).toBe(
      true,
    );
    expect(describeServiceStatus({ platform: 'linux', scmState: null, healthOk: false }).ok).toBe(
      false,
    );
  });

  it('does not turn an unreadable SCM into a failure on its own', () => {
    // `sc` unavailable is not evidence the service is down; the health probe
    // is still the best information we have.
    const v = describeServiceStatus({ platform: 'win32', scmState: 'unknown', healthOk: true });
    expect(v.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// parseScmState — sc.exe output is LOCALISED, Win32_Service.State is not
// ---------------------------------------------------------------------------
// The first version of the SCM probe parsed `sc query` for
// /STATE\s*:\s*4\s+RUNNING/. `sc.exe` writes through the machine's language
// pack: on a German Windows the same service prints
//
//   STATUS             : 4  WIRD AUSGEFÜHRT
//
// so the pattern never matched and a running service was reported as stopped —
// on the machine of the person who wrote it, no less. The codebase already
// knows this trap: `windowsHardeningCommands` passes SIDs rather than
// `Users`/`Benutzer` for exactly the same reason.
//
// `Win32_Service.State` is a fixed English enumeration in WMI, independent of
// the display language, so the probe asks WMI and matches on that.
describe('parseScmState (sc.exe is localised, WMI is not)', () => {
  it('reads a running service', () => {
    expect(parseScmState('Running\r\n')).toBe('running');
  });

  it('reads every non-running state as not running', () => {
    for (const s of ['Stopped', 'Paused', 'Start Pending', 'Stop Pending', 'Unknown']) {
      expect(parseScmState(s), s).toBe('stopped');
    }
  });

  it('reads empty output as "no such service"', () => {
    // `Get-CimInstance -Filter` prints nothing for a name the SCM does not
    // have. That is a fact, not a failed check, so it must not be 'unknown':
    // 'unknown' means "we could not tell" and suppresses the advice.
    expect(parseScmState('')).toBe('not-installed');
    expect(parseScmState('   \r\n  ')).toBe('not-installed');
  });

  it('never mistakes a German sc.exe line for a state', () => {
    // The regression itself: if this ever gets pointed back at `sc query`
    // output, it must not silently answer 'stopped' for a running service.
    expect(parseScmState('STATUS             : 4  WIRD AUSGEFÜHRT')).toBe('unknown');
    expect(parseScmState('STATE              : 4  RUNNING')).toBe('unknown');
  });
});

// Review 2026-11-12 #61: `service install` registered whatever script
// SYNCVAULT_SERVICE_MAIN named — taken from the elevating user's environment
// (HKCU\Environment, writable by any program of that user) — and the SCM ran
// it with service rights on every start.
describe('resolveServiceMainPath (#61)', () => {
  const bundled = path.join(moduleUrlToDir(import.meta.url), '..', 'service-main.js');
  const electron = { ...process.versions, electron: '42.0.0' };
  const plainNode = { ...process.versions };

  it('ignores the override in a packaged install', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(
      resolveServiceMainPath({ SYNCVAULT_SERVICE_MAIN: '/home/u/x.js' }, electron, () => true),
    ).toBe(bundled);
    expect(err.mock.calls.flat().join(' ')).toMatch(/Ignoring SYNCVAULT_SERVICE_MAIN/);
    err.mockRestore();
  });

  it('ignores an override in a folder a standard user can change', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(
      resolveServiceMainPath({ SYNCVAULT_SERVICE_MAIN: '/home/u/x.js' }, plainNode, () => false),
    ).toBe(bundled);
    expect(err.mock.calls.flat().join(' ')).toMatch(/Ignoring SYNCVAULT_SERVICE_MAIN/);
    err.mockRestore();
  });

  it('takes a trusted override outside the packaged app (dev, tests)', () => {
    expect(
      resolveServiceMainPath({ SYNCVAULT_SERVICE_MAIN: '/opt/sv/x.js' }, plainNode, () => true),
    ).toBe(path.resolve('/opt/sv/x.js'));
  });

  it('uses the bundled entry point without an override', () => {
    expect(resolveServiceMainPath({}, plainNode, () => false)).toBe(bundled);
  });
});

// ---------------------------------------------------------------------------
// Field feedback 2026-12 (WP9) — what node-windows really writes
// ---------------------------------------------------------------------------
// The field's 0.11.2 service XML said `<workingdirectory>C:\Users\Administrator`
// — the installing admin's cwd — although the options asked for the daemon
// root: node-windows reads `workingDirectory` (camelCase) and silently fell
// back to `process.cwd()` for our lowercase key. And `service install`
// printed `{ loc: 'winsw.js ~line 77', xml: [...], config }`, a console.log
// left in node-windows' winsw.js. Both are checked against the REAL
// node-windows daemon (its `index.js` refuses non-Windows hosts; `daemon.js`
// itself loads anywhere), not a shape assertion.
// ---------------------------------------------------------------------------

/** The slice of node-windows' `lib/daemon.js` Service these tests read. */
interface RealDaemon {
  workingdirectory: string;
  /** The winsw XML node-windows writes on install (a getter). */
  _xml: string;
}
type RealDaemonCtor = new (options: import('node-windows').ServiceOptions) => RealDaemon;

function realDaemon(options: import('node-windows').ServiceOptions): RealDaemon {
  // Test-only cast: `daemon.js` ships no types; the interface above names the
  // two members read here.
  const Ctor = createRequire(import.meta.url)('node-windows/lib/daemon.js') as RealDaemonCtor;
  return new Ctor(options);
}

function xmlOf(options: import('node-windows').ServiceOptions): string {
  const restore = muteWinswDebugLog();
  try {
    return realDaemon(options)._xml;
  } finally {
    restore();
  }
}

describe('winsw <workingdirectory> (WP9)', () => {
  it('is the daemon root in a packaged install, as node-windows really writes it', () => {
    const xml = xmlOf(windowsServiceOptions(PACKAGED_SCRIPT, { ProgramData: 'C:\\ProgramData' }));
    expect(xml).toContain(
      '<workingdirectory>C:\\Program Files\\SyncVault\\resources</workingdirectory>',
    );
  });

  it('is the service data dir without a daemon root — never the installing cwd', () => {
    const options = windowsServiceOptions(
      '/home/dev/SyncVault/packages/service/dist/service-main.js',
      { ProgramData: 'D:\\PD' },
    );
    expect(options.workingDirectory).toBe('D:\\PD\\SyncVault');
    const xml = xmlOf(options);
    expect(xml).toContain('<workingdirectory>D:\\PD\\SyncVault</workingdirectory>');
    expect(xml).not.toContain(`<workingdirectory>${process.cwd()}</workingdirectory>`);
  });

  it('follows an explicit SYNCVAULT_DATA_DIR', () => {
    const options = windowsServiceOptions(
      '/home/dev/SyncVault/packages/service/dist/service-main.js',
      { SYNCVAULT_DATA_DIR: 'E:\\SV' },
    );
    expect(realDaemon(options).workingdirectory).toBe('E:\\SV');
  });
});

describe('muteWinswDebugLog (WP9: no debug object from service install)', () => {
  let seen: unknown[][];
  let original: typeof console.log;
  beforeEach(() => {
    seen = [];
    original = console.log;
    console.log = (...args: unknown[]) => {
      seen.push(args);
    };
  });
  afterEach(() => {
    console.log = original;
  });

  it("swallows node-windows' own winsw.js debug log while generating the XML", () => {
    const xml = xmlOf(windowsServiceOptions(PACKAGED_SCRIPT, {}));
    expect(xml).toContain('<service>');
    expect(seen).toEqual([]);
  });

  it('without it, the real node-windows does print the object (the field report)', () => {
    // Guards the guard: if a node-windows update drops the console.log, this
    // fails and the filter can go.
    void realDaemon(windowsServiceOptions(PACKAGED_SCRIPT, {}))._xml;
    expect(seen.length).toBe(1);
    expect(seen[0]?.[0]).toMatchObject({ loc: expect.stringMatching(/^winsw\.js/) });
  });

  it('lets every other console.log through, and restores console.log', () => {
    const stub = console.log;
    const restore = muteWinswDebugLog();
    console.log('Installing SyncVault Windows Service...');
    console.log({ loc: 'somewhere else' });
    console.log({ loc: 'winsw.js ~line 77', xml: [] });
    restore();
    expect(console.log).toBe(stub);
    expect(seen).toEqual([
      ['Installing SyncVault Windows Service...'],
      [{ loc: 'somewhere else' }],
    ]);
  });

  it('a later restore does not undo a console.log replaced in between', () => {
    const restore = muteWinswDebugLog();
    const replaced = (): void => undefined;
    console.log = replaced;
    restore();
    expect(console.log).toBe(replaced);
  });
});
