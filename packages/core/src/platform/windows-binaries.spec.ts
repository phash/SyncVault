import { describe, it, expect } from 'vitest';
import { system32Binary, windowsPowerShell } from './windows-binaries.js';

describe('Windows system tool paths (SEC-21)', () => {
  it('builds absolute System32 paths from %SystemRoot%', () => {
    expect(system32Binary('icacls.exe', { SystemRoot: 'D:\\Win' })).toBe(
      'D:\\Win\\System32\\icacls.exe',
    );
    expect(windowsPowerShell({ SystemRoot: 'D:\\Win' })).toBe(
      'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    );
  });

  it('falls back to C:\\Windows for a missing or implausible %SystemRoot%', () => {
    expect(system32Binary('icacls.exe', {})).toBe('C:\\Windows\\System32\\icacls.exe');
    expect(system32Binary('icacls.exe', { SystemRoot: '.\\evil' })).toBe(
      'C:\\Windows\\System32\\icacls.exe',
    );
  });
});
