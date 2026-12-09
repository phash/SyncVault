// ---------------------------------------------------------------------------
// SyncVault — which network shares THIS process has connected (WP10 10c)
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { createUncConnectionGate, uncAccessPermitted } from './unc-connections.js';

describe('UNC connection gate (WP10 10c)', () => {
  it('knows no share until one is marked connected', () => {
    const gate = createUncConnectionGate();
    expect(gate.isConnected('\\\\nas\\backup\\praxis')).toBe(false);
  });

  it('answers for every path below a connected share, case-insensitively', () => {
    const gate = createUncConnectionGate();
    gate.markConnected('\\\\NAS\\Backup');
    expect(gate.isConnected('\\\\nas\\backup')).toBe(true);
    expect(gate.isConnected('\\\\nas\\backup\\praxis\\a.txt')).toBe(true);
    // The volume root form the root prober uses.
    expect(gate.isConnected('\\\\NAS\\BACKUP\\')).toBe(true);
    expect(gate.isConnected('\\\\nas\\other')).toBe(false);
    expect(gate.isConnected('\\\\nas2\\backup')).toBe(false);
  });

  it('forgets a share once it is marked disconnected', () => {
    const gate = createUncConnectionGate();
    gate.markConnected('\\\\nas\\backup');
    gate.markDisconnected('\\\\nas\\BACKUP');
    expect(gate.isConnected('\\\\nas\\backup\\x')).toBe(false);
  });

  it('never counts a device path or a malformed spelling as connected', () => {
    const gate = createUncConnectionGate();
    gate.markConnected('\\\\nas\\backup');
    expect(gate.isConnected('//nas/backup')).toBe(false);
    expect(gate.isConnected('\\\\?\\UNC\\nas\\backup')).toBe(false);
  });

  it('permits a local path always, a UNC path only on a connected share', () => {
    const gate = createUncConnectionGate();
    expect(uncAccessPermitted('C:\\Users\\alice', gate)).toBe(true);
    expect(uncAccessPermitted('/home/alice', gate)).toBe(true);
    expect(uncAccessPermitted('\\\\nas\\backup\\x', gate)).toBe(false);
    expect(uncAccessPermitted('//nas/backup/x', gate)).toBe(false);
    gate.markConnected('\\\\nas\\backup');
    expect(uncAccessPermitted('\\\\nas\\backup\\x', gate)).toBe(true);
  });
});
