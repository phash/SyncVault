// ---------------------------------------------------------------------------
// SyncVault E2E — "Fehler an den Entwickler schicken" (0.11.2)
// ---------------------------------------------------------------------------
// The real app with its embedded service: Hilfe → button → description,
// consent, Senden. A local receiver on 127.0.0.1 stands in for the project
// server (SYNCVAULT_REPORT_URL, honoured only unpackaged and only for plain
// http on 127.0.0.1). The test holds the request the receiver got against
// what the user typed — and checks that the app's own service token, which
// the report's service items are fetched with, is not in it.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  makeRealSyncDirs,
  launchRealApp,
  cleanupRealSync,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

const REPORT_ID = 'SV-20261115-E2E7QZ';

interface Received {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let dirs: RealSyncDirs;
let app: ElectronApplication;
let page: Page;
let server: http.Server;
let received: Received[];

test.describe('Error report', () => {
  test.setTimeout(90_000);

  test.beforeEach(async () => {
    received = [];
    server = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => {
        body += chunk;
      });
      req.on('end', () => {
        received.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: REPORT_ID }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    dirs = makeRealSyncDirs('sv-error-report');
    ({ app, page } = await launchRealApp(dirs.userDataDir, {
      SYNCVAULT_REPORT_URL: `http://127.0.0.1:${port}/api/report`,
    }));
  });

  test.afterEach(async () => {
    await app.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await cleanupRealSync(dirs);
  });

  test('31.1 · Hilfe → send: the receiver gets the report, the app shows its id', async () => {
    const token = await page.evaluate(() => window.syncvault.service.getAuthToken());
    expect(token, 'the embedded service hands out a token').toBeTruthy();

    await page.keyboard.press('Control+8');
    await expect(page.getByTestId('page-help')).toBeVisible();
    await page.getByTestId('help-report-open').click();

    const dialog = page.getByRole('dialog', { name: 'Fehler an den Entwickler schicken' });
    await expect(dialog).toBeVisible();
    // The service items come from the real embedded service.
    await expect(dialog.getByLabel(/Letzte Läufe/)).toBeEnabled();
    await expect(dialog.getByLabel(/Programminfo/)).toBeChecked();

    const description = 'E2E: Das Update bricht mit einer Meldung ab.';
    await dialog.getByLabel(/Was ist passiert/).fill(description);
    await dialog.getByLabel(/Antwort an/).fill('tester@example.org');
    const send = dialog.getByRole('button', { name: 'Senden' });
    await expect(send).toBeDisabled();
    await dialog.getByLabel(/Ich habe geprüft/).check();
    await send.click();

    await expect(dialog.getByRole('status')).toContainText(REPORT_ID);

    expect(received).toHaveLength(1);
    const [request] = received;
    expect(request!.method).toBe('POST');
    expect(request!.url).toBe('/api/report');
    expect(request!.headers['content-type']).toContain('application/json');
    expect(request!.headers['x-syncvault-version']).toMatch(/^\d+\.\d+\.\d+/);
    const payload = JSON.parse(request!.body) as {
      schema: number;
      description: string;
      contact?: string;
      meta: Record<string, unknown>;
      items: Array<{ id: string; text: string }>;
    };
    expect(payload.schema).toBe(1);
    expect(payload.description).toBe(description);
    expect(payload.contact).toBe('tester@example.org');
    expect(payload.meta['mode']).toBe('app');
    expect(payload.items.map((i) => i.id)).toEqual(expect.arrayContaining(['meta', 'recent-runs']));
    // The service's bearer token never leaves the machine.
    expect(request!.body).not.toContain(token!);
  });
});
