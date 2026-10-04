// ---------------------------------------------------------------------------
// useServiceLink — how the app is connected to port 7432, kept current
// ---------------------------------------------------------------------------
// F4 / H-2: components asked `getLink()` once on mount. That answer can be
// stale for the whole session — the service comes up after the app (autostart
// at logon), an administrator pairs from the command line, the service goes
// away. The main process now pushes every change (`service:link-changed`);
// this hook combines the first answer with those pushes.
// ---------------------------------------------------------------------------

import { useEffect, useState } from 'react';

export type ServiceLink = 'embedded' | 'paired' | 'needs-pairing' | 'foreign' | 'unreachable';

/** The current link; `null` until the main process answered. */
export function useServiceLink(): ServiceLink | null {
  const [link, setLink] = useState<ServiceLink | null>(null);

  useEffect(() => {
    let alive = true;
    // A push is newer than the first answer — never let the answer overwrite it.
    let pushed = false;
    const off = window.syncvault?.service?.onLinkChanged?.((state) => {
      pushed = true;
      if (alive) setLink(state);
    });
    void (window.syncvault?.service?.getLink?.() ?? Promise.resolve<ServiceLink>('embedded'))
      .then((state) => {
        if (alive && !pushed) setLink(state);
      })
      .catch(() => {
        if (alive && !pushed) setLink('embedded');
      });
    return (): void => {
      alive = false;
      off?.();
    };
  }, []);

  return link;
}
