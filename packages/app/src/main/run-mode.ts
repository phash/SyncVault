// ---------------------------------------------------------------------------
// SyncVault — developer run modes (review 2026-11-12 #43)
// ---------------------------------------------------------------------------
// The main process is compiled with plain tsc: `process.env.NODE_ENV` is read
// at run time, from the user's environment. A packaged app with
// NODE_ENV=development set machine-wide (common on a developer's or admin's
// box) loaded its privileged UI from http://localhost:5173, trusted that
// origin on every IPC channel, and started no sync engine. The developer
// flags therefore count only in an unpackaged app — the Vite dev server and
// the Playwright launchers both start the app unpackaged.
// ---------------------------------------------------------------------------

export interface RunMode {
  /** Renderer from the Vite dev server, dev CSP, no embedded engine. */
  readonly dev: boolean;
  /** Playwright e2e: no embedded engine, no updater. */
  readonly e2e: boolean;
  /** e2e: the folder picker answers "cancelled" without a dialog. */
  readonly skipDialogs: boolean;
  /**
   * 0.11.2 e2e: where "Fehler an den Entwickler schicken" posts instead of
   * the MRD report intake (only its origin counts: the app posts to
   * `<origin>/v1/reports`). Only `SYNCVAULT_REPORT_URL` naming plain http on
   * 127.0.0.1 with a port counts — a packaged app never redirects a report.
   */
  readonly reportUrl?: string;
}

export const PRODUCTION_RUN_MODE: RunMode = { dev: false, e2e: false, skipDialogs: false };

export function resolveRunMode(input: {
  isPackaged: boolean;
  env: Readonly<Record<string, string | undefined>>;
}): RunMode {
  if (input.isPackaged) return PRODUCTION_RUN_MODE;
  const reportUrl = loopbackReportUrl(input.env['SYNCVAULT_REPORT_URL']);
  return {
    dev: input.env['NODE_ENV'] === 'development',
    e2e: input.env['SYNCVAULT_E2E'] === '1',
    skipDialogs: input.env['SYNCVAULT_SKIP_DIALOGS'] === '1',
    ...(reportUrl !== undefined ? { reportUrl } : {}),
  };
}

function loopbackReportUrl(raw: string | undefined): string | undefined {
  if (raw === undefined || !raw.startsWith('http://127.0.0.1:')) return undefined;
  try {
    const url = new URL(raw);
    const loopback =
      url.protocol === 'http:' &&
      url.hostname === '127.0.0.1' &&
      url.port !== '' &&
      url.username === '' &&
      url.password === '';
    return loopback ? raw : undefined;
  } catch {
    return undefined;
  }
}
