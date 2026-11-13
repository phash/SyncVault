// ---------------------------------------------------------------------------
// SyncVault — the renderer gets no browser permission (review 2026-11-12 #148)
// ---------------------------------------------------------------------------
// Without handlers Electron grants every permission request of the renderer
// without a prompt: camera, microphone, geolocation, notifications, MIDI,
// HID/serial/USB devices, external protocols. SyncVault uses none of them,
// so a script that ever ran in the renderer must not get them either.
// ---------------------------------------------------------------------------

import type { Session } from 'electron';

/** Permissions the renderer may use. None today. */
export const ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set<string>();

type LockableSession = Pick<
  Session,
  'setPermissionRequestHandler' | 'setPermissionCheckHandler' | 'setDevicePermissionHandler'
>;

export function installPermissionLockdown(ses: LockableSession): void {
  ses.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(ALLOWED_PERMISSIONS.has(permission));
  });
  ses.setPermissionCheckHandler((_webContents, permission) => ALLOWED_PERMISSIONS.has(permission));
  ses.setDevicePermissionHandler(() => false);
}
