// ---------------------------------------------------------------------------
// SyncVault — portable build detection tests
// ---------------------------------------------------------------------------

import { describe, expect, it } from 'vitest';
import { isPortableBuild } from './portable.js';

describe('isPortableBuild', () => {
  it('is true on Windows when the portable wrapper names its executable', () => {
    expect(isPortableBuild({ PORTABLE_EXECUTABLE_FILE: 'C:\\x\\SyncVault.exe' }, 'win32')).toBe(
      true,
    );
    expect(isPortableBuild({ PORTABLE_EXECUTABLE_DIR: 'C:\\x' }, 'win32')).toBe(true);
  });

  it('is false for the installed app and on other platforms', () => {
    expect(isPortableBuild({}, 'win32')).toBe(false);
    expect(isPortableBuild({ PORTABLE_EXECUTABLE_FILE: '' }, 'win32')).toBe(false);
    expect(isPortableBuild({ PORTABLE_EXECUTABLE_FILE: '/x' }, 'linux')).toBe(false);
  });
});
