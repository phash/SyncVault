// ---------------------------------------------------------------------------
// SyncVault — the elevated `syncvault <args>` hop (F5)
// ---------------------------------------------------------------------------
// Start-Process joins -ArgumentList with spaces and the shim's node parses the
// line with the MSVC rules: a backslash run before a `"` is halved, so
// `"E:\"` arrived as `E:"` followed by the NEXT argument. Trailing
// backslashes are doubled before the closing quote.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';

const execFile = vi.hoisted(() => vi.fn());

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('node:child_process', () => ({ execFile, default: { execFile } }));

vi.mock('@syncvault/service', () => ({
  collectConfiguredFolders: () => ['D:\\Daten'],
  verifyServiceIdentity: vi.fn(),
}));

import {
  elevatedArgumentLine,
  findUnreachableAfterConnect,
  isServiceRegistered,
  QUICK_COMMAND_TIMEOUT_MS,
  runElevatedCli,
  ServiceCheckUndecidedError,
} from './service-pairing-deps.js';

type ExecCallback = (err: unknown, stdout: string) => void;

describe('elevatedArgumentLine (F5)', () => {
  it('doubles trailing backslashes so a drive root does not escape its quote', () => {
    expect(elevatedArgumentLine(['service', 'grant', 'E:\\', 'C:\\Meine Fotos'])).toBe(
      '"service" "grant" "E:\\\\" "C:\\Meine Fotos"',
    );
  });

  it('leaves inner backslashes alone and doubles every trailing one', () => {
    expect(elevatedArgumentLine(['C:\\a\\b\\\\'])).toBe('"C:\\a\\b\\\\\\\\"');
  });

  it('escapes a quote and the backslashes before it (MSVC rules)', () => {
    expect(elevatedArgumentLine(['a\\"b'])).toBe('"a\\\\\\"b"');
  });
});

describe('runElevatedCli (F5)', () => {
  beforeEach(() => {
    execFile.mockReset();
    execFile.mockImplementation(
      (_f: string, _a: string[], _o: unknown, cb: (e: null, out: string) => void) => cb(null, ''),
    );
  });

  it('hands SV_ARGS to PowerShell with the drive root intact', async () => {
    await expect(runElevatedCli(['service', 'grant', 'E:\\', 'C:\\Meine Fotos'])).resolves.toBe(0);
    const opts = execFile.mock.calls[0]![2] as { env: Record<string, string> };
    expect(opts.env['SV_ARGS']).toBe('"service" "grant" "E:\\\\" "C:\\Meine Fotos"');
  });
});

// Review 2026-11-12 #17: the start awaited sc.exe with a 10-minute timeout.
describe('isServiceRegistered', () => {
  beforeEach(() => {
    execFile.mockReset();
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    return () => Object.defineProperty(process, 'platform', { value: original });
  });

  const timedOut = (): Error => Object.assign(new Error('timeout'), { killed: true });

  it('asks sc.exe with a short timeout', async () => {
    execFile.mockImplementation((_f: string, _a: string[], _o: unknown, cb: ExecCallback) =>
      cb(null, ''),
    );
    await expect(isServiceRegistered()).resolves.toBe(true);
    const opts = execFile.mock.calls[0]![2] as { timeout: number };
    expect(opts.timeout).toBe(QUICK_COMMAND_TIMEOUT_MS);
    expect(QUICK_COMMAND_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
  });

  it('reads "service does not exist" (exit 1060) as not registered', async () => {
    execFile.mockImplementation((_f: string, _a: string[], _o: unknown, cb: ExecCallback) =>
      cb(Object.assign(new Error('x'), { code: 1060 }), ''),
    );
    await expect(isServiceRegistered()).resolves.toBe(false);
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('retries once after a timeout', async () => {
    execFile
      .mockImplementationOnce((_f: string, _a: string[], _o: unknown, cb: ExecCallback) =>
        cb(timedOut(), ''),
      )
      .mockImplementationOnce((_f: string, _a: string[], _o: unknown, cb: ExecCallback) =>
        cb(null, ''),
      );
    await expect(isServiceRegistered()).resolves.toBe(true);
  });

  // M14: "could not ask" must never read as "not registered" — the app would
  // start its own server next to a registered service.
  it('never reads two timeouts as "not registered"', async () => {
    execFile.mockImplementation((_f: string, _a: string[], _o: unknown, cb: ExecCallback) =>
      cb(timedOut(), ''),
    );
    await expect(isServiceRegistered()).rejects.toBeInstanceOf(ServiceCheckUndecidedError);
    expect(execFile).toHaveBeenCalledTimes(2);
  });
});

describe('runElevatedCli timeout', () => {
  it('keeps the long bound — a UAC prompt waits for a person', async () => {
    execFile.mockReset();
    execFile.mockImplementation((_f: string, _a: string[], _o: unknown, cb: ExecCallback) =>
      cb(null, ''),
    );
    await runElevatedCli(['service', 'pair']);
    const opts = execFile.mock.calls[0]![2] as { timeout: number };
    expect(opts.timeout).toBeGreaterThanOrEqual(5 * 60_000);
  });
});

describe('findUnreachableAfterConnect', () => {
  it('bounds every request to the service', async () => {
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const fetchMock = vi.fn(
      async (_input: unknown, _init?: RequestInit) =>
        new Response(JSON.stringify({ data: { access: 'no-access' } }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      await expect(findUnreachableAfterConnect('http://127.0.0.1:7432', 'tok')).resolves.toEqual([
        'D:\\Daten',
      ]);
      expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3);
      for (const [, init] of fetchMock.mock.calls) {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
      }
    } finally {
      vi.unstubAllGlobals();
      Object.defineProperty(process, 'platform', { value: original });
    }
  });
});
