import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultStagingRoot, resolveStagingRoot } from './backup-staging-root.js';

describe('defaultStagingRoot (0.10.4 §C.1, owner decision)', () => {
  it('embedded on Windows: C:\\temp', () => {
    expect(defaultStagingRoot({ serviceMode: false, platform: 'win32' })).toBe('C:\\temp');
  });

  it('embedded on Linux and macOS: /tmp', () => {
    expect(defaultStagingRoot({ serviceMode: false, platform: 'linux' })).toBe('/tmp');
    expect(defaultStagingRoot({ serviceMode: false, platform: 'darwin' })).toBe('/tmp');
  });

  it('Windows service: %ProgramData%\\SyncVault\\staging', () => {
    expect(
      defaultStagingRoot({
        serviceMode: true,
        platform: 'win32',
        dataDir: 'C:\\ProgramData\\SyncVault',
      }),
    ).toBe('C:\\ProgramData\\SyncVault\\staging');
  });

  it('service elsewhere: <data dir>/staging', () => {
    expect(
      defaultStagingRoot({ serviceMode: true, platform: 'linux', dataDir: '/var/lib/syncvault' }),
    ).toBe('/var/lib/syncvault/staging');
  });
});

describe('resolveStagingRoot', () => {
  it('uses the default while nothing is stored', () => {
    expect(resolveStagingRoot({ stored: undefined, serviceMode: false, platform: 'linux' })).toBe(
      '/tmp',
    );
  });

  it('treats a blank value as not stored and says nothing about it', () => {
    const onIgnored = vi.fn();
    expect(
      resolveStagingRoot({ stored: '   ', serviceMode: false, platform: 'linux', onIgnored }),
    ).toBe('/tmp');
    expect(onIgnored).not.toHaveBeenCalled();
  });

  // Security finding on 10a: a stored UNC work folder (written before the
  // route refused it, or by hand) must never be asked about — neither by the
  // drive probe nor by the policy — or the service authenticates against
  // whatever server it names (SEC-7). The default is used instead.
  it.each(['\\\\attacker\\x\\staging', '//attacker/x/staging'])(
    'ignores a stored network path %s without probing it',
    (stored) => {
      const onIgnored = vi.fn();
      const isReachable = vi.fn(() => true);
      expect(
        resolveStagingRoot({
          stored,
          serviceMode: false,
          platform: 'win32',
          onIgnored,
          isReachable,
        }),
      ).toBe('C:\\temp');
      expect(isReachable).not.toHaveBeenCalled();
      expect(onIgnored).toHaveBeenCalledTimes(1);
    },
  );

  it('returns the canonical form of a stored folder', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-staging-root-'));
    try {
      const target = path.join(tmp, 'arbeitsordner');
      expect(resolveStagingRoot({ stored: target, serviceMode: false })).toBe(
        path.join(fs.realpathSync(tmp), 'arbeitsordner'),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('never uses a stored folder the path policy refuses, and reports it', () => {
    const onIgnored = vi.fn();
    const denied = process.platform === 'win32' ? 'C:\\Windows\\Temp\\sv' : '/etc/sv';
    expect(
      resolveStagingRoot({
        stored: denied,
        serviceMode: false,
        platform: process.platform,
        onIgnored,
      }),
    ).toBe(defaultStagingRoot({ serviceMode: false, platform: process.platform }));
    expect(onIgnored).toHaveBeenCalledWith(denied, expect.anything());
  });
});
