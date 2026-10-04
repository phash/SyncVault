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

import { elevatedArgumentLine, runElevatedCli } from './service-pairing-deps.js';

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
