// ---------------------------------------------------------------------------
// build/installer.nsh — the "SyncVault" event source (field feedback 2026-12)
// ---------------------------------------------------------------------------
// Failed runs go to the Application event log (service/src/services/
// event-log.ts) only while the source is registered. The per-machine setup is
// elevated, so it registers the source for both modes — the field machine
// runs the desktop app without the service. A real uninstall removes it; an
// update keeps it. The key must be the one event-log.ts tests for.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const APP_DIR = path.resolve(__dirname, '..', '..');
const code = readFileSync(path.join(APP_DIR, 'build', 'installer.nsh'), 'utf8')
  .split('\n')
  .filter((line) => !/^\s*;/.test(line))
  .join('\n');
const eventLogTs = readFileSync(
  path.join(APP_DIR, '..', 'service', 'src', 'services', 'event-log.ts'),
  'utf8',
);
const KEY = 'SYSTEM\\CurrentControlSet\\Services\\EventLog\\Application\\SyncVault';

function macroBody(name: string): string {
  const m = new RegExp(`!macro ${name}\\b([\\s\\S]*?)!macroend`).exec(code);
  expect(m, `installer.nsh defines no ${name} macro`).not.toBeNull();
  return m?.[1] ?? '';
}

describe('installer.nsh registers the SyncVault event source', () => {
  it('is the key event-log.ts checks', () => {
    expect(eventLogTs).toContain(`'HKLM\\\\${KEY.replace(/\\/g, '\\\\')}'`);
  });

  it('writes the .NET message file as REG_EXPAND_SZ on install', () => {
    const body = macroBody('customInstall');
    expect(body).toContain(
      `WriteRegExpandStr HKLM "${KEY}" "EventMessageFile" "%SystemRoot%\\Microsoft.NET\\Framework64\\v4.0.30319\\EventLogMessages.dll"`,
    );
    expect(body).toContain(`WriteRegDWORD HKLM "${KEY}" "TypesSupported" 7`);
  });

  it('removes it on a real uninstall only, never during an update', () => {
    const body = macroBody('customUnInstall');
    const del = body.indexOf(`DeleteRegKey HKLM "${KEY}"`);
    expect(del).toBeGreaterThan(-1);
    const guard = body.lastIndexOf('${IfNot} ${isUpdated}', del);
    const end = body.lastIndexOf('${EndIf}', del);
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(end);
  });
});
