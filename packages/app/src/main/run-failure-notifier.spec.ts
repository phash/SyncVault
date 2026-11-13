// ---------------------------------------------------------------------------
// SyncVault — desktop notification for a failed or warned run (review #41)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRunFailureNotifier } from './run-failure-notifier.js';
import { setMainLocaleProvider } from './main-i18n.js';

function harness(supported = true) {
  const shown: Array<{ title: string; body: string; onClick: () => void }> = [];
  const onClick = vi.fn();
  const notify = createRunFailureNotifier({
    isSupported: () => supported,
    show: (options, click) => shown.push({ ...options, onClick: click }),
    onClick,
  });
  return { notify, shown, onClick };
}

describe('createRunFailureNotifier', () => {
  afterEach(() => setMainLocaleProvider(() => 'de'));

  it('names the failed Sicherung in German', () => {
    const h = harness();
    h.notify({ ownerId: 'wf1', ownerName: 'Praxisdaten', kind: 'workflow', status: 'error' });
    expect(h.shown).toHaveLength(1);
    expect(h.shown[0]?.title).toContain('Praxisdaten');
    expect(h.shown[0]?.title).toContain('fehlgeschlagen');
    expect(h.shown[0]?.body).toContain('Verlauf');
  });

  it('says "with warnings" for a warning and has a text without a name', () => {
    setMainLocaleProvider(() => 'en');
    const h = harness();
    h.notify({ ownerId: 'A', ownerName: 'Docs', kind: 'job', status: 'warning' });
    h.notify({ ownerId: 'B', ownerName: null, kind: 'job', status: 'error' });
    expect(h.shown[0]?.title).toContain('warnings');
    expect(h.shown[1]?.title).not.toContain('{name}');
    expect(h.shown[1]?.title).toContain('failed');
  });

  it('shows nothing where notifications are not supported', () => {
    const h = harness(false);
    h.notify({ ownerId: 'A', ownerName: 'Docs', kind: 'job', status: 'error' });
    expect(h.shown).toHaveLength(0);
  });

  it('a click opens the Verlauf', () => {
    const h = harness();
    h.notify({ ownerId: 'A', ownerName: 'Docs', kind: 'job', status: 'error' });
    h.shown[0]?.onClick();
    expect(h.onClick).toHaveBeenCalledTimes(1);
  });

  it('never throws out of a notification that fails', () => {
    const notify = createRunFailureNotifier({
      isSupported: () => true,
      show: () => {
        throw new Error('no notification server');
      },
      onClick: vi.fn(),
    });
    expect(() =>
      notify({ ownerId: 'A', ownerName: 'Docs', kind: 'job', status: 'error' }),
    ).not.toThrow();
  });
});
