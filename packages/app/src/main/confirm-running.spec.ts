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

  // Review 2026-11-12 #169: "1 Synchronisierung(en)" and a promise that the
  // next run copies the rest — false for a Sicherung and a job without a
  // schedule.
  it('says one job or several jobs, and promises no next run', async () => {
    const show = vi.fn().mockResolvedValue({ response: 1 });
    await confirmWhileJobsRunning('quit', 1, show);
    await confirmWhileJobsRunning('quit', 3, show);
    await confirmWhileJobsRunning('install', 1, show);
    const [one, many, install] = show.mock.calls.map(
      (c) => c[0] as { message: string; detail: string },
    );
    expect(one!.message).toBe('Ein Job läuft gerade.');
    expect(many!.message).toBe('3 Jobs laufen gerade.');
    expect(install!.message).toBe('Ein Job läuft gerade.');
    for (const opts of [one!, many!, install!]) expect(opts.message).not.toMatch(/\(en\)/);
    expect(one!.detail).not.toMatch(/beim nächsten Lauf übertragen/);
    expect(one!.detail).toMatch(/Sicherung/);
    expect(one!.detail).toMatch(/ohne Zeitplan/);
  });

  it('returns false when the user cancels', async () => {
    const show = vi.fn().mockResolvedValue({ response: 1 });
    await expect(confirmWhileJobsRunning('install', 1, show)).resolves.toBe(false);
    const opts = show.mock.calls[0]![0] as { buttons: string[] };
    expect(opts.buttons[0]).toBe('Trotzdem installieren');
  });

  // F6: with the Windows Service, quitting the app stops nothing — the
  // service keeps syncing. The dialog claimed the opposite.
  it.each(['paired', 'needs-pairing', 'unreachable', 'foreign'] as const)(
    'does not ask before quitting in service mode (%s)',
    async (link) => {
      const show = vi.fn();
      await expect(confirmWhileJobsRunning('quit', 2, show, link)).resolves.toBe(true);
      expect(show).not.toHaveBeenCalled();
    },
  );

  it('still asks before quitting the embedded server', async () => {
    const show = vi.fn().mockResolvedValue({ response: 1 });
    await expect(confirmWhileJobsRunning('quit', 2, show, 'embedded')).resolves.toBe(false);
    expect(show).toHaveBeenCalledTimes(1);
  });

  // The installer stops the service itself — running syncs DO end there.
  it('still asks before installing an update in service mode', async () => {
    const show = vi.fn().mockResolvedValue({ response: 1 });
    await expect(confirmWhileJobsRunning('install', 1, show, 'paired')).resolves.toBe(false);
    expect(show).toHaveBeenCalledTimes(1);
  });
});
