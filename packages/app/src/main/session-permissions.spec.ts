// ---------------------------------------------------------------------------
// SyncVault — session permission lockdown tests (review 2026-11-12 #148)
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { installPermissionLockdown } from './session-permissions.js';

type RequestHandler = (wc: unknown, permission: string, cb: (granted: boolean) => void) => void;
type CheckHandler = (wc: unknown, permission: string) => boolean;
type DeviceHandler = (details: unknown) => boolean;

function fakeSession(): {
  ses: Parameters<typeof installPermissionLockdown>[0];
  request: () => RequestHandler;
  check: () => CheckHandler;
  device: () => DeviceHandler;
} {
  let request: RequestHandler | undefined;
  let check: CheckHandler | undefined;
  let device: DeviceHandler | undefined;
  const ses = {
    setPermissionRequestHandler: vi.fn((h: RequestHandler | null) => {
      request = h ?? undefined;
    }),
    setPermissionCheckHandler: vi.fn((h: CheckHandler | null) => {
      check = h ?? undefined;
    }),
    setDevicePermissionHandler: vi.fn((h: DeviceHandler | null) => {
      device = h ?? undefined;
    }),
  };
  const need = <T>(h: T | undefined, name: string): T => {
    if (!h) throw new Error(`${name} handler not installed`);
    return h;
  };
  return {
    // The fake carries exactly the three setters the lockdown calls; their
    // handler types are Electron's own overload unions, narrowed here.
    ses: ses,
    request: () => need(request, 'request'),
    check: () => need(check, 'check'),
    device: () => need(device, 'device'),
  };
}

const PERMISSIONS = ['media', 'geolocation', 'notifications', 'midi', 'openExternal', 'fullscreen'];

describe('installPermissionLockdown', () => {
  it.each(PERMISSIONS)('denies a request for %s', (permission) => {
    const s = fakeSession();
    installPermissionLockdown(s.ses);
    const cb = vi.fn();
    s.request()(null, permission, cb);
    expect(cb).toHaveBeenCalledWith(false);
  });

  it.each(PERMISSIONS)('answers a check for %s with "not granted"', (permission) => {
    const s = fakeSession();
    installPermissionLockdown(s.ses);
    expect(s.check()(null, permission)).toBe(false);
  });

  it('grants no HID, serial or USB device', () => {
    const s = fakeSession();
    installPermissionLockdown(s.ses);
    expect(s.device()({ deviceType: 'hid' })).toBe(false);
  });

  it('electron-main installs it on the window session', () => {
    const main = readFileSync(path.join(__dirname, 'electron-main.ts'), 'utf8');
    expect(main).toMatch(/installPermissionLockdown\(mainWindow\.webContents\.session\)/);
  });
});
