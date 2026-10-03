// ---------------------------------------------------------------------------
// SyncVault — "syncs are running" confirmation tests (APP-30)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, afterEach } from 'vitest';
import { confirmWhileJobsRunning } from './confirm-running.js';
import { setMainLocaleProvider } from './main-i18n.js';

describe('confirmWhileJobsRunning', () => {
  afterEach(() => setMainLocaleProvider(() => 'de'));

  it('does not ask when nothing runs', async () => {
    const show = vi.fn();
    await expect(confirmWhileJobsRunning('quit', 0, show)).resolves.toBe(true);
    expect(show).not.toHaveBeenCalled();
  });

  it('asks with a localized warning and Cancel as the default', async () => {
    setMainLocaleProvider(() => 'en');
    const show = vi.fn().mockResolvedValue({ response: 0 });
    await expect(confirmWhileJobsRunning('quit', 2, show)).resolves.toBe(true);
    const opts = show.mock.calls[0]![0] as {
      buttons: string[];
      defaultId: number;
      cancelId: number;
      message: string;
      type: string;
    };
    expect(opts.type).toBe('warning');
    expect(opts.buttons).toEqual(['Quit anyway', 'Cancel']);
    expect(opts.defaultId).toBe(1);
    expect(opts.cancelId).toBe(1);
    expect(opts.message).toContain('2');
  });

  it('returns false when the user cancels', async () => {
    const show = vi.fn().mockResolvedValue({ response: 1 });
    await expect(confirmWhileJobsRunning('install', 1, show)).resolves.toBe(false);
    const opts = show.mock.calls[0]![0] as { buttons: string[] };
    expect(opts.buttons[0]).toBe('Trotzdem installieren');
  });
});
